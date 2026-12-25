//! Database tests for what a turn's failure says its message cost
//! (crate::message_credits): "This message used no credits." only when
//! everything the person's message started added up to nothing. They run
//! against the migrated test database (`pnpm test:controller`).

use crate::auth::RequestContext;
use crate::config::PgPool;
use crate::dispatch::{self, DispatchPromptRequest};
use crate::message_credits::MESSAGE_CREDITS_KEY;
use crate::tests::lease_job_to_space_runtime;
use crate::tests_managed_ai_refund::{
    ledger_metadata_by_key, seed_reserved_managed_ai_prompt, ReservedManagedAiPrompt,
};
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use serde_json::{json, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tower::ServiceExt;
use uuid::Uuid;

/// The proxy's 424 for a sign-in it could not renew, as Codex quotes it.
const PROXY_REFRESH_FAILED: &str = "unexpected status 424 Failed Dependency: Upstream credentials could not be refreshed., url: http://proxy:8789/v1/responses";
/// The provider's 400 as the proxy passes it on: refused as sent.
const PROVIDER_400: &str = "unexpected status 400 Bad Request: The upstream provider rejected the request., url: http://proxy:8789/v1/responses";
/// A turn whose model ended without an answer: no refusal, so it costs
/// nothing only when it left the person nothing.
const NO_FINAL_ANSWER: &str =
    "Codex completed without returning a final assistant message after retry.";
/// A failure that may have cut a paid answer short: never refunded as a
/// refusal.
const PROVIDER_500: &str = "unexpected status 500 Internal Server Error: upstream failed, url: http://proxy:8789/v1/responses";

/// An artifact saying the turn wrote a file: a failed turn that left this is
/// charged as any turn is.
fn wrote_a_file() -> JsonValue {
    json!({ "kind": "apply/files", "files": [{ "path": "notes.md", "changeType": "changed" }] })
}

fn failed(job_id: Uuid, error: &str, artifacts: JsonValue) -> JsonValue {
    json!({ "job_id": job_id, "outcome": "failed", "error_message": error, "artifacts": artifacts })
}

/// A turn that worked before it failed: it wrote a file, its run log has
/// 3,000 output tokens (2 credits against the 1-credit reserve), and it ran
/// two web searches. Its tokens and searches are charged after its
/// completion commits.
fn failed_after_paid_work(job_id: Uuid) -> JsonValue {
    failed(
        job_id,
        PROVIDER_500,
        json!([
            wrote_a_file(),
            {
                "kind": "codex/run-log",
                "events": [{
                    "type": "turn.completed",
                    "usageScope": "turn",
                    "usage": { "input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 3000 },
                }],
            },
            {
                "kind": "ai/web-search-usage",
                "searches": 2,
                "input_tokens": 16824,
                "cached_input_tokens": 0,
                "output_tokens": 782,
            },
        ]),
    )
}

/// Leases `job_id` to the space's runtime and posts its completion.
async fn complete(
    fixture: &ReservedManagedAiPrompt,
    job_id: Uuid,
    body: JsonValue,
) -> anyhow::Result<()> {
    let token =
        lease_job_to_space_runtime(&fixture.pool, &fixture.config, &fixture.project_id, &job_id)
            .await?;
    let response = crate::agent::router()
        .with_state(fixture.state.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/agent/complete")
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(body.to_string()))?,
        )
        .await?;
    anyhow::ensure!(
        response.status() == StatusCode::OK,
        "the completion of {job_id} answered {}",
        response.status()
    );
    Ok(())
}

/// The failure message of job `job_id`: its id and metadata.
async fn failure_of(pool: &PgPool, job_id: Uuid) -> anyhow::Result<(Uuid, JsonValue)> {
    let row = pool
        .get()
        .await?
        .query_one(
            "select id, metadata from conversation_messages
              where metadata ->> 'jobId' = $1 and metadata ->> 'messageType' = 'error'",
            &[&job_id.to_string()],
        )
        .await?;
    Ok((row.get("id"), row.get::<_, PgJson<JsonValue>>("metadata").0))
}

/// The sum a failure carries: (credits used, the prompts it covers, sorted).
fn sum_of(metadata: &JsonValue) -> Option<(i64, Vec<String>)> {
    let sum = metadata.get(MESSAGE_CREDITS_KEY)?;
    let mut prompts: Vec<String> = sum["promptIds"]
        .as_array()?
        .iter()
        .filter_map(|id| id.as_str().map(str::to_string))
        .collect();
    prompts.sort();
    Some((sum["used"].as_i64()?, prompts))
}

fn sorted(ids: &[Uuid]) -> Vec<String> {
    let mut ids: Vec<String> = ids.iter().map(Uuid::to_string).collect();
    ids.sort();
    ids
}

/// What the fixture's prompt cost in all: the ledger rows that name it,
/// added up, as credits used.
async fn prompt_cost(fixture: &ReservedManagedAiPrompt) -> anyhow::Result<i64> {
    let delta: i64 = fixture
        .pool
        .get()
        .await?
        .query_one(
            "select coalesce(sum(delta), 0)::bigint from org_credit_ledger
              where project_id = $1 and metadata ->> 'promptId' = $2",
            &[&fixture.project_id, &fixture.prompt_id.to_string()],
        )
        .await?
        .get(0);
    Ok(-delta)
}

/// The credits each `conversation.message_created` event for message
/// `message_id` carried, in the order they were published.
fn republished_sums(
    events: &mut tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
    message_id: Uuid,
) -> Vec<JsonValue> {
    let mut sums = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event.kind == "conversation.message_created" && event.data["id"] == json!(message_id) {
            sums.push(event.data["metadata"][MESSAGE_CREDITS_KEY]["used"].clone());
        }
    }
    sums
}

async fn set_job_metadata(pool: &PgPool, job_id: Uuid, metadata: JsonValue) -> anyhow::Result<()> {
    pool.get()
        .await?
        .execute(
            "update agent_jobs
                set payload = jsonb_set(payload, '{metadata}',
                                        coalesce(payload -> 'metadata', '{}'::jsonb) || $2::jsonb)
              where id = $1",
            &[&job_id, &PgJson(metadata)],
        )
        .await?;
    Ok(())
}

/// Sends another message into the fixture's chat, as its person, in the
/// state the managed lane leaves at dispatch (the fixture's own steps): its
/// reserve burned and the job marked as on Instafy AI, with `metadata` on
/// the job, as dispatch stamps it. The turn is one its agent was asked for:
/// one that nobody asked says only once a day that it can't work. Returns its
/// job and prompt.
async fn send_another_message(
    fixture: &ReservedManagedAiPrompt,
    metadata: JsonValue,
) -> anyhow::Result<(Uuid, Uuid)> {
    let conversation_id: Uuid = fixture
        .pool
        .get()
        .await?
        .query_one(
            "select conversation_id from agent_jobs where id = $1",
            &[&fixture.job_id],
        )
        .await?
        .get(0);
    let request = dispatch::normalize_dispatch_request(DispatchPromptRequest {
        project_id: Some(fixture.project_id.to_string()),
        session_id: None,
        prompt_text: Some("Try the other one".to_string()),
        intent: Some("feature".to_string()),
        plan_seed: None,
        metadata: Some(json!({
            "clientMessageId": Uuid::new_v4().to_string(),
            "agentSelection": { "active": ["octo"], "mentions": [] }
        })),
        conversation_metadata: Some(json!({ "visibility": "public" })),
        parent_conversation_id: None,
        thread_kind: None,
        tool_limits: None,
        repo: None,
        ui: None,
        priority: None,
        runtime_type: None,
        idle_ttl_seconds: None,
        conversation_id: Some(conversation_id.to_string()),
        runtime_id: None,
        runtime_display_name: None,
        prefer_runtime: None,
    })
    .map_err(|(status, axum::Json(error))| {
        anyhow::anyhow!("normalize another message ({status}): {}", error.message)
    })?;
    dispatch::process_dispatch_prompt(
        &fixture.state,
        &RequestContext {
            user_id: Some(fixture.owner_user_id),
            is_service_role: false,
            scoped_claims: None,
        },
        request,
    )
    .await
    .map_err(|(status, axum::Json(error))| {
        anyhow::anyhow!("dispatch another message ({status}): {}", error.message)
    })?;

    let mut connection = fixture.pool.get().await?;
    let job = connection
        .query_one(
            "select id, run_id, prompt_id from agent_jobs
              where conversation_id = $1 and id <> $2
              order by created_at desc limit 1",
            &[&conversation_id, &fixture.job_id],
        )
        .await?;
    let job_id: Uuid = job.get("id");
    let run_id: Uuid = job.get::<_, Option<Uuid>>("run_id").expect("a run");
    let prompt_id: Uuid = job.get::<_, Option<Uuid>>("prompt_id").expect("a prompt");
    let transaction = connection.transaction().await?;
    let mut burn_metadata = json!({ "source": "managed_ai", "promptId": prompt_id });
    crate::credits::process_credit_burn(
        &transaction,
        &fixture.project_id,
        &fixture.org_id,
        None,
        fixture.burn_amount,
        "managed_ai_prompt",
        Some(&format!("managed-ai-prompt:{prompt_id}")),
        &mut burn_metadata,
    )
    .await
    .map_err(|(status, axum::Json(error))| {
        anyhow::anyhow!("burn another reserve ({status}): {}", error.message)
    })?;
    dispatch::persist_prompt_ai_access_metadata(&transaction, &prompt_id, true, true)
        .await
        .map_err(|(_, axum::Json(error))| anyhow::anyhow!("{}", error.message))?;
    dispatch::persist_run_ai_access_metadata(&transaction, &[run_id], true, true)
        .await
        .map_err(|(_, axum::Json(error))| anyhow::anyhow!("{}", error.message))?;
    transaction
        .execute(
            "update agent_jobs
                set payload = jsonb_set(payload, '{metadata}',
                                        (coalesce(payload -> 'metadata', '{}'::jsonb)
                                            - 'managedAiBillingDeferred' - 'groupParticipation')
                                        || '{\"managedAiUsed\": true}'::jsonb || $2::jsonb)
              where id = $1",
            &[&job_id, &PgJson(metadata)],
        )
        .await?;
    transaction.commit().await?;
    Ok((job_id, prompt_id))
}

/// Queues the turn of an agent named after the fixture's in the same message:
/// the same prompt, so the same reserve, in a run of its own.
async fn queue_a_later_agents_turn(fixture: &ReservedManagedAiPrompt) -> anyhow::Result<Uuid> {
    let run_id = Uuid::new_v4();
    let job_id = Uuid::new_v4();
    let connection = fixture.pool.get().await?;
    connection
        .execute(
            "insert into runs (id, project_id, session_id, prompt_id, conversation_id, run_type,
                               status, metadata)
             select $2, project_id, session_id, prompt_id, conversation_id, run_type, 'queued',
                    metadata
               from runs where id = $1",
            &[&fixture.run_id, &run_id],
        )
        .await?;
    connection
        .execute(
            "insert into agent_jobs (id, project_id, run_id, prompt_id, session_id,
                                     conversation_id, intent, payload, priority)
             select $2, project_id, $3, prompt_id, session_id, conversation_id, intent,
                    jsonb_set(payload, '{metadata,agent}', $4), priority
               from agent_jobs where id = $1",
            &[
                &fixture.job_id,
                &job_id,
                &run_id,
                &PgJson(json!({ "id": Uuid::new_v4(), "handle": "scout" })),
            ],
        )
        .await?;
    Ok(job_id)
}

/// A request refused before any model answered (the proxy's 424, the
/// provider's 400) and a failed turn that left the person nothing are given
/// back, so their failure says the message used no credits. A failure that
/// keeps its charge says what it cost, which shows no line.
#[tokio::test]
async fn a_failure_whose_message_was_given_back_says_it_used_no_credits() -> anyhow::Result<()> {
    for (label, error, artifacts, refund_reason) in [
        (
            "credits-424",
            PROXY_REFRESH_FAILED,
            json!([]),
            Some("proxy_auth_rejected"),
        ),
        (
            "credits-400",
            PROVIDER_400,
            json!([]),
            Some("request_rejected"),
        ),
        (
            "credits-left-nothing",
            NO_FINAL_ANSWER,
            json!([]),
            Some("failed_turn_without_result"),
        ),
        ("credits-kept", PROVIDER_500, json!([wrote_a_file()]), None),
    ] {
        let Some(fixture) = seed_reserved_managed_ai_prompt(label).await? else {
            eprintln!("skipping message credits test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        complete(
            &fixture,
            fixture.job_id,
            failed(fixture.job_id, error, artifacts),
        )
        .await?;

        let (_, metadata) = failure_of(&fixture.pool, fixture.job_id).await?;
        let reserve = ledger_metadata_by_key(
            &fixture.pool,
            &fixture.project_id,
            &format!("managed-ai-prompt:{}", fixture.prompt_id),
        )
        .await?;
        let expected_used = match refund_reason {
            Some(reason) => {
                assert_eq!(reserve["refundReason"], json!(reason), "{label}");
                0
            }
            None => {
                assert_eq!(reserve.get("refunded"), None, "{label}");
                i64::from(fixture.burn_amount)
            }
        };
        assert_eq!(
            sum_of(&metadata),
            Some((expected_used, sorted(&[fixture.prompt_id]))),
            "{label}: {metadata}"
        );
        fixture.cleanup().await?;
    }
    Ok(())
}

/// A message is everything its person's request started: the card the
/// routing step posted and paid for, a hand-back's browser turn, the try
/// before a Try again or Instafy's own retry, the run a Stop ended before
/// Continue, the run a Let Octo continue goes on with, and the card a browser
/// send carries on. When any of those was charged, a later part's failure
/// that was given back says nothing of credits; when none was, it says the
/// message used none.
#[tokio::test]
async fn a_failure_after_a_charged_part_of_its_message_says_nothing_of_credits(
) -> anyhow::Result<()> {
    let mut wrong = Vec::new();
    for label in [
        "routed-card-paid",
        "hand-back-after-paid-browser-turn",
        "try-again-after-a-charged-try",
        "try-again-after-a-free-try",
        "automatic-retry-after-a-charged-try",
        "continue-after-a-stopped-run",
        "let-octo-continue-after-a-paid-run",
        "browser-send-after-a-paid-card",
    ] {
        let Some(fixture) = seed_reserved_managed_ai_prompt(label).await? else {
            eprintln!("skipping message credits test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        // The first part: a routed card or a browser turn that ran (its
        // reserve stands as its charge), a try that failed, or a turn the
        // person stopped (a Stop keeps the reserve).
        let mut first_failure = None;
        match label {
            "try-again-after-a-charged-try"
            | "try-again-after-a-free-try"
            | "automatic-retry-after-a-charged-try" => {
                let (error, artifacts) = if label == "try-again-after-a-free-try" {
                    (PROXY_REFRESH_FAILED, json!([]))
                } else {
                    (PROVIDER_500, json!([wrote_a_file()]))
                };
                complete(
                    &fixture,
                    fixture.job_id,
                    failed(fixture.job_id, error, artifacts),
                )
                .await?;
                first_failure = Some(failure_of(&fixture.pool, fixture.job_id).await?.0);
            }
            "continue-after-a-stopped-run" => {
                let connection = fixture.pool.get().await?;
                connection
                    .execute(
                        "update agent_jobs set status = 'canceled', completed_at = now()
                          where id = $1",
                        &[&fixture.job_id],
                    )
                    .await?;
                connection
                    .execute(
                        "update runs set status = 'canceled' where id = $1",
                        &[&fixture.run_id],
                    )
                    .await?;
            }
            _ => {
                complete(
                    &fixture,
                    fixture.job_id,
                    json!({
                        "job_id": fixture.job_id,
                        "outcome": "succeeded",
                        "summary": "Found it.",
                        "artifacts": [],
                    }),
                )
                .await?;
            }
        }
        let link = match label {
            "routed-card-paid" => json!({ "browserCardTurn": {
                "version": 1, "cardJobId": fixture.job_id, "routed": true,
            } }),
            "hand-back-after-paid-browser-turn" => json!({ "browserHandBack": {
                "version": 1,
                "browserJobId": fixture.job_id,
                "cardJobId": fixture.job_id,
            } }),
            "try-again-after-a-charged-try" | "try-again-after-a-free-try" => {
                json!({ "retryOfMessageId": first_failure })
            }
            "automatic-retry-after-a-charged-try" => json!({ "automaticRetry": {
                "version": 1,
                "failureMessageId": first_failure,
                "failedRunId": fixture.run_id,
            } }),
            "continue-after-a-stopped-run" => json!({
                "continuedStopMessageId": Uuid::new_v4(),
                "continuedRunIds": [fixture.run_id],
            }),
            "let-octo-continue-after-a-paid-run" => {
                json!({ "browserContinuesRunId": fixture.run_id })
            }
            _ => json!({ "browserRequestOf": format!("job:{}", fixture.job_id) }),
        };
        let (job_id, prompt_id) = send_another_message(&fixture, link).await?;
        complete(&fixture, job_id, failed(job_id, NO_FINAL_ANSWER, json!([]))).await?;

        // A hand-back and an automatic retry are turns Instafy started, given
        // back under their own reason; the others are the person's own failed
        // turns.
        let reserve = ledger_metadata_by_key(
            &fixture.pool,
            &fixture.project_id,
            &format!("managed-ai-prompt:{prompt_id}"),
        )
        .await?;
        let reason = match label {
            "hand-back-after-paid-browser-turn" | "automatic-retry-after-a-charged-try" => {
                "system_turn_without_reply"
            }
            _ => "failed_turn_without_result",
        };
        assert_eq!(
            reserve["refundReason"],
            json!(reason),
            "{label}: the later part was given back"
        );
        let (_, metadata) = failure_of(&fixture.pool, job_id).await?;
        let expected_used = if label == "try-again-after-a-free-try" {
            0
        } else {
            i64::from(fixture.burn_amount)
        };
        let expected = Some((expected_used, sorted(&[fixture.prompt_id, prompt_id])));
        if sum_of(&metadata) != expected {
            wrong.push(format!(
                "{label}: expected {expected:?}, got {:?}",
                sum_of(&metadata)
            ));
        }
        fixture.cleanup().await?;
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    Ok(())
}

/// A message to two agents holds one reserve. The first turn's failure, while
/// the second still holds it, used a credit; when the second ends without an
/// answer the reserve comes back, through its completion or the sweep that
/// gives it up, and the first failure is written again, and published, saying
/// the message used none. So does the second's own.
#[tokio::test]
async fn a_later_refund_brings_an_earlier_failure_of_its_message_to_no_credits(
) -> anyhow::Result<()> {
    for ended_by_sweep in [false, true] {
        let label = if ended_by_sweep {
            "later-refund-sweep"
        } else {
            "later-refund-completion"
        };
        let Some(fixture) = seed_reserved_managed_ai_prompt(label).await? else {
            eprintln!("skipping message credits test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let later_job = queue_a_later_agents_turn(&fixture).await?;
        complete(
            &fixture,
            fixture.job_id,
            failed(fixture.job_id, PROXY_REFRESH_FAILED, json!([])),
        )
        .await?;
        let (first_failure, metadata) = failure_of(&fixture.pool, fixture.job_id).await?;
        assert_eq!(
            sum_of(&metadata),
            Some((i64::from(fixture.burn_amount), sorted(&[fixture.prompt_id]))),
            "{label}: the later turn still holds the reserve: {metadata}"
        );

        let _watch = fixture.state.events.watch_project(fixture.project_id);
        let mut events = fixture.state.events.subscribe();
        if ended_by_sweep {
            let connection = fixture.pool.get().await?;
            connection
                .execute(
                    "update runtimes set status = 'stopped' where project_id = $1",
                    &[&fixture.project_id],
                )
                .await?;
            connection
                .execute(
                    "update agent_jobs
                        set payload = payload || jsonb_build_object(
                                'requeuedAt', (now() - interval '1 hour')::text)
                      where id = $1",
                    &[&later_job],
                )
                .await?;
            drop(connection);
            crate::runtime::expire_stale_requeued_jobs(
                &fixture.state,
                &mut crate::background_loops::TickConnection::new(&fixture.state.pool),
            )
            .await?;
        } else {
            complete(
                &fixture,
                later_job,
                failed(later_job, PROXY_REFRESH_FAILED, json!([])),
            )
            .await?;
        }

        let (_, metadata) = failure_of(&fixture.pool, fixture.job_id).await?;
        assert_eq!(
            sum_of(&metadata),
            Some((0, sorted(&[fixture.prompt_id]))),
            "{label}: {metadata}"
        );
        let (_, later_metadata) = failure_of(&fixture.pool, later_job).await?;
        assert_eq!(
            sum_of(&later_metadata),
            Some((0, sorted(&[fixture.prompt_id]))),
            "{label}: {later_metadata}"
        );
        assert_eq!(
            republished_sums(&mut events, first_failure),
            vec![json!(0)],
            "{label}"
        );
        fixture.cleanup().await?;
    }
    Ok(())
}

/// A message to two agents that run side by side holds one reserve. The
/// first turn fails after it worked: its completion commits the job as failed,
/// and its tokens and searches are charged after that commit. The second,
/// refused before any model answered, can end in between: nothing has settled
/// the reserve yet and a failed turn no longer holds it, so the reserve comes
/// back and the second failure says the message used no credits. Once the
/// first turn's charges land, that failure is written again with what the
/// message cost, and published, so it no longer says so.
#[tokio::test]
async fn a_charge_after_a_failure_of_its_message_writes_that_failure_again() -> anyhow::Result<()> {
    let Some(fixture) = seed_reserved_managed_ai_prompt("credits-later-charge").await? else {
        eprintln!("skipping message credits test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    let later_job = queue_a_later_agents_turn(&fixture).await?;
    // The first turn's completion has committed: its job is failed, and the
    // settlement that charges its work has not run yet.
    fixture
        .pool
        .get()
        .await?
        .execute(
            "update agent_jobs set status = 'failed', completed_at = now() where id = $1",
            &[&fixture.job_id],
        )
        .await?;
    complete(
        &fixture,
        later_job,
        failed(later_job, PROXY_REFRESH_FAILED, json!([])),
    )
    .await?;
    let (later_failure, metadata) = failure_of(&fixture.pool, later_job).await?;
    assert_eq!(
        sum_of(&metadata),
        Some((0, sorted(&[fixture.prompt_id]))),
        "the reserve came back before the first turn was charged: {metadata}"
    );

    // The first turn's completion and its settlement.
    let _watch = fixture.state.events.watch_project(fixture.project_id);
    let mut events = fixture.state.events.subscribe();
    complete(
        &fixture,
        fixture.job_id,
        failed_after_paid_work(fixture.job_id),
    )
    .await?;

    let cost = prompt_cost(&fixture).await?;
    assert!(cost > 0, "the first turn's work was charged: {cost}");
    let (_, metadata) = failure_of(&fixture.pool, later_job).await?;
    assert_eq!(
        sum_of(&metadata),
        Some((cost, sorted(&[fixture.prompt_id]))),
        "{metadata}"
    );
    assert_eq!(
        republished_sums(&mut events, later_failure),
        vec![json!(cost)]
    );
    // The first turn's own failure was written before its charges, so it
    // says nothing of credits.
    let (_, first) = failure_of(&fixture.pool, fixture.job_id).await?;
    assert_eq!(first.get(MESSAGE_CREDITS_KEY), None, "{first}");
    fixture.cleanup().await
}

/// A turn on the person's own AI never uses credits, so its failure carries
/// no sum and says nothing of them.
#[tokio::test]
async fn a_failure_on_the_persons_own_ai_says_nothing_of_credits() -> anyhow::Result<()> {
    let Some(fixture) = seed_reserved_managed_ai_prompt("credits-own-ai").await? else {
        eprintln!("skipping message credits test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    set_job_metadata(
        &fixture.pool,
        fixture.job_id,
        json!({ "managedAiUsed": false, "aiAccessMode": "byoc" }),
    )
    .await?;
    complete(
        &fixture,
        fixture.job_id,
        failed(fixture.job_id, PROXY_REFRESH_FAILED, json!([])),
    )
    .await?;
    let (_, metadata) = failure_of(&fixture.pool, fixture.job_id).await?;
    assert_eq!(metadata["aiAccessMode"], json!("byoc"));
    assert_eq!(metadata.get(MESSAGE_CREDITS_KEY), None, "{metadata}");
    fixture.cleanup().await
}
