//! Ephemeral conversation replies. The durable completion remains authoritative.
use super::*;
use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_REPLY_DRAFT_BYTES: usize = 128 * 1024;
const MIN_PUBLISH_GAP: Duration = Duration::from_millis(100);
struct Publication {
    at: Instant,
    opening_updates: u8,
}

static LAST_PUBLISHED: Lazy<Mutex<HashMap<Uuid, Publication>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Deserialize)]
pub(crate) struct AgentReplyDraftPayload {
    job_id: Uuid,
    lease_attempt: i32,
    segment: u64,
    seq: u64,
    text: String,
    progress_note: Option<String>,
}

fn claim_publish_slot(job_id: Uuid, now: Instant) -> bool {
    let Ok(mut entries) = LAST_PUBLISHED.lock() else {
        return false;
    };
    if let Some(last) = entries.get_mut(&job_id) {
        // Count the two opening updates here. A retry or a client-supplied
        // sequence number cannot restart the burst allowance.
        if last.opening_updates == 0 && now.duration_since(last.at) < MIN_PUBLISH_GAP {
            return false;
        }
        last.opening_updates = last.opening_updates.saturating_sub(1);
        last.at = now;
        return true;
    }
    if entries.len() >= 1024 {
        entries.retain(|_, last| now.duration_since(last.at) < Duration::from_secs(60));
        if entries.len() >= 1024 {
            if let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, last)| last.at)
                .map(|(id, _)| *id)
            {
                entries.remove(&oldest);
            }
        }
    }
    entries.insert(
        job_id,
        Publication {
            at: now,
            opening_updates: 2,
        },
    );
    true
}

fn valid_draft(text: &str, progress_note: Option<&str>, segment: u64, seq: u64) -> bool {
    text.len() <= MAX_REPLY_DRAFT_BYTES
        && segment <= 9_007_199_254_740_991
        && seq <= 9_007_199_254_740_991
        && progress_note.is_none_or(|note| {
            text.is_empty() && runtime_contracts::chat_activity::is_progress_note(note)
        })
}

#[instrument(skip(state, headers, payload))]
pub(crate) async fn agent_reply_draft(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: HeaderMap,
    axum::Json(payload): axum::Json<AgentReplyDraftPayload>,
) -> Result<Json<AgentMessageResponseBody>, (StatusCode, Json<ApiError>)> {
    let token = extract_agent_token(&headers)?;
    let claims = verify_agent_token_with_scopes(&state.config, token, &["agent.message"])?;
    let AgentReplyDraftPayload {
        job_id,
        lease_attempt,
        segment,
        seq,
        text,
        progress_note,
    } = payload;
    if !valid_draft(&text, progress_note.as_deref(), segment, seq) {
        return Err(bad_request(
            "reply draft exceeds its display or sequence bound",
        ));
    }
    // This new route never supported an unbound project token: every draft
    // must belong to the exact machine holding the current job lease.
    let runtime_id = claims
        .runtime_id
        .ok_or_else(|| unauthorized("agent token missing runtime scope"))?;
    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
    ensure_agent_token_matches_runtime_lease_for_job(&state, &transaction, &claims, &runtime_id)
        .await?;
    // Same row lock as completion/cancellation: no cached authorization may keep
    // publishing after the job stopped. Holding it through publish orders the draft
    // before a terminal event, even if the user stops concurrently.
    let row = transaction
        .query_opt(
            "select run_id, session_id, conversation_id, payload, lease_attempts, lease_expires_at,
                created_at
         from agent_jobs where id = $1 and project_id = $2 and status = 'leased'
           and lease_attempts = $4
           and leased_by_runtime_id = $3
         for update",
            &[&job_id, &claims.project_id, &runtime_id, &lease_attempt],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load agent job: {error}")))?;
    let Some(row) = row else {
        return Err(not_found("agent job not found or not leased"));
    };
    // Transaction/statement time was captured before a contended row lock. Read
    // the database clock after acquiring it so a lease that expired while waiting
    // cannot authorize a draft.
    let now: DateTime<Utc> = transaction
        .query_one("select clock_timestamp()", &[])
        .await
        .map_err(|error| internal_error(format!("failed to check job lease: {error}")))?
        .get(0);
    let expiry: Option<DateTime<Utc>> = row.get("lease_expires_at");
    if expiry.is_none_or(|expiry| expiry <= now) {
        return Err(not_found("agent job lease expired"));
    }
    let job_payload: JsonValue = row.get::<_, PgJson<JsonValue>>("payload").0;
    let payload_id = |name: &str| {
        job_payload
            .get(name)
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::from_str(value).ok())
    };
    let conversation_id = row
        .get::<_, Option<Uuid>>("conversation_id")
        .or_else(|| payload_id("conversation_id"))
        .ok_or_else(|| bad_request("agent job is not associated with a conversation"))?;
    let session_id = row
        .get::<_, Option<Uuid>>("session_id")
        .or_else(|| payload_id("session_id"));
    let run_id: Option<Uuid> = row.get("run_id");
    let role = job_payload
        .pointer("/metadata/multiAgentPlan/role")
        .or_else(|| job_payload.pointer("/metadata/multi_agent_plan/role"))
        .and_then(JsonValue::as_str)
        .unwrap_or_default();
    if role.trim().eq_ignore_ascii_case("worker")
        || crate::conversations::is_internal_conversation(&transaction, &conversation_id).await?
    {
        return Err(forbidden(
            "internal worker conversations take no reply drafts",
        ));
    }
    // An ambient evaluation is silent and free until durable speech commits its
    // participation/billing decision. A speculative draft must not bypass it.
    // After words along the way it can still end on the decline word, which is
    // never shown growing.
    if (crate::group_participation::job_payload_marks_agent_evaluation(&job_payload)
        || crate::group_participation::job_payload_marks_agent_declined(&job_payload))
        && (crate::group_participation::may_become_decline_sentinel(&text)
            || crate::automations::deferral::pending_resolution(&job_payload, &text)
            || !before_speaking::has_spoken(
                &transaction,
                &conversation_id,
                run_id,
                row.get("created_at"),
            )
            .await?)
    {
        return Ok(Json(AgentMessageResponseBody { ok: true }));
    }
    if claim_publish_slot(job_id, Instant::now()) {
        let mut data = json!({ "jobId": job_id, "runId": run_id, "conversationId": conversation_id,
            "attempt": row.get::<_, i32>("lease_attempts"), "segment": segment, "seq": seq, "text": text });
        if let Some(note) = progress_note {
            data["progressNote"] = json!(note);
        }
        publish_controller_event_with_conversation(
            &state.events,
            crate::state::REPLY_DRAFT_EVENT,
            Some(claims.project_id),
            session_id,
            Some(conversation_id),
            run_id,
            Some(job_id),
            data,
        );
    }
    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to finish draft check: {error}")))?;
    Ok(Json(AgentMessageResponseBody { ok: true }))
}

#[test]
fn the_opening_burst_does_not_disable_the_per_job_limit() {
    let job = Uuid::new_v4();
    let now = Instant::now();
    let publish = |ms| claim_publish_slot(job, now + Duration::from_millis(ms));
    assert!(publish(0));
    assert!(publish(16));
    assert!(publish(48));
    assert!(!publish(49));
    assert!(!publish(147));
    assert!(publish(148));
    assert!(!publish(149));
}

#[test]
fn progress_notes_are_plain_and_never_part_of_the_answer() {
    let note = "Jag jämför de två alternativen.";
    assert!(valid_draft("", Some(note), 0, 1));
    assert!(!valid_draft("answer", Some(note), 0, 2));
    assert!(valid_draft("answer", None, 0, 2));
    assert!(valid_draft("", None, 1, 3));
    for bad in [
        "",
        " ",
        "open example.com",
        "two\nlines",
        "@agent",
        "<b>note</b>",
        &"a".repeat(161),
    ] {
        assert!(!valid_draft("", Some(bad), 0, 1));
    }
}
