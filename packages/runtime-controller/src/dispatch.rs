use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Json;
use axum::Router;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value as JsonValue};
use tokio_postgres::types::Json as PgJson;
use tokio_postgres::Transaction;
use tracing::{info, instrument, warn};
use uuid::Uuid;

use crate::agent_write_scopes::{
    apply_agent_write_scope_metadata, build_agent_write_scope_plan, evaluate_without_writing,
    AgentWriteScopeAssignment,
};
use crate::ai_agents;
use crate::ai_metering::job_record::{insert_platform_job_record, PlatformJobRecord};
use crate::auth::{authenticate_request, RequestContext};
use crate::bug_reports::{record_system_bug_report, SystemBugReportInput};
use crate::credentials;
use crate::job_trigger::JobTrigger;
use crate::model_defaults::DEFAULT_MANAGED_AI_PROVIDER_ID;
use crate::state::publish_controller_event_to_user;
use crate::typed_sql::typed;
use crate::{
    agent, bad_request, coerce_idle_ttl, conversations, credits, forbidden, internal_error,
    projects::ensure_project_org, publish_controller_event,
    publish_controller_event_with_conversation, runs, runtime, too_many_requests, unauthorized,
    workspace, ApiError, AppConfig, AppState, ProjectRecord,
};

#[path = "dispatch_agent_faces.rs"]
mod agent_faces;
#[path = "dispatch_agent_review.rs"]
mod agent_review;
#[path = "dispatch_automatic_partner.rs"]
pub(crate) mod automatic_partner;
#[path = "dispatch_partner_capacity.rs"]
mod partner_capacity;
#[path = "dispatch_research.rs"]
pub(crate) mod research;

pub(crate) const DEFAULT_PROMPT_INTENT: &str = "feature";
const DEFAULT_PROMPT_PRIORITY: i32 = 100;
pub(crate) const EXECUTION_MODE_APPLY: &str = "apply";
const EXECUTION_MODE_APPROVAL: &str = "approval_required";
const EXECUTION_MODE_PLAN_ONLY: &str = "plan_only";
pub(crate) const WORKSPACE_MODE_SHARED_READ: &str = "shared_read";
pub(crate) const WORKSPACE_MODE_SHARED_WRITE: &str = "shared_write";
const WORKSPACE_MODE_ISOLATED_WRITE: &str = "isolated_write";
const SHARED_BROWSER_CONSENT_VERSION: u64 = 1;
/// Same bound as the runtime agent's Shared Browser `MAX_PAGE_ID_BYTES`.
const SHARED_BROWSER_MAX_PAGE_ID_BYTES: usize = 256;
/// Error code of a Shared Browser dispatch without a usable page id.
const SHARED_BROWSER_PAGE_REQUIRED_CODE: &str = "shared_browser_page_required";
/// A dispatch sends work straight to a ready runtime only when its last
/// heartbeat is at most this old.
pub(crate) const DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS: i64 = 90;
/// The job metadata that says who can read the chat a job runs in
/// ([`conversations::effective_visibility`]): the runtime titles a version in
/// History, which the whole space reads, with the person's words only when it
/// says `"public"`.
pub(crate) const CONVERSATION_VISIBILITY_KEY: &str = "conversationVisibility";

pub(crate) fn router() -> Router<AppState> {
    Router::new().route("/dispatch-prompt", post(dispatch_prompt))
}

pub(crate) async fn ensure_project_prompt_access(
    transaction: &Transaction<'_>,
    project: &ProjectRecord,
    context: &RequestContext,
    session_id: Option<Uuid>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    crate::ensure_project_write_access(transaction, project, context, session_id)
        .await
        .map(|_| ())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchPromptRequest {
    pub(crate) project_id: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) prompt_text: Option<String>,
    pub(crate) intent: Option<String>,
    pub(crate) plan_seed: Option<JsonValue>,
    pub(crate) metadata: Option<JsonValue>,
    #[serde(rename = "conversationMetadata", alias = "conversation_metadata")]
    pub(crate) conversation_metadata: Option<JsonValue>,
    #[serde(rename = "parentConversationId", alias = "parent_conversation_id")]
    pub(crate) parent_conversation_id: Option<String>,
    #[serde(rename = "threadKind", alias = "thread_kind")]
    pub(crate) thread_kind: Option<String>,
    #[serde(default)]
    pub(crate) tool_limits: Option<JsonValue>,
    pub(crate) repo: Option<DispatchPromptRepo>,
    pub(crate) ui: Option<DispatchPromptUi>,
    pub(crate) priority: Option<i32>,
    pub(crate) runtime_type: Option<String>,
    pub(crate) idle_ttl_seconds: Option<u32>,
    pub(crate) conversation_id: Option<String>,
    #[serde(rename = "runtimeId", alias = "runtime_id")]
    pub(crate) runtime_id: Option<String>,
    #[serde(rename = "runtimeDisplayName", alias = "runtime_display_name")]
    pub(crate) runtime_display_name: Option<String>,
    #[serde(rename = "preferRuntime", alias = "prefer_runtime")]
    pub(crate) prefer_runtime: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchPromptRepo {
    pub(crate) owner: Option<String>,
    pub(crate) name: Option<String>,
    #[serde(rename = "installationId")]
    pub(crate) installation_id: Option<i64>,
    #[serde(rename = "defaultBranch")]
    pub(crate) default_branch: Option<String>,
    #[serde(rename = "workingBranch")]
    pub(crate) working_branch: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct DispatchPromptRepoNormalized {
    pub(crate) owner: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) installation_id: Option<i64>,
    pub(crate) default_branch: Option<String>,
    pub(crate) working_branch: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchPromptUi {
    pub(crate) requested_preview: Option<bool>,
}

#[derive(Debug, Serialize)]
pub(crate) struct DispatchPromptResponse {
    #[serde(rename = "runId", skip_serializing_if = "Option::is_none")]
    pub(crate) run_id: Option<Uuid>,
    #[serde(rename = "runIds", skip_serializing_if = "Option::is_none")]
    pub(crate) run_ids: Option<Vec<Uuid>>,
    #[serde(rename = "promptId", skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_id: Option<Uuid>,
    #[serde(rename = "jobId")]
    pub(crate) job_id: Option<Uuid>,
    #[serde(rename = "jobIds", skip_serializing_if = "Option::is_none")]
    pub(crate) job_ids: Option<Vec<Uuid>>,
    pub(crate) status: String,
    #[serde(rename = "conversationId")]
    pub(crate) conversation_id: Option<Uuid>,
}

/// Where one dispatch spent its time, for the send route's `Server-Timing`
/// header and the enqueue log line. Runtimes cannot see a queued job until the
/// dispatch transaction commits, so `transaction` is also the part of a job's
/// queue wait that no runtime poll can shorten.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct DispatchPhaseTimings {
    /// From entry until the dispatch transaction has begun.
    pub(crate) pre: Option<Duration>,
    /// The managed AI proxy probe, run inside the dispatch transaction.
    pub(crate) proxy: Option<Duration>,
    /// From the dispatch transaction's BEGIN to its COMMIT.
    pub(crate) transaction: Option<Duration>,
    /// From COMMIT until the response is ready.
    pub(crate) post: Option<Duration>,
}

/// Formats `Server-Timing` metrics (`name;dur=<ms>`) for the phases that ran.
pub(crate) fn server_timing_value(phases: &[(&str, Option<Duration>)]) -> String {
    phases
        .iter()
        .filter_map(|(name, duration)| {
            duration.map(|duration| format!("{name};dur={:.1}", duration.as_secs_f64() * 1000.0))
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// A send's phases as its runs keep them (`metadata.dispatchTimings`), in milliseconds, with the
/// controller's clock at COMMIT. A run's `queued_at` is the dispatch transaction's BEGIN and its
/// job is invisible until `committedAt`, so its queue wait splits into `txMs` and the hand-off to
/// the runtime that leased it after `committedAt`.
fn dispatch_timings_json(timings: &DispatchPhaseTimings, committed_at: DateTime<Utc>) -> JsonValue {
    let ms = |phase: Option<Duration>| {
        phase.map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
    };
    json!({
        "preMs": ms(timings.pre),
        "txMs": ms(timings.transaction),
        "proxyMs": ms(timings.proxy),
        "postMs": ms(timings.post),
        "committedAt": committed_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    })
}

/// Keeps a send's phases on its runs ([`dispatch_timings_json`]). Written once its jobs are
/// visible and their runtimes woken, so it delays no lease; a failure is logged and never fails
/// the send.
async fn record_dispatch_timings(
    client: &tokio_postgres::Client,
    run_ids: &[Uuid],
    timings: &DispatchPhaseTimings,
    committed_at: DateTime<Utc>,
) {
    if run_ids.is_empty() {
        return;
    }
    let value = dispatch_timings_json(timings, committed_at);
    if let Err(error) = client
        .execute_typed(
            "update runs
             set metadata = coalesce(metadata, '{}'::jsonb)
                 || jsonb_build_object('dispatchTimings', $2::jsonb)
             where id = any($1)",
            typed![&run_ids, &PgJson(&value)],
        )
        .await
    {
        warn!(%error, "failed to keep the send's timings on its runs");
    }
}

#[derive(Debug, Clone)]
struct AgentTarget {
    handle: String,
    agent_id: Option<Uuid>,
    credential_id: Option<Uuid>,
    runtime_id: Option<Uuid>,
    display_name: Option<String>,
    description: Option<String>,
    avatar_seed: Option<String>,
    /// This turn runs on its owner's own Claude Code (crate::claude_code_lane):
    /// the AI dispatch chose for it is one of their Claude Code logins, a
    /// Claude Code agent's or one of any agent's backups
    /// (crate::sign_in_room). It runs on their own computer, with no
    /// credential and no runtime pin, and is never Instafy AI. Every rule
    /// that reads whether a target is a Claude Code agent reads this.
    claude_code: bool,
    /// The Claude Code logins a lane turn may run on, in order
    /// (`agent_jobs.claude_code_login_ids`, docs/Local-Engine-Turns.md 11.19,
    /// 11.20): the stretch of consecutive logins of the agent's AIs that
    /// holds the one chosen, which its lease picks among by room. Empty for
    /// every other target.
    claude_code_login_ids: Vec<Uuid>,
    /// The login chosen for a lane turn, one of
    /// [`Self::claude_code_login_ids`]: the login its stamps name, its
    /// session is looked for on, and its job takes while it has room. None
    /// for every other target, and for a Claude Code agent whose person has
    /// no login.
    claude_code_login: Option<Uuid>,
    /// The sign-in of its person's this turn runs on, as its run's `aiSignIn`
    /// names it (crate::sign_in_room): a connection, or the login chosen.
    /// None for Instafy AI, and for a turn that runs no AI.
    sign_in: Option<crate::sign_in_room::Chosen>,
    /// The agent's explicit primary, only for a saved Persistent selection.
    persistent_credential: Option<Uuid>,
}

impl AgentTarget {
    fn needs_platform_ai(&self) -> bool {
        self.credential_id.is_none() && !self.claude_code
    }

    /// The login a Claude Code target's stamps name, its session is looked
    /// for on, and its job takes while it has room
    /// ([`Self::claude_code_login`]).
    fn first_claude_code_login(&self) -> Option<Uuid> {
        self.claude_code_login
    }
}

#[derive(Debug, Clone)]
pub(crate) struct DispatchPromptNormalized {
    pub(crate) project_id: Uuid,
    pub(crate) session_id: Option<Uuid>,
    pub(crate) session_raw: Option<String>,
    pub(crate) conversation_id: Option<Uuid>,
    pub(crate) conversation_raw: Option<String>,
    pub(crate) conversation_metadata: Option<JsonValue>,
    pub(crate) parent_conversation_id: Option<Uuid>,
    pub(crate) thread_kind: Option<String>,
    pub(crate) conversation_is_new: bool,
    pub(crate) prompt_text: String,
    pub(crate) intent: String,
    pub(crate) plan_seed: Option<JsonValue>,
    pub(crate) metadata: JsonValue,
    pub(crate) tool_limits: Option<JsonValue>,
    pub(crate) repo: Option<DispatchPromptRepoNormalized>,
    pub(crate) requested_preview: Option<bool>,
    pub(crate) priority: i32,
    pub(crate) runtime_type: Option<String>,
    pub(crate) idle_ttl_seconds: Option<u32>,
    pub(crate) execution_mode: String,
    pub(crate) workspace_mode: String,
    pub(crate) runtime_id: Option<Uuid>,
    pub(crate) runtime_source: Option<String>,
    pub(crate) runtime_updated_at: Option<DateTime<Utc>>,
    pub(crate) runtime_display_name: Option<String>,
    pub(crate) prefer_runtime: bool,
    /// Optimistic admission fence used by interactive composer sends. Callers
    /// that intentionally allow overlapping work leave this false.
    pub(crate) expected_lane_idle: bool,
    /// With `expected_lane_idle`: the message as it was sent. One for the
    /// people in the chat is written there even when its sender's agents have
    /// work, and what asks them later is queued along with it
    /// (`crate::send_queue::ask_agents_later`). Set only by the message route.
    pub(crate) ask_agents_later: Option<JsonValue>,
    // Controller-only authority, never populated from request metadata.
    pub(crate) support_claim: Option<crate::automations::support::Claim>,
    /// A saved schedule's selected agent. Never accepted from a dispatch request.
    pub(crate) automation_agent_id: Option<Uuid>,
    /// Controller-private queue reservation ignored by that entry's own lane
    /// admission check. Browser payloads can never set this field.
    pub(crate) dispatch_queue_entry_id: Option<Uuid>,
    /// Controller-owned wakeup and claim; never accepted from a request body.
    pub(crate) goal_wakeup: Option<(Uuid, Uuid)>,
    /// Trusted final team checkpoint inherits its planning job's goal revision.
    pub(crate) goal_parent_job_id: Option<Uuid>,
    /// Authenticated job that delegated this send. Kept across routes that use
    /// its human subject for access checks; never accepted from a request body.
    pub(crate) delegating_job: Option<crate::active_job_auth::ActiveJobLease>,
    /// One send, authorized by the placed-message route. Never inherited
    /// through conversation preferences, prompt metadata or a team plan.
    pub(crate) placement: Option<runtime::agent_capacity::Placement>,
    /// Only the dedicated research route can bind AI-derived work to a
    /// particular non-local recipient. Never read this from metadata.
    pub(crate) research_agent_id: Option<Uuid>,
    /// Optional lead placement only. Does not authorize a second turn.
    pub(crate) research_partner: Option<research::Partner>,
    /// Trusted internal opt-in set only by the automation scheduler. This is
    /// deliberately absent from the public dispatch request shape.
    pub(crate) allow_silent_automation_decline: bool,
    pub(crate) allow_internal_review: bool,
    /// What started the jobs this dispatch queues. Set only by the code that
    /// authenticated the cause, never from a request body
    /// ([`crate::job_trigger`]).
    pub(crate) trigger: Option<JobTrigger>,
    /// The device grants its one job holds. Set only by dispatch itself
    /// ([`crate::device_grants::grants_for_dispatch`]).
    pub(crate) grant_ids: Vec<Uuid>,
    /// Its job runs on its person's own Claude Code (`agent_jobs.engine`).
    /// Set only by dispatch itself, never from a request body: on a target's
    /// own copy when that target is a Claude Code agent, and on the dispatch's
    /// request when every target is one ([`crate::claude_code_lane`]).
    pub(crate) claude_code_lane: Option<crate::claude_code_lane::LaneAdmission>,
}

pub(crate) fn normalize_agent_handle(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('@').trim().to_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() > 20 {
        return None;
    }
    if !trimmed
        .chars()
        .next()
        .map(|ch| ch.is_ascii_alphanumeric())
        .unwrap_or(false)
    {
        return None;
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return None;
    }
    Some(trimmed)
}

fn parse_agent_mention_at(input: &str, at_index: usize) -> Option<(String, usize)> {
    if !input.get(at_index..)?.starts_with('@') {
        return None;
    }
    if input
        .get(..at_index)
        .and_then(|prefix| prefix.chars().next_back())
        .map(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.')
        .unwrap_or(false)
    {
        return None;
    }

    let tail = input.get(at_index + 1..)?;
    let mut end = at_index + 1;
    let mut count = 0usize;

    for (offset, ch) in tail.char_indices() {
        if !(ch.is_ascii_alphanumeric() || ch == '_' || ch == '-') {
            break;
        }
        if count >= 20 {
            return None;
        }
        end = at_index + 1 + offset + ch.len_utf8();
        count += 1;
    }

    if count == 0 {
        return None;
    }

    if input
        .get(end..)
        .and_then(|rest| rest.chars().next())
        .map(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
        .unwrap_or(false)
    {
        return None;
    }

    let handle = input.get(at_index + 1..end)?;
    normalize_agent_handle(handle).map(|handle| (handle, end))
}

fn strip_leading_agent_mentions(input: &str) -> String {
    let mut rest = input.trim_start();

    loop {
        if !rest.starts_with('@') {
            break;
        }
        let Some((_handle, end)) = parse_agent_mention_at(rest, 0) else {
            break;
        };
        rest = rest.get(end..).unwrap_or_default().trim_start();
    }

    rest.trim().to_string()
}

/// Keep quoted text and literal code in the instruction, but never let them
/// select the boundary between two agents. Match Studio's routedAgentMentions.
fn routed_mentions(prompt: &str, personal: bool) -> Vec<(String, usize, usize)> {
    static DELEGATED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(?:post|send|write|message|ask|tell|reply)\b[^.!?\n]{0,96}:\s*$")
            .unwrap()
    });
    static CHILD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(?:that|child|linked|agent|work)\s+(?:thread|conversation|chat)\b[^.!?\n]{0,120}\b(?:post|send|message|ask|tell|address(?:ed)?|mention)\b").unwrap()
    });
    // Keep byte positions in the original text. A quoted "send this:" or
    // an unmatched backtick must not swallow a real instruction below it.
    let mut unquoted = std::borrow::Cow::Borrowed(prompt);
    if personal && prompt.contains('>') {
        let mut start = 0;
        for line in prompt.split_inclusive('\n') {
            if line.trim_start().starts_with('>') {
                let len = line.trim_end_matches('\n').len();
                unquoted
                    .to_mut()
                    .replace_range(start..start + len, &" ".repeat(len));
            }
            start += line.len();
        }
    }
    let prompt = unquoted.as_ref();
    let mut mentions = Vec::new();
    let mut in_code = false;
    let mut offset = 0;
    for line in prompt.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        let mut sentence_start = 0;
        for (index, ch) in line.char_indices() {
            if personal && ch == '`' {
                in_code = !in_code;
            }
            if matches!(ch, '.' | '!' | '?') {
                sentence_start = index + 1;
            }
            if ch != '@' || in_code {
                continue;
            }
            let at = start + index;
            let Some((handle, end)) = parse_agent_mention_at(prompt, at) else {
                continue;
            };
            if personal {
                let prefix = &prompt[..at];
                let recent = prefix.char_indices().rev().nth(139).map_or(0, |(i, _)| i);
                if DELEGATED.is_match(&prefix[recent..])
                    || CHILD.is_match(&line[sentence_start..index])
                {
                    continue;
                }
            }
            mentions.push((handle, at, end));
        }
    }
    mentions
}

#[derive(Default, Debug)]
struct AgentParts {
    segments: HashMap<String, String>,
    follow_on: crate::message_turns::FollowOns,
}

/// Split only messages starting with a mention. A single recipient can
/// carry out every step in one job. Switching back to an earlier agent
/// would put its next instruction in someone else's job.
fn agent_parts(
    prompt: &str,
    explicit_handles: &[String],
    personal: bool,
) -> Result<AgentParts, String> {
    let mut parts = AgentParts::default();
    let mut occurrences = routed_mentions(prompt, personal);
    if occurrences
        .first()
        .is_none_or(|(_, at, _)| *at != prompt.len() - prompt.trim_start().len())
    {
        return Ok(parts);
    }
    let allowed: HashSet<_> = explicit_handles
        .iter()
        .filter_map(|s| normalize_agent_handle(s))
        .collect();
    // Narrow or stale selection metadata must not hide another addressee.
    let routed_count = occurrences.len();
    occurrences.retain(|(handle, _, _)| allowed.contains(handle));
    let single_recipient = allowed.len() == 1 && occurrences.len() == routed_count;
    let joined = |left: &(String, usize, usize), right: &(String, usize, usize)| {
        crate::message_turns::joins_mentions(&prompt[left.2..right.1])
    };
    let mut seen = HashSet::new();
    let mut mentions = Vec::new();
    let mut index = 0;
    for group in occurrences.chunk_by(joined) {
        let start = index;
        index += group.len();
        let repeated_task = personal
            && !single_recipient
            && start > 0
            && crate::message_turns::repeated_assignment(
                &prompt[occurrences[start - 1].2..group[0].1],
                &prompt[occurrences[index - 1].2
                    ..occurrences.get(index).map_or(prompt.len(), |next| next.1)],
            );
        for occurrence in group {
            if seen.insert(&occurrence.0) {
                mentions.push(occurrence.clone());
            } else if repeated_task {
                return Err(occurrence.0.clone());
            }
        }
    }
    let mut group_start = 0;
    for group in mentions.chunk_by(joined) {
        let group_end = group_start + group.len();
        let start = group[0].1;
        let next_start = mentions.get(group_end).map_or(prompt.len(), |next| next.1);
        // A shared instruction has one set of prerequisites. Nobody in
        // this group needs a peer's result in order to do the same task.
        if group_start != 0
            && crate::message_turns::follows_on(
                &prompt[mentions[group_start - 1].2..start],
                &prompt[mentions[group_end - 1].2..next_start],
            )
        {
            let required: HashSet<_> = mentions[..group_start]
                .iter()
                .map(|(handle, _, _)| handle.clone())
                .collect();
            for (handle, _, _) in group {
                parts.follow_on.insert(handle.clone(), required.clone());
            }
        }
        let raw_segment = prompt[start..next_start].trim();
        // A "then" that ends the part is the next agent's (11.23, D58), and
        // the comma or semicolon before the next agent's mention is neither's:
        // an agent handed "do x," asks what else was meant.
        // So is an "and" that links it to the next agent's part.
        let raw_segment = if group_end < mentions.len() {
            crate::message_turns::without_joining_ending(
                crate::message_turns::without_follow_on_ending(raw_segment)
                    .trim_end_matches([',', ';'])
                    .trim_end(),
            )
        } else {
            raw_segment
        };
        if !raw_segment.is_empty() {
            let segment_without_mentions = strip_leading_agent_mentions(raw_segment);
            let segment = if segment_without_mentions.is_empty() {
                prompt.trim()
            } else {
                raw_segment
            };
            if !segment.is_empty() {
                for (handle, _start, _end) in group {
                    parts.segments.insert(handle.clone(), segment.to_string());
                }
            }
        }
        group_start = group_end;
    }

    Ok(parts)
}

#[cfg(test)]
fn build_prompt_segments_by_handle(prompt: &str, handles: &[String]) -> HashMap<String, String> {
    agent_parts(prompt, handles, true).unwrap().segments
}

fn extract_agent_selection_prompt_segments(
    metadata: &JsonValue,
    agent_handles: &[String],
) -> HashMap<String, String> {
    let allowed_handles = agent_handles
        .iter()
        .filter_map(|handle| normalize_agent_handle(handle))
        .collect::<HashSet<_>>();
    if allowed_handles.is_empty() {
        return HashMap::new();
    }

    let Some(metadata_map) = metadata.as_object() else {
        return HashMap::new();
    };
    let containers = [
        metadata_map
            .get("agentSelection")
            .and_then(JsonValue::as_object)
            .and_then(|selection| {
                selection
                    .get("promptSegments")
                    .or_else(|| selection.get("prompt_segments"))
            }),
        metadata_map
            .get("agentPromptSegments")
            .or_else(|| metadata_map.get("agent_prompt_segments")),
    ];

    let mut segments = HashMap::new();
    for container in containers.into_iter().flatten() {
        let Some(segment_map) = container.as_object() else {
            continue;
        };
        for (raw_handle, value) in segment_map {
            let Some(handle) = normalize_agent_handle(raw_handle) else {
                continue;
            };
            if !allowed_handles.contains(&handle) {
                continue;
            }
            let Some(segment) = parse_agent_prompt_segment_value(value) else {
                continue;
            };
            segments.insert(handle, segment);
        }
    }

    segments
}

fn parse_agent_prompt_segment_value(value: &JsonValue) -> Option<String> {
    let raw = match value {
        JsonValue::String(raw) => raw.as_str(),
        JsonValue::Object(map) => map
            .get("prompt")
            .or_else(|| map.get("text"))
            .and_then(JsonValue::as_str)?,
        _ => return None,
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// One agent owns the chat's learning turn. Only its primary run identifies
/// the command in history, and a per-agent override must never turn a preview
/// (or ordinary message) into an update to shared memory.
fn check_learn_dispatch(
    request: &DispatchPromptNormalized,
    handles: &[String],
    segments: &HashMap<String, String>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let learning = runtime_contracts::learn_command_args(&request.prompt_text).is_some();
    if learning && handles.len() != 1 {
        return Err(bad_request("Choose one agent for /learn."));
    }
    if segments.values().any(|text| {
        text != request.prompt_text.trim()
            && (learning || runtime_contracts::learn_command_args(text).is_some())
    }) {
        return Err(bad_request("Send /learn as its own message."));
    }
    Ok(())
}

fn apply_agent_prompt_segment(
    request: &mut DispatchPromptNormalized,
    prompt_segments: &HashMap<String, String>,
    target: &AgentTarget,
    message_handles: &[String],
) {
    if let Some(segment) = prompt_segments
        .get(&target.handle)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        request.prompt_text = segment.to_string();
    }
    if target.claude_code {
        request.prompt_text = claude_code_words(&request.prompt_text, message_handles).to_string();
    }
}

/// The words a Claude Code agent's turn gets: its text after the mentions of
/// the message's own agents (`message_handles`) it opens with, and the commas
/// or colons after them, as in "@claude, fix the build", or the "and" between
/// them, as in "@claude and @codex add your names"
/// (docs/Local-Engine-Turns.md 11.22). Claude Code reads a leading `@name` as
/// another agent to hand the work to, and looks for one among its person's
/// own sessions before it starts. Any other leading `@word`, such as a Java
/// annotation or a person's name, stays, and so does everything after it. The
/// text stays whole when nothing would remain, when what remains would start
/// with `/`, which Claude Code would run as its own command, and when the
/// first mention runs into other text, such as "@claude's".
fn claude_code_words<'a>(text: &'a str, message_handles: &[String]) -> &'a str {
    let ours: HashSet<String> = message_handles
        .iter()
        .filter_map(|handle| normalize_agent_handle(handle))
        .collect();
    let separator = |ch: char| ch.is_whitespace() || ch == ',' || ch == ':';
    let mut rest = text.trim_start();
    let mut cut = false;
    loop {
        let candidate = if cut {
            rest.trim_start_matches(separator)
        } else {
            rest
        };
        // "and" between two of the message's own mentions joins them
        // (`message_turns::joins_mentions`); before anything else it stays.
        let mention = match cut
            .then(|| crate::message_turns::after_joining_word(candidate))
            .flatten()
        {
            Some(after) if after.starts_with('@') => after,
            _ => candidate,
        };
        let Some((handle, end)) = mention
            .starts_with('@')
            .then(|| parse_agent_mention_at(mention, 0))
            .flatten()
        else {
            rest = candidate;
            break;
        };
        let after = mention.get(end..).unwrap_or_default();
        if !ours.contains(&handle) || !(after.is_empty() || after.starts_with(separator)) {
            rest = candidate;
            break;
        }
        rest = after;
        cut = true;
    }
    let rest = rest.trim();
    if !cut || rest.is_empty() || rest.starts_with('/') {
        text
    } else {
        rest
    }
}

fn has_explicit_agent_mentions(metadata: &JsonValue) -> bool {
    metadata
        .as_object()
        .and_then(|map| map.get("agentSelection"))
        .and_then(JsonValue::as_object)
        .and_then(|selection| selection.get("mentions"))
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|value| value.as_str())
                .filter_map(normalize_agent_handle)
                .next()
                .is_some()
        })
        .unwrap_or(false)
}

/// The handles a dispatch with `metadata` reaches, as it resolves them: its
/// mentions, else its active agents, else @octo.
pub(crate) fn agent_selection_handles(metadata: &JsonValue) -> Vec<String> {
    extract_agent_selection_handles(metadata)
}

fn extract_agent_selection_handles(metadata: &JsonValue) -> Vec<String> {
    let selection = metadata
        .as_object()
        .and_then(|map| map.get("agentSelection"))
        .and_then(JsonValue::as_object);

    let list_for_key = |key: &str| -> Vec<String> {
        selection
            .and_then(|map| map.get(key))
            .and_then(JsonValue::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|value| value.as_str())
                    .filter_map(normalize_agent_handle)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };

    let mentions = list_for_key("mentions");
    let active = list_for_key("active");
    let raw = if !mentions.is_empty() {
        mentions
    } else {
        active
    };

    let mut seen = HashSet::<String>::new();
    let mut out = Vec::new();
    for handle in raw {
        if seen.insert(handle.clone()) {
            out.push(handle);
        }
    }

    if out.is_empty() {
        out.push("octo".to_string());
    }

    out
}

/// Whether every agent a dispatch with `metadata` reaches, for `user_id`, is
/// a Claude Code agent (crate::claude_code_lane): its handles as dispatch
/// resolves them, against that person's own saved agents. An automation asks
/// before it picks a runtime, which such a run never needs (11.7).
pub(crate) async fn selects_only_claude_code_agents(
    client: &(impl tokio_postgres::GenericClient + Sync),
    user_id: Uuid,
    metadata: &JsonValue,
) -> Result<bool, tokio_postgres::Error> {
    let handles = extract_agent_selection_handles(metadata);
    let row = client
        .query_one(
            "select count(*) filter (where provider = $3 and credential_id is null),
                    count(*)
               from user_agents
              where user_id = $1
                and lower(handle) = any($2::text[])
                and deleted_at is null",
            &[&user_id, &handles, &crate::claude_code_lane::PROVIDER],
        )
        .await?;
    let (claude_code, saved): (i64, i64) = (row.get(0), row.get(1));
    Ok(saved == handles.len() as i64 && claude_code == saved)
}

/// Avoid starting a machine for a scheduled run that would need a disabled
/// platform connection. Dispatch resolves the targets again under its own
/// transaction, including all login, subscription and local-engine checks.
pub(crate) async fn check_automation_ai_policy(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    user_id: Uuid,
    metadata: &JsonValue,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if crate::project_ai_policy::allows_managed_ai(transaction, project_id).await?
        || credentials::load_default_credential_id(transaction, Some(user_id))
            .await?
            .is_some()
    {
        return Ok(());
    }

    let targets = resolve_agent_targets(
        transaction,
        project_id,
        Some(user_id),
        extract_agent_selection_handles(metadata),
        None,
        true,
        false,
        &HashMap::new(),
    )
    .await?;
    if targets.iter().any(AgentTarget::needs_platform_ai) {
        return Err(crate::project_ai_policy::disabled());
    }
    Ok(())
}

/// The agents a dispatch's handles reach, for `user_id`, its person, each
/// with the AI its turn runs on (docs/Local-Engine-Turns.md 11.20): for a
/// turn that runs an AI (`ai_turn`), the agent's first AI and its backups are
/// walked in order, passing over any that is not one of its owner's live
/// sign-ins, and the first with room is taken, else the one whose limit
/// resets first (crate::sign_in_room::target_ai). A connection taken makes
/// the turn a job on that credential; a login taken makes it a lane turn on
/// the stretch of logins that holds it (`claude_code`), which then passes
/// L1-L3 as any Claude Code agent's does. `login_uses` says, by handle, how
/// the turn may use the agent's logins: one the lane would refuse the turn on
/// is passed over unless it is the agent's first AI with room, and a turn
/// that may not run on Claude Code takes another AI with room, or is refused
/// (`claude_code_lane::not_from_an_agents_job`). With none usable, and for a
/// turn that runs no AI, the target keeps what it had before backups: its own
/// usable connection, else the person's default, else Instafy AI, and a
/// Claude Code agent its first login, or none.
async fn resolve_agent_targets(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    user_id: Option<Uuid>,
    handles: Vec<String>,
    default_credential_id: Option<Uuid>,
    ai_turn: bool,
    require_saved_runtime: bool,
    login_uses: &HashMap<String, crate::sign_in_room::LoginUse>,
) -> Result<Vec<AgentTarget>, (StatusCode, Json<ApiError>)> {
    let mut targets = Vec::new();
    // The person's own sign-ins and their room, read once for every agent of
    // theirs the dispatch reaches.
    let owner_sign_ins = match user_id {
        Some(user_uuid) => {
            Some(crate::sign_in_room::OwnerSignIns::load(transaction, &user_uuid).await?)
        }
        None => None,
    };
    let default_credential_id = credentials::usable_user_credential_id(default_credential_id);

    for handle in handles {
        let mut agent_id: Option<Uuid> = None;
        let mut persistent_credential = None;
        let mut agent_ai: Option<crate::sign_in_room::AgentAiRow> = None;
        let mut runtime_id: Option<Uuid> = None;
        let mut display_name: Option<String> = None;
        let mut description: Option<String> = None;
        let mut avatar_seed: Option<String> = None;

        if let Some(user_uuid) = user_id {
            let row = transaction
                .query_typed_opt(
                    &format!(
                        "select ua.id as agent_id,
                            ua.reasoning_effort, ua.model, ua.provider,
                            case when $4 or {runs_its_agents} then own.id end as runtime_id,
                            ua.display_name as display_name,
                            ua.description as description,
                            ua.avatar_seed as avatar_seed,
                            {ai_columns}
                     from user_agents ua
                     left join user_agent_project_settings uaps
                       on uaps.user_id = ua.user_id
                      and uaps.agent_id = ua.id
                      and uaps.project_id = $3
                     -- Placement must respect even an unavailable agent pin.
                     left join runtimes own on own.id = uaps.runtime_id
                     left join runtime_leases own_lease on own_lease.id = own.active_lease_id
                     where ua.user_id = $1
                       and lower(ua.handle) = lower($2)
                       and ua.deleted_at is null
                     limit 1",
                        runs_its_agents = runtime::runtime_runs_its_agents("own", "own_lease"),
                        ai_columns = crate::sign_in_room::agent_ai_columns!("ua"),
                    ),
                    typed![&user_uuid, &handle, project_id, &require_saved_runtime],
                )
                .await
                .map_err(|error| {
                    internal_error(format!("failed to load agent credential mapping: {error}"))
                })?;
            if let Some(row) = row {
                agent_id = row.get("agent_id");
                runtime_id = row.get("runtime_id");
                display_name = row.get("display_name");
                description = row.get("description");
                avatar_seed = Some(row.get("avatar_seed"));
                let ai = crate::sign_in_room::AgentAiRow::of(&row);
                if row.get::<_, Option<&str>>("reasoning_effort") == Some("persistent")
                    && ai_agents::supports_persistent(
                        ai.credential_id,
                        row.get("provider"),
                        row.get("model"),
                    )
                {
                    persistent_credential = ai.credential_id;
                }
                agent_ai = Some(ai);
            }
        }

        if handle == "octo" && agent_id.is_none() {
            let (octo_agent_id, octo_display_name, octo_description) = match user_id {
                Some(user_id) => {
                    let profile =
                        ai_agents::load_or_create_octo_agent_profile(transaction, &user_id).await?;
                    (Some(profile.id), profile.display_name, profile.description)
                }
                None => (None, Some("Octo".to_string()), None),
            };
            agent_id = octo_agent_id;
            display_name = octo_display_name;
            description = octo_description;
            avatar_seed = Some("octo".to_string());
        }

        let login_use = login_uses.get(&handle).copied().unwrap_or_default();
        let (target_ai, chosen) = match (agent_ai.as_ref(), owner_sign_ins.as_ref()) {
            (Some(agent_ai), Some(owner)) => {
                crate::sign_in_room::target_ai(agent_ai, owner, ai_turn, login_use)
            }
            _ => (crate::sign_in_room::TargetAi::Fallback, None),
        };
        // A turn on Claude Code takes no credential, not even the person's
        // default one, and no runtime pin (crate::claude_code_lane).
        let (credential_id, runtime_id, claude_code, claude_code_login_ids, claude_code_login) =
            match target_ai {
                crate::sign_in_room::TargetAi::Credential(credential_id) => {
                    (Some(credential_id), runtime_id, false, Vec::new(), None)
                }
                crate::sign_in_room::TargetAi::ClaudeCode { login_ids, login } => {
                    (None, None, true, login_ids, login)
                }
                crate::sign_in_room::TargetAi::Fallback => {
                    (default_credential_id, runtime_id, false, Vec::new(), None)
                }
                crate::sign_in_room::TargetAi::NotOnClaudeCode => {
                    return Err(crate::claude_code_lane::not_from_an_agents_job());
                }
            };
        // Only a turn that runs an AI names the sign-in it runs on.
        let sign_in = chosen
            .or_else(|| {
                credential_id
                    .filter(|_| !claude_code)
                    .map(crate::sign_in_room::Chosen::default_connection)
            })
            .filter(|_| ai_turn);
        targets.push(AgentTarget {
            handle,
            agent_id,
            credential_id,
            runtime_id,
            display_name,
            description,
            avatar_seed,
            claude_code,
            claude_code_login_ids,
            claude_code_login,
            sign_in,
            persistent_credential,
        });
    }

    if targets.is_empty() {
        let (agent_id, display_name, description) = match user_id {
            Some(user_id) => {
                let profile =
                    ai_agents::load_or_create_octo_agent_profile(transaction, &user_id).await?;
                (Some(profile.id), profile.display_name, profile.description)
            }
            None => (None, Some("Octo".to_string()), None),
        };
        targets.push(AgentTarget {
            handle: "octo".to_string(),
            agent_id,
            credential_id: default_credential_id,
            runtime_id: None,
            display_name,
            description,
            avatar_seed: Some("octo".to_string()),
            claude_code: false,
            claude_code_login_ids: Vec::new(),
            claude_code_login: None,
            persistent_credential: None,
            sign_in: default_credential_id
                .filter(|_| ai_turn)
                .map(crate::sign_in_room::Chosen::default_connection),
        });
    }

    Ok(targets)
}

/// The seed every row of `target` carries (`metadata.agent.avatarSeed`): its
/// own, else its saved agent's id, else its handle. Dispatch first stamps a face
/// on each AI without a profile (`agent_faces`); one it gives none, Octo's alias
/// `ai`, keeps its handle.
fn effective_avatar_seed(target: &AgentTarget) -> String {
    target
        .avatar_seed
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string())
        .or_else(|| target.agent_id.map(|value| value.to_string()))
        .unwrap_or_else(|| target.handle.clone())
}

/// `target` as a notice it speaks (a runtime alert) names it: with its saved
/// agent's id, as its runs carry it, so a client draws the agent's profile.
fn notice_agent_identity(target: &AgentTarget) -> JsonValue {
    let mut identity = json!({
        "handle": target.handle,
        "displayName": target.display_name,
        "avatarSeed": effective_avatar_seed(target),
    });
    if let Some(agent_id) = target.agent_id {
        identity["id"] = json!(agent_id.to_string());
    }
    identity
}

/// A mixed message can permit edits while a single recipient may only read.
/// Keep that agent's run and job on the direct plan-only lease contract.
/// The shared prompt and the other recipients keep their own permissions.
/// A Claude Code agent's turn sent without write intent may change nothing
/// either, alone or under any scope, so it runs read-only too: without that
/// intent only a plan-only turn's lease carries the internal workspace token
/// (`agent::job_requires_internal_workspace_token`), which the person's
/// computer starts no Claude Code turn without.
fn apply_target_write_scope(
    request: &mut DispatchPromptNormalized,
    target: &AgentTarget,
    scope: Option<&AgentWriteScopeAssignment>,
) {
    apply_agent_write_scope_metadata(&mut request.metadata, scope);
    let reads_only = scope.is_some_and(AgentWriteScopeAssignment::is_read_only)
        || request.metadata["writeIntent"] != true;
    if target.claude_code && reads_only {
        request.execution_mode = EXECUTION_MODE_PLAN_ONLY.to_string();
        request.workspace_mode = WORKSPACE_MODE_SHARED_READ.to_string();
        request.metadata["execution_mode"] = json!(EXECUTION_MODE_PLAN_ONLY);
        request.metadata["executionMode"] = json!(WORKSPACE_MODE_SHARED_READ);
        request.metadata["workspaceMode"] = json!(WORKSPACE_MODE_SHARED_READ);
        request.metadata["writeIntent"] = json!(false);
    }
}

fn inject_agent_target_metadata(metadata: &mut JsonValue, target: &AgentTarget) {
    let map = ensure_object(metadata);
    let mut agent_map = JsonMap::new();
    agent_map.insert(
        "handle".to_string(),
        JsonValue::String(target.handle.clone()),
    );
    if let Some(agent_id) = target.agent_id {
        agent_map.insert("id".to_string(), JsonValue::String(agent_id.to_string()));
    }
    if let Some(display_name) = target.display_name.as_ref() {
        agent_map.insert(
            "displayName".to_string(),
            JsonValue::String(display_name.clone()),
        );
    }
    if let Some(description) = target.description.as_ref() {
        agent_map.insert(
            "description".to_string(),
            JsonValue::String(description.clone()),
        );
    }
    agent_map.insert(
        "avatarSeed".to_string(),
        JsonValue::String(effective_avatar_seed(target)),
    );
    map.insert("agent".to_string(), JsonValue::Object(agent_map));
}

/// Roster of every AI participant receiving an ambient evaluation dispatch
/// for this turn (handle plus display name/description when available), in
/// dispatch order. Stamped on each evaluation job payload so the delivered
/// turn can list the agent's AI peers.
fn build_ambient_ai_participants(agent_runs: &[(Uuid, AgentTarget)]) -> JsonValue {
    let participants = agent_runs
        .iter()
        .map(|(_, target)| {
            let mut entry = JsonMap::new();
            entry.insert(
                "handle".to_string(),
                JsonValue::String(target.handle.clone()),
            );
            if let Some(display_name) = target
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                entry.insert(
                    "displayName".to_string(),
                    JsonValue::String(display_name.to_string()),
                );
            }
            if let Some(description) = target
                .description
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                entry.insert(
                    "description".to_string(),
                    JsonValue::String(description.to_string()),
                );
            }
            JsonValue::Object(entry)
        })
        .collect::<Vec<_>>();
    JsonValue::Array(participants)
}

fn managed_ai_gate_message(managed_ai: &credentials::ManagedAiAccessResponse) -> String {
    if !managed_ai.enabled {
        return "Connect your own AI to continue. Managed Instafy AI is unavailable right now."
            .to_string();
    }

    if let Some(remaining) = managed_ai.remaining_prompts {
        if remaining <= 0 && managed_ai.daily_prompt_limit > 0 {
            return format!(
                "Connect your own AI to continue. You have used all {} Instafy AI prompts available today.",
                managed_ai.daily_prompt_limit
            );
        }
    }

    "Connect your own AI to continue. This request needs a personal AI connection.".to_string()
}

pub(crate) fn dispatch_requires_ai_access(intent: &str) -> bool {
    !intent.trim().eq_ignore_ascii_case("terminal_command")
}

/// Refusal for a dispatch whose platform job would run on a private
/// self-hosted runtime (a desktop or a self-hosted machine), which never
/// leases platform jobs (see `lease_next_agent_job`).
pub(crate) const MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE: &str =
    "Instafy AI runs on hosted machines, not on your own computer. In Machines, press \"Use best \
     available\" or unpin the agent, or connect your own AI to use this computer.";

/// Error code of that refusal, so callers can tell it from other failures.
pub(crate) const MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE: &str =
    "managed_ai_hosted_runtime_required";

/// `runtime_source` of a runtime an automation named for its run.
pub(crate) const AUTOMATION_RUNTIME_SOURCE: &str = "automation";

/// In that refusal's details, when the same run on a hosted runtime would not
/// be refused: an automation that was free to take any machine takes one.
const HOSTED_RUNTIME_WOULD_TAKE_KEY: &str = "hostedRuntimeWouldTake";

/// The refusal of a dispatch whose platform runs `private_runs` (run and
/// runtime, see [`platform_runs_on_private_self_hosted_runtimes`]) would have
/// only private runtimes to run on.
fn managed_ai_hosted_runtime_refusal(
    private_runs: &[(Uuid, Uuid)],
) -> (StatusCode, Json<ApiError>) {
    let mut runtime_ids: Vec<Uuid> = Vec::new();
    for (_, runtime_id) in private_runs {
        if !runtime_ids.contains(runtime_id) {
            runtime_ids.push(*runtime_id);
        }
    }
    (
        StatusCode::BAD_REQUEST,
        Json(ApiError::with_details(
            MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE,
            MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE,
            json!({ "runtimeIds": runtime_ids }),
        )),
    )
}

/// The refusal of an automation's run over the private runtime it named and
/// over nothing else: a hosted one would take it.
fn hosted_runtime_would_take_refusal(named_runtime_id: Uuid) -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::BAD_REQUEST,
        Json(ApiError::with_details(
            MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE,
            MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE,
            json!({
                "runtimeIds": [named_runtime_id],
                HOSTED_RUNTIME_WOULD_TAKE_KEY: true,
            }),
        )),
    )
}

/// Whether `error` is the refusal of a platform AI dispatch to a private
/// self-hosted runtime.
pub(crate) fn is_managed_ai_hosted_runtime_refusal(error: &(StatusCode, Json<ApiError>)) -> bool {
    error.1 .0.code.as_deref() == Some(MANAGED_AI_HOSTED_RUNTIME_REQUIRED_CODE)
}

/// Whether `error` is a [`hosted_runtime_would_take_refusal`].
pub(crate) fn a_hosted_runtime_would_take(error: &(StatusCode, Json<ApiError>)) -> bool {
    let details = error.1 .0.details.as_ref();
    details.is_some_and(|details| details.get(HOSTED_RUNTIME_WOULD_TAKE_KEY).is_some())
}

/// Why a managed participant of an ambient evaluation was not dispatched.
/// Its run is closed with the code as `metadata.managedAiSkipped.reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ManagedAiSkipReason {
    /// Its job would run on a private self-hosted runtime.
    SelfHostedRuntime,
    SpacePolicy,
}

impl ManagedAiSkipReason {
    fn code(self) -> &'static str {
        match self {
            Self::SelfHostedRuntime => "self_hosted_runtime",
            Self::SpacePolicy => crate::project_ai_policy::DISABLED_CODE,
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::SelfHostedRuntime => MANAGED_AI_SELF_HOSTED_RUNTIME_MESSAGE,
            Self::SpacePolicy => crate::project_ai_policy::DISABLED_MESSAGE,
        }
    }
}

/// The parent runtime (`multiAgentPlan.parentRuntimeId`) of a spread worker of
/// a skill-authored plan. Such a worker is not pinned, but
/// `lease_next_agent_job` lets only that runtime, or a runtime leased for the
/// plan's group, take it.
pub(crate) fn spread_plan_parent_runtime_id(metadata: &JsonValue) -> Option<Uuid> {
    if metadata_uses_personal_browser(metadata)
        || metadata_uses_shared_browser(metadata)
        || !metadata_allows_runtime_spread(metadata)
    {
        return None;
    }
    let plan = metadata.get("multiAgentPlan")?;
    plan.get("groupId")
        .and_then(JsonValue::as_str)
        .filter(|group_id| !group_id.is_empty())?;
    plan.get("parentRuntimeId")
        .and_then(JsonValue::as_str)
        .and_then(|runtime_id| Uuid::parse_str(runtime_id.trim()).ok())
}

/// Runs of the credential-less targets (the platform lane) whose job would
/// have only private self-hosted runtimes to run on, with the runtime that
/// decides it, in dispatch order. Callers pass only AI dispatches.
///
/// That is a job pinned to a private runtime, or a spread worker of a plan
/// whose parent runtime is private and whose extra runtimes would be too
/// ([`runtime::spread_plan_parent_is_private`]). Any other unpinned job is
/// not listed: the lease keeps it off private runtimes, and a hosted runtime
/// takes it. Neither is a job pinned to `unpinned_runtime_id`, the runtime
/// this dispatch unpins its queued jobs from once they are queued
/// ([`dispatch_unpins_jobs_from_its_runtime`]).
async fn platform_runs_on_private_self_hosted_runtimes(
    state: &AppState,
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    metadata: &JsonValue,
    agent_runs: &[(Uuid, AgentTarget)],
    preferred_runtime_id: Option<Uuid>,
    unpinned_runtime_id: Option<Uuid>,
) -> Result<Vec<(Uuid, Uuid)>, (StatusCode, Json<ApiError>)> {
    // Per runtime: whether it is private, and whether it is as the parent of
    // a spread plan.
    let mut privacy_by_runtime: HashMap<Uuid, (bool, bool)> = HashMap::new();
    let mut private_runs = Vec::new();
    for (run_id, target) in agent_runs {
        // A Claude Code agent's run is no platform run: it waits for its
        // person's own computer (crate::claude_code_lane).
        if target.credential_id.is_some() || target.claude_code {
            continue;
        }
        let (runtime_id, spread_plan_parent) =
            match target_runtime_for_agent_job(metadata, target.runtime_id, preferred_runtime_id) {
                Some(runtime_id) if Some(runtime_id) == unpinned_runtime_id => continue,
                Some(runtime_id) => (runtime_id, false),
                None => match spread_plan_parent_runtime_id(metadata) {
                    Some(runtime_id) => (runtime_id, true),
                    None => continue,
                },
            };
        let (runtime_private, spread_parent_private) = match privacy_by_runtime.get(&runtime_id) {
            Some(privacy) => *privacy,
            None => {
                let row = transaction
                    .query_opt(
                        "select provider, capabilities
                         from runtimes
                         where project_id = $1 and id = $2",
                        &[project_id, &runtime_id],
                    )
                    .await
                    .map_err(|error| {
                        internal_error(format!("failed to load managed AI target runtime: {error}"))
                    })?;
                let privacy = row.map_or((false, false), |row| {
                    let provider = row.get::<_, String>("provider");
                    let capabilities = row.get::<_, JsonValue>("capabilities");
                    (
                        runtime::runtime_is_private_self_hosted(state, &provider, &capabilities),
                        runtime::spread_plan_parent_is_private(state, &provider, &capabilities),
                    )
                });
                privacy_by_runtime.insert(runtime_id, privacy);
                privacy
            }
        };
        let is_private = if spread_plan_parent {
            spread_parent_private
        } else {
            runtime_private
        };
        if is_private {
            private_runs.push((*run_id, runtime_id));
        }
    }
    Ok(private_runs)
}

/// Whether one of this dispatch's turns runs on Instafy AI and would be refused
/// on the runtime the dispatch has come to, a private self-hosted one on
/// `provider`, when a hosted one could take it.
///
/// No for a dispatch that follows its runtime for a reason of its own: a
/// browser's turn, a spread plan's, a send an agent's job makes from that
/// runtime, and a service-role dispatch.
fn instafy_ai_could_run_elsewhere(
    state: &AppState,
    context: &RequestContext,
    request: &DispatchPromptNormalized,
    agent_runs: &[(Uuid, AgentTarget)],
    provider: &str,
) -> bool {
    // With managed AI off the credential-less lane is not Instafy AI, and its
    // own gate refuses the turn wherever it would run.
    let instafy_ai_runs_on_it = state.config.managed_ai_enabled
        && dispatch_requires_ai_access(&request.intent)
        && agent_runs.iter().any(|(_, target)| {
            target.credential_id.is_none() && !target.claude_code && target.runtime_id.is_none()
        });
    // With no hosted provider to go to, an unpinned job would wait forever.
    let hosted_provider = request
        .runtime_type
        .clone()
        .unwrap_or_else(|| state.provider_registry.default_provider_id());
    instafy_ai_runs_on_it
        && runtime::provider_is_private_self_hosted_or_quarantined(state, provider)
        && !runtime::provider_is_private_self_hosted_or_quarantined(state, &hosted_provider)
        && !context.is_service_role
        && request.delegating_job.is_none()
        && !metadata_uses_personal_browser(&request.metadata)
        && !metadata_uses_shared_browser(&request.metadata)
        && !metadata_allows_runtime_spread(&request.metadata)
}

/// Whether nobody chose `runtime_id`, the private runtime this dispatch has
/// come to.
///
/// A desktop is selected for its owner the moment it connects, Studio names
/// whichever machine it finds ready, and a chat keeps asking for the machine
/// it was last on. Refusing a turn on Instafy AI over a runtime it came to in
/// one of those ways leaves Instafy AI stuck for as long as the person's
/// computer is connected.
///
/// The person's pick in Machines (`stored`) is a choice, and so is a runtime
/// the request names (`named_runtime_id`) that its chat has not been on: the
/// turn is refused there, with a message that says why.
async fn nobody_chose_this_runtime(
    transaction: &Transaction<'_>,
    request: &DispatchPromptNormalized,
    conversation_id: &Uuid,
    stored: Option<&crate::state::RuntimePreferenceEntry>,
    named_runtime_id: Option<Uuid>,
    runtime_id: Uuid,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    if let Some(stored) = stored.filter(|stored| stored.runtime_id == Some(runtime_id)) {
        return Ok(!stored.chosen_by_a_person());
    }
    if named_runtime_id != Some(runtime_id) || !request.prefer_runtime {
        return Ok(true);
    }
    // Studio asks for the machine its chat was last on in the same words as a
    // caller that means one, so the chat's own messages tell the two apart.
    let runtime_id = runtime_id.to_string();
    let row = transaction
        .query_typed_one(
            "select exists (
                 select 1 from conversation_messages
                 where conversation_id = $1
                   and metadata #>> '{runtimePreference,runtimeId}' = $2
             )",
            typed![conversation_id, &runtime_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to read the machines a conversation was on: {error}"
            ))
        })?;
    Ok(row.get(0))
}

/// The hosted runtime selected for everyone in the space, if one is, and its
/// provider. For a person whose own computer is selected, that computer stands
/// before it.
async fn hosted_runtime_selected_for_the_space(
    state: &AppState,
    transaction: &Transaction<'_>,
    project_id: &Uuid,
) -> Result<Option<(crate::state::RuntimePreferenceEntry, String)>, (StatusCode, Json<ApiError>)> {
    let Some(selected) = state.runtime_preferences.get(project_id).await else {
        return Ok(None);
    };
    let Some(runtime_id) = selected.runtime_id else {
        return Ok(None);
    };
    let runtime =
        workspace::fetch_runtime_candidate_with_client(transaction, project_id, &runtime_id)
            .await?;
    Ok(runtime
        .filter(|runtime| {
            !runtime::runtime_is_private_self_hosted(
                state,
                &runtime.provider,
                &runtime.capabilities,
            )
        })
        .map(|runtime| (selected, runtime.provider)))
}

/// Whether a hosted runtime could take a turn that leaves a private one: the
/// one selected for the space can be started, or with none selected the space's
/// own, or any of the space's is up. Otherwise its job would wait forever, and
/// its prompt would be charged all the same.
async fn a_hosted_runtime_could_take(
    state: &AppState,
    transaction: &Transaction<'_>,
    project: &ProjectRecord,
    request: &DispatchPromptNormalized,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let selected = hosted_runtime_selected_for_the_space(state, transaction, &project.id).await?;
    let provider = request
        .runtime_type
        .clone()
        .or(selected.map(|(_, provider)| provider))
        .unwrap_or_else(|| state.provider_registry.default_provider_id());
    if runtime::provider_can_start_a_runtime(state, &provider, project.org_id) {
        return Ok(true);
    }
    ready_hosted_runtime_id(state, transaction, &project.id)
        .await
        .map(|runtime_id| runtime_id.is_some())
        .map_err(|error| internal_error(format!("failed to look for a hosted runtime: {error}")))
}

/// The newest of the space's hosted runtimes that can run a queued job now.
pub(crate) async fn ready_hosted_runtime_id(
    state: &AppState,
    client: &(impl tokio_postgres::GenericClient + Sync),
    project_id: &Uuid,
) -> Result<Option<Uuid>, tokio_postgres::Error> {
    let rows = client
        .query(
            "select id, provider, status, last_seen_at, capabilities
             from runtimes
             where project_id = $1
               and status in ('ready', 'running')
             order by updated_at desc",
            &[project_id],
        )
        .await?;
    Ok(rows.into_iter().find_map(|row| {
        let provider: String = row.get("provider");
        let capabilities: JsonValue = row.get("capabilities");
        (!runtime::runtime_is_private_self_hosted(state, &provider, &capabilities)
            && runtime_is_dispatch_ready(row.get("status"), row.get("last_seen_at"), &capabilities))
        .then(|| row.get("id"))
    }))
}

/// Close the already-inserted run of a managed ambient participant that is
/// not dispatched. It gets no job and, as for every ambient turn, nothing is
/// written to the conversation on the agent's behalf: the reason stays on the
/// run.
async fn skip_managed_ai_ambient_participant(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    run_id: &Uuid,
    reason: ManagedAiSkipReason,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let updated = transaction
        .execute(
            "update runs
             set status = 'canceled',
                 progress_stage = null,
                 last_message = $3,
                 metadata =
                     (case
                        when jsonb_typeof(metadata) = 'object' then metadata
                        else '{}'::jsonb
                      end)
                     || jsonb_build_object(
                         'managedAiSkipped',
                         jsonb_build_object('reason', $4::text)
                     ),
                 updated_at = now()
             where id = $1
               and project_id = $2
               and status = 'queued'",
            &[run_id, project_id, &reason.message(), &reason.code()],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to close skipped managed AI run: {error}"))
        })?;
    if updated != 1 {
        return Err(internal_error(
            "skipped managed AI participant has no queued run",
        ));
    }
    Ok(())
}

/// Close the already-inserted run of an ambient participant that is a Claude
/// Code agent which can't take the evaluation, or none of whose person's
/// computers could take it now (crate::claude_code_lane, 11.7). It gets no
/// job, and nothing is written to the conversation on the agent's behalf: the
/// reason stays on the run.
async fn skip_claude_code_ambient_participant(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    run_id: &Uuid,
    reason: &str,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let updated = transaction
        .execute(
            "update runs
             set status = 'canceled',
                 progress_stage = null,
                 last_message = $3,
                 metadata =
                     (case
                        when jsonb_typeof(metadata) = 'object' then metadata
                        else '{}'::jsonb
                      end)
                     || $4::jsonb,
                 updated_at = now()
             where id = $1
               and project_id = $2
               and status = 'queued'",
            &[
                run_id,
                project_id,
                &crate::claude_code_lane::skipped_run_message(reason),
                &crate::claude_code_lane::skipped_run_metadata(reason),
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!("failed to close skipped Claude Code run: {error}"))
        })?;
    if updated != 1 {
        return Err(internal_error(
            "skipped Claude Code participant has no queued run",
        ));
    }
    Ok(())
}

#[instrument(skip(state, headers, payload))]
async fn dispatch_prompt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<DispatchPromptRequest>,
) -> Result<Json<DispatchPromptResponse>, (StatusCode, Json<ApiError>)> {
    let context = authenticate_request(&state.config, &headers).await?;
    let mut request = normalize_dispatch_request(payload)?;
    request.trigger = JobTrigger::of_send(&state.config, &context, &request.metadata);

    if !state.config.dev_mode && !context.is_service_role {
        if let Some(user_id) = context.user_id {
            state
                .rate_limiter
                .enforce(
                    format!("dispatch:user:{user_id}"),
                    90,
                    Duration::from_secs(60),
                )
                .await
                .map_err(|limit| {
                    let seconds = limit.retry_after.as_secs().max(1);
                    too_many_requests(format!("Too many prompts. Try again in {seconds}s."))
                })?;
        }
    }

    let conversation_was_missing = request.conversation_id.is_none();
    if request.conversation_id.is_none() {
        request.conversation_id = Some(Uuid::new_v4());
        request.conversation_raw = request.conversation_id.map(|value| value.to_string());
    }
    request.conversation_is_new = request.conversation_is_new || conversation_was_missing;

    if let Some(conversation_id) = request.conversation_id {
        conversations::inject_conversation_metadata(&mut request.metadata, &conversation_id);
    }

    let response = process_dispatch_prompt(&state, &context, request).await?;
    Ok(Json(response))
}

pub(crate) async fn process_dispatch_prompt(
    state: &AppState,
    context: &RequestContext,
    request: DispatchPromptNormalized,
) -> Result<DispatchPromptResponse, (StatusCode, Json<ApiError>)> {
    // Dispatch can be nested beneath completion, recovery and worker-answer
    // checkpoints. Heap-own its state so each caller does not embed the full
    // dispatch future in its own stack frame; keep execution inline and scoped.
    Box::pin(process_dispatch_prompt_timed(
        state,
        context,
        request,
        &mut DispatchPhaseTimings::default(),
    ))
    .await
}

pub(crate) async fn process_dispatch_prompt_timed(
    state: &AppState,
    context: &RequestContext,
    mut request: DispatchPromptNormalized,
    timings: &mut DispatchPhaseTimings,
) -> Result<DispatchPromptResponse, (StatusCode, Json<ApiError>)> {
    let started = Instant::now();
    let candidate = Box::pin(automatic_partner::plan(state, context, &mut request)).await?;
    // Only the controller can bind an isolated research step to its recipient.
    ensure_object(&mut request.metadata).remove("researchAgentId");
    crate::conversation_goals::strip_job_claims(&mut request.metadata);
    if request.goal_wakeup.is_none()
        && crate::conversation_goals::is_legacy_automatic_continuation(&request.metadata)
    {
        return Err(crate::conversation_goals::conflict(
            "Goal continuation is now managed by the controller. Refresh this client.",
        ));
    }
    crate::task_usage::strip_authoring_claims(&mut request.metadata);
    crate::user_input_requests::routing::strip_claims(&mut request.metadata);
    // Only a runtime's step carries an activity label (crate::chat_activity).
    crate::chat_activity::strip_activity_claims(&mut request.metadata);
    // A pressed browser card's site is its person's OK, so only their own
    // message may name one.
    strip_browser_card_sites_unless_person(&mut request.metadata, context);
    // "Via a site" is the controller's to say: a client's claim is checked
    // against the previews this sender can see below, and refused otherwise.
    let site_intent_claim = crate::site_intent::take_site_intent_claim(&mut request.metadata);
    // "This continues a browser turn" is the controller's to say too: the
    // claim is checked below, under the conversation's dispatch fence.
    let hand_back_claim = crate::browser_hand_back::take_hand_back_claim(&mut request.metadata);
    // So are "Instafy sent this again by itself" and "this carries on Octo's
    // card", which decide what the turn costs (crate::system_turns): only the
    // checks below stamp them.
    crate::system_turns::strip_system_turn_stamps(&mut request.metadata);
    let automatic_retry_claim = crate::system_turns::automatic_retry_claim(&request.metadata);
    conversations::normalize_human_mention_metadata(&mut request.metadata)?;
    // Parity with the record path: untrusted callers must not persist a forged
    // controller participation marker through gate-bypassing dispatches (e.g.
    // explicit @octo). The controller stamps its own resolution for ambient
    // turns further down.
    if !context.is_service_role {
        conversations::strip_client_group_participation_claims(&mut request.metadata);
        // Who an AI is, and so the face it wears, is the controller's to stamp
        // (`inject_agent_target_metadata`). A caller's own `agent` would only
        // ride onto the person's message as an AI's identity.
        if let Some(map) = request.metadata.as_object_mut() {
            map.remove("agent");
        }
        // Only the controller says a turn belongs to a team's plan, as on the
        // record path: a job's `multiAgentPlan` fills its `parent_job_id`,
        // `plan_group_id` and `agent_role`, which the team's checkpoints and its
        // lost lead's recovery trust. A runtime posts its plan as a message and
        // the controller dispatches the team itself, as the service role.
        conversations::strip_client_plan_claims(&mut request.metadata);
    }
    // Only the controller stamps a turn as run on its person's own Claude
    // Code, writes its failure code and marks a skipped one
    // (crate::claude_code_lane): no caller's copy survives, the service
    // role's included.
    crate::claude_code_lane::strip_client_marks(&mut request.metadata);
    // Only dispatch makes a run wait for another agent's turn
    // (crate::message_turns).
    crate::message_turns::strip_client_marks(&mut request.metadata);
    // Browser control is bound to the runtime that owns the visible page.
    // Capture the caller's explicit runtime before project/conversation
    // preferences are considered so these requests can never drift to an
    // agent-specific or hosted runtime later in dispatch.
    let strict_personal_browser_runtime_id =
        personal_browser_runtime_id(&request.metadata, request.runtime_id)?;
    let strict_shared_browser_runtime_id =
        shared_browser_runtime_id(&request.metadata, request.runtime_id)?;
    if strict_shared_browser_runtime_id.is_some() {
        canonicalize_shared_browser_request(&mut request)?;
    }
    let strict_browser_runtime_id =
        strict_personal_browser_runtime_id.or(strict_shared_browser_runtime_id);
    // The conversation's own last machine fills this in below.
    let named_runtime_id = request.runtime_id;

    let mut connection = state
        .pool
        .get()
        .await
        .map_err(|error| internal_error(format!("failed to get connection: {error}")))?;
    let mut transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;

    let project =
        ensure_project_record_for_dispatch(&transaction, &state.config, &request, context).await?;
    crate::ensure_project_access(&transaction, &project, context, request.session_id).await?;
    ensure_project_prompt_access(&transaction, &project, context, request.session_id).await?;

    if let Some(user_id) = context.user_id {
        let map = ensure_object(&mut request.metadata);
        map.entry("userId".to_string())
            .or_insert_with(|| JsonValue::String(user_id.to_string()));
    }

    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to finalize project ensure: {error}")))?;

    if let Some(claim) = site_intent_claim.as_ref() {
        // An ask that does not check out is refused, not sent without its
        // site: the clicker hears it was not sent. A send-queue entry was
        // checked and counted when it was queued; it is re-checked here (the
        // preview may have closed since) but not counted again.
        let verified =
            crate::site_intent::require_site_intent(state, &project.id, context, claim).await?;
        if request.dispatch_queue_entry_id.is_none() {
            crate::site_intent::charge_site_ask(state, &verified).await?;
        }
        ensure_object(&mut request.metadata).insert(
            crate::site_intent::SITE_INTENT_KEY.to_string(),
            verified.json,
        );
    }

    let (selected_runtime_preference, mut runtime_preference_target_user) =
        if let Some(user_id) = context.user_id {
            if let Some(preference) = state
                .runtime_preferences
                .get_private(&project.id, &user_id)
                .await
            {
                (Some(preference), Some(user_id))
            } else {
                (state.runtime_preferences.get(&project.id).await, None)
            }
        } else {
            (state.runtime_preferences.get(&project.id).await, None)
        };
    let mut project_runtime_preference = if let Some(preference) = selected_runtime_preference {
        let accessible = if let Some(runtime_id) = preference.runtime_id {
            workspace::fetch_runtime_candidate_with_client(&*connection, &project.id, &runtime_id)
                .await?
                .is_some_and(|candidate| {
                    runtime::self_hosted_runtime_is_accessible_to_user(
                        &state,
                        &candidate.provider,
                        &candidate.capabilities,
                        context.user_id,
                        context.is_service_role,
                    )
                })
        } else {
            true
        };
        accessible.then_some(preference)
    } else {
        None
    };

    transaction = connection
        .transaction()
        .await
        .map_err(|error| internal_error(format!("failed to start transaction: {error}")))?;
    let transaction_started = Instant::now();
    timings.pre = Some(transaction_started.duration_since(started));

    // The project ensure above already gave the project an org and its default
    // subscription, and committed both; checking again here cost six round
    // trips inside the transaction that keeps the job hidden from runtimes.
    crate::ensure_project_access(&transaction, &project, context, request.session_id).await?;
    ensure_project_prompt_access(&transaction, &project, context, request.session_id).await?;
    // This snapshot informs the planner; admission still checks current controller policy.
    // Always replace client-authored metadata rather than trusting a requested limit.
    let team_settings = crate::multi_agent_settings::load(&transaction, &project.id).await?;
    ensure_object(&mut request.metadata)
        .insert("multiAgentSettings".to_string(), json!(team_settings));

    let strict_browser_runtime_record = if let Some(runtime_id) = strict_personal_browser_runtime_id
    {
        Some(
            ensure_personal_browser_runtime_dispatchable(
                &transaction,
                &project.id,
                &runtime_id,
                context.user_id,
            )
            .await?,
        )
    } else if let Some(runtime_id) = strict_shared_browser_runtime_id {
        Some(
            ensure_shared_browser_runtime_dispatchable(
                &state,
                &transaction,
                &project.id,
                &runtime_id,
            )
            .await?,
        )
    } else {
        None
    };

    let conversation =
        conversations::ensure_conversation_record(&transaction, &project, &mut request, context)
            .await?;
    if request.research_agent_id.is_some() {
        research::check_conversation(&transaction, context, &conversation).await?;
    }

    if request.allow_internal_review {
        conversations::require_internal_review_anchor(&transaction, &conversation.id).await?;
    } else {
        conversations::ensure_not_internal_conversation(&transaction, &conversation.id).await?;
    }
    // Prevent public request metadata from impersonating a hidden execution.
    if let Some(map) = request.metadata.as_object_mut() {
        map.remove("internalPurpose");
        if !request.allow_internal_review {
            map.remove("spaceReview");
        }
    }
    if request.allow_internal_review {
        request.metadata["internalPurpose"] = json!("space_review");
    }
    // Who can read this chat, for what its jobs put where the whole space
    // reads it: a version's title in History (runtime-agent
    // `workspace_commit::version_title`).
    let conversation_visibility =
        conversations::effective_visibility(&transaction, &conversation.id).await?;

    // Every dispatch that can create an agent job crosses this fence. Most
    // internal callers intentionally retain their existing overlap policy,
    // but interactive sends and send-queue drains perform their authoritative
    // lane-idle comparison while holding the same lock as job insertion. This
    // closes the stale-client/drain race across controller processes.
    let dispatch_fence_key = format!("conversation-dispatch:{}", conversation.id);
    transaction
        .query_typed_one(
            "select pg_advisory_xact_lock(hashtextextended($1, 0))",
            typed![&dispatch_fence_key],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to acquire conversation dispatch fence: {error}"
            ))
        })?;

    let subscription = request.support_claim.and_then(|claim| claim.subscription);
    if request.support_claim.is_some() || conversation.thread_kind.as_deref() == Some("automation")
    {
        crate::automations::subscription::authorize_dispatch(
            &transaction,
            conversation.id,
            context.user_id,
            subscription,
        )
        .await?;
    }
    let mut existing_recorded_message = None;
    if request.placement.is_none() {
        runtime::agent_capacity::check_retry(&transaction, conversation.id, &request.metadata)
            .await?;
    }
    if !should_suppress_dispatch_user_message(&request.metadata) {
        if let Some(client_message_id) =
            conversations::extract_client_message_id_from_metadata(&request.metadata)
        {
            let advisory_lock_key = conversations::conversation_message_idempotency_lock_key(
                &conversation.id,
                &client_message_id,
            );
            transaction
                .query_typed_one(
                    "select pg_advisory_xact_lock($1)",
                    typed![&advisory_lock_key],
                )
                .await
                .map_err(|error| {
                    internal_error(format!(
                        "failed to acquire dispatch message idempotency lock: {error}"
                    ))
                })?;

            if let Some(existing) = conversations::find_conversation_message_by_client_message_id(
                &transaction,
                &conversation.id,
                &client_message_id,
            )
            .await?
            {
                conversations::ensure_conversation_message_idempotency_match(
                    &existing,
                    context.user_id,
                    "user",
                    &request.prompt_text,
                )?;
                if let Some(agent) = request.research_agent_id {
                    research::check_replay(&existing, agent, &request.metadata)?;
                }
                if request.placement.is_some() {
                    // The existing message may have been sent without this
                    // requirement. Never report that run as a new placement.
                    return Err((StatusCode::CONFLICT, Json(ApiError::new(
                        "This message was already sent. Check the original run before retrying.",
                    ))));
                }
                if let Some(existing_run_id) = existing.run_id {
                    crate::conversation_goals::record_dispatch(
                        &transaction,
                        request.goal_wakeup,
                        existing_run_id,
                    )
                    .await?;
                    transaction.commit().await.map_err(|error| {
                        internal_error(format!(
                            "failed to finalize duplicate dispatch lookup: {error}"
                        ))
                    })?;
                    return Ok(DispatchPromptResponse {
                        run_id: Some(existing_run_id),
                        run_ids: None,
                        prompt_id: existing.prompt_id,
                        job_id: None,
                        job_ids: None,
                        status: "queued".to_string(),
                        conversation_id: Some(conversation.id),
                    });
                }
                if conversations::is_controller_enforced_silent_group_message(&existing.metadata) {
                    transaction.commit().await.map_err(|error| {
                        internal_error(format!(
                            "failed to finalize duplicate human-only dispatch lookup: {error}"
                        ))
                    })?;
                    return Ok(recorded_dispatch_response(conversation.id));
                }
                existing_recorded_message = Some(existing);
            }
        }
    }

    // In a conversation a device grant names, only the grant's person's own
    // messages start agent turns. Anyone else's is recorded and starts
    // nothing, so their words never become a turn there.
    if !crate::device_grants::starts_agent_turns(
        &state.config,
        &transaction,
        &conversation.id,
        context,
        request.trigger.as_ref(),
    )
    .await?
    {
        if request.placement.is_some() || request.research_agent_id.is_some() {
            return Err(crate::forbidden("This message cannot start an agent turn."));
        }
        record_without_a_turn(
            state,
            transaction,
            context,
            &project,
            &conversation,
            &request,
            existing_recorded_message.is_some(),
        )
        .await?;
        return Ok(recorded_dispatch_response(conversation.id));
    }

    // A send an agent's job makes with its token never starts a Claude Code
    // turn (crate::claude_code_lane, 11.5): refused here, before the busy
    // chat's check could turn it into a queue entry that drains as the
    // person's own.
    if request.delegating_job.is_some() && dispatch_requires_ai_access(&request.intent) {
        if let Some(person) = context.user_id {
            if crate::claude_code_lane::selects_a_claude_code_agent(
                &transaction,
                person,
                &request.metadata,
            )
            .await?
            {
                return Err(crate::claude_code_lane::not_from_an_agents_job());
            }
        }
    }

    // The turns that keep an agent this send names busy, by its handle, when
    // the send expects its agents idle and goes out all the same because
    // another agent it names is idle: that agent's turn waits for them
    // (crate::message_turns::waits_for_busy_agents, 11.22, D61).
    let mut busy_agent_turns: HashMap<String, Vec<crate::message_turns::BusyTurn>> = HashMap::new();
    // Idempotent retries must win before the optimistic lane comparison. A
    // retry of a successfully admitted message naturally finds its own active
    // job and must return that run, never enqueue a duplicate follow-up.
    if request.expected_lane_idle {
        let requested_handles = extract_agent_selection_handles(&request.metadata);
        if runtime_contracts::learn_command_args(&request.prompt_text).is_some() {
            let segments =
                extract_agent_selection_prompt_segments(&request.metadata, &requested_handles);
            check_learn_dispatch(&request, &requested_handles, &segments)?;
        }
        // A teammate's local-engine turn that still waits for their own
        // computer, possibly for days, keeps nobody else's agent busy: its
        // handle names their agent, not this person's
        // (crate::claude_code_lane, docs/Local-Engine-Turns.md 11.7). Nor does
        // a teammate's turn that has not started and still waits for an
        // earlier turn (crate::message_turns, 11.22), which may itself wait
        // for their computer.
        let rows = transaction
            .query(
                concat!(
                    "select id, run_id, payload,
                        status = 'queued' and lease_attempts = 0 and engine is not null
                          as waits_for_a_computer
                 from agent_jobs
                 where conversation_id = $1
                   and status in ('queued','leased')
                   and not (
                       status = 'queued'
                       and lease_attempts = 0
                       and (payload ->> 'user_id') is distinct from $2
                       and (
                           engine is not null
                           or ",
                    crate::message_turns::waits_for_an_earlier_turn!("agent_jobs"),
                    "
                       )
                   )
                 order by created_at, id"
                ),
                &[
                    &conversation.id,
                    &context.user_id.map(|user_id| user_id.to_string()),
                ],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to verify dispatch lane availability: {error}"
                ))
            })?;
        let mut active_turns: HashMap<String, Vec<crate::message_turns::BusyTurn>> = HashMap::new();
        // This person's agents each of whose turns here waits for one of
        // their computers, with the first of those turns.
        let mut waiting_agents: HashMap<String, Uuid> = HashMap::new();
        let mut has_unknown_active_lane = false;
        for row in rows {
            let payload = row.get::<_, PgJson<JsonValue>>("payload").0;
            let handle = payload
                .get("metadata")
                .and_then(JsonValue::as_object)
                .and_then(|metadata| metadata.get("agent"))
                .and_then(JsonValue::as_object)
                .and_then(|agent| agent.get("handle"))
                .and_then(JsonValue::as_str)
                .and_then(normalize_agent_handle);
            if let Some(handle) = handle {
                if row.get::<_, bool>("waits_for_a_computer") {
                    if !active_turns.contains_key(&handle) {
                        waiting_agents.insert(handle.clone(), row.get("id"));
                    }
                } else {
                    waiting_agents.remove(&handle);
                }
                active_turns
                    .entry(handle)
                    .or_default()
                    .push(crate::message_turns::BusyTurn {
                        job_id: row.get("id"),
                        run_id: row.get("run_id"),
                    });
            } else {
                has_unknown_active_lane = true;
            }
        }
        // A teammate's entry that waits behind their own local-engine turn,
        // itself waiting for their computer, holds up nobody else either. Nor
        // does one that only asks agents about a message the chat has already
        // (crate::send_queue::IN_THE_CHAT_KEY).
        let reservation_rows = transaction
            .query(
                "select request
                 from conversation_send_queue
                 where conversation_id = $1
                   and (
                     (
                       status = 'dispatched'
                       and dispatched_run_id is null
                       and dispatched_at >= now() - interval '10 minutes'
                       and ($2::uuid is null or id <> $2)
                     )
                     or (
                       $2::uuid is null
                       and status = 'queued'
                       and not (request ? 'inTheChat')
                       and not (
                         user_id is distinct from $3
                         and exists (
                             select 1 from agent_jobs waiting
                              where waiting.conversation_id = conversation_send_queue.conversation_id
                                and waiting.engine is not null
                                and waiting.status = 'queued'
                                and waiting.lease_attempts = 0
                                and (waiting.payload ->> 'user_id') = conversation_send_queue.user_id::text
                         )
                       )
                     )
                   )",
                &[
                    &conversation.id,
                    &request.dispatch_queue_entry_id,
                    &context.user_id,
                ],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to verify queued lane reservations: {error}"
                ))
            })?;
        let mut held_handles = HashSet::new();
        for row in reservation_rows {
            let queued_request = row.get::<_, PgJson<JsonValue>>("request").0;
            let metadata = queued_request
                .get("metadata")
                .cloned()
                .unwrap_or_else(|| json!({}));
            held_handles.extend(extract_agent_selection_handles(&metadata));
        }
        // A send whose agents are all busy, or one of whose agents a queued
        // message holds, waits whole in the send queue, as before. One that
        // also names an idle agent goes out now, and each busy one's turn
        // waits for the turns that agent already has (11.22, D61). A goal's
        // wake-up still needs every agent it names idle, so it never adds a
        // turn behind another (11.7).
        let busy_agents = if request.goal_wakeup.is_some() {
            crate::message_turns::BusyAgents::Refuse
        } else {
            crate::message_turns::BusyAgents::Wait
        };
        let waits = if has_unknown_active_lane {
            None
        } else {
            crate::message_turns::waits_for_busy_agents(
                &requested_handles,
                &active_turns,
                &held_handles,
                busy_agents,
            )
        };
        if let Some(waits) = waits {
            busy_agent_turns = waits;
        } else {
            // A message for the people in the chat never waits for an agent:
            // everyone reads it now, and its sender's agents are asked whether
            // to join in once they are free
            // (docs/Group-Conversation-Participation.md). What a turn brings
            // with it, the chat's goal say, stays with the one that asks them.
            let for_the_people = request.ask_agents_later.is_some()
                && hand_back_claim.is_none()
                && automatic_retry_claim.is_none()
                && read_group_participation(
                    &transaction,
                    context,
                    &project,
                    &conversation,
                    &request,
                    strict_browser_runtime_id.is_some(),
                    existing_recorded_message.as_ref(),
                )
                .await?
                .is_some_and(|(participation, _)| participation.is_for_people());
            if for_the_people {
                // An agent whose turn waits for a computer that is away sits
                // the message out, as it would with no turn here
                // (docs/Local-Engine-Turns.md 11.7).
                let mut asks_later = false;
                for handle in &requested_handles {
                    let sits_it_out = match (waiting_agents.get(handle), context.user_id) {
                        (Some(turn), Some(person)) => {
                            crate::claude_code_lane::waits_for_a_computer_that_is_away(
                                state,
                                &transaction,
                                &project.id,
                                person,
                                *turn,
                            )
                            .await?
                        }
                        _ => false,
                    };
                    asks_later |= !sits_it_out;
                }
                conversations::strip_silent_group_views(&mut request.metadata);
                if asks_later {
                    crate::send_queue::ask_agents_later(
                        &transaction,
                        context,
                        &conversation,
                        &request,
                    )
                    .await?;
                }
                record_without_a_turn(
                    state,
                    transaction,
                    context,
                    &project,
                    &conversation,
                    &request,
                    existing_recorded_message.is_some(),
                )
                .await?;
                if asks_later {
                    // An agent may have finished while this was written.
                    crate::send_queue::spawn_send_queue_drain(state.clone(), conversation.id);
                }
                return Ok(recorded_dispatch_response(conversation.id));
            }
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::with_details(
                    "The selected agent lane became busy before this message was dispatched.",
                    "dispatch_lane_busy",
                    json!({
                        "conversationId": conversation.id,
                        "targetAgentHandles": requested_handles,
                    }),
                )),
            ));
        }
    }

    // A hand-back resumes the building turn with what a browser turn found,
    // once per browser turn and one hop only (crate::browser_hand_back): in
    // the lane of the turn whose card it carries on, with no more than that
    // turn could write.
    if let Some(claim) = hand_back_claim.as_ref() {
        let checked = crate::browser_hand_back::require_hand_back(
            &transaction,
            &conversation.id,
            context,
            claim,
            &request.metadata,
        )
        .await?;
        let metadata = ensure_object(&mut request.metadata);
        checked.continues.bind(metadata);
        metadata.insert(
            crate::browser_hand_back::HAND_BACK_KEY.to_string(),
            checked.record,
        );
        // It asks only what Studio asks: it costs nothing unless it ends with
        // a reply (crate::system_turns), so no request of the sender's rides
        // on it.
        request.prompt_text = crate::browser_hand_back::HAND_BACK_PROMPT.to_string();
    }
    // An automatic retry costs nothing unless it ends with a reply: stamped
    // only after its failure checks out, and otherwise an ordinary turn.
    if let Some(failure_message_id) = automatic_retry_claim.as_ref() {
        if let Some(record) = crate::system_turns::verify_automatic_retry(
            &transaction,
            &conversation.id,
            context,
            failure_message_id,
            &request.prompt_text,
            &request.metadata,
        )
        .await?
        {
            ensure_object(&mut request.metadata)
                .insert(crate::system_turns::AUTOMATIC_RETRY_KEY.to_string(), record);
        }
    }
    // A card's browser turn costs nothing unless it does something in the
    // browser: stamped only when it asks the card's own task, once per card,
    // and otherwise the sender's own turn.
    if let Some(record) = crate::system_turns::verify_browser_card_turn(
        &transaction,
        &conversation.id,
        context,
        &request.prompt_text,
        &request.metadata,
    )
    .await?
    {
        ensure_object(&mut request.metadata).insert(
            crate::system_turns::BROWSER_CARD_TURN_KEY.to_string(),
            record,
        );
    }

    let group_participation = read_group_participation(
        &transaction,
        context,
        &project,
        &conversation,
        &request,
        strict_browser_runtime_id.is_some(),
        existing_recorded_message.as_ref(),
    )
    .await?;

    // Goal authority depends on authenticated ingress and verified system-turn
    // provenance, not just the person whose access an internal send uses.
    crate::conversation_goals::bind_dispatch(
        &transaction,
        context,
        &conversation,
        &mut request,
        group_participation
            .as_ref()
            .is_some_and(|(participation, _)| participation.is_for_people()),
    )
    .await?;

    // An ambient multi-human turn dispatches to the default agent stamped with
    // the agent_evaluation marker; the agent's participation skill decides
    // whether to answer or decline via the swallowed NO_RESPONSE sentinel.
    let mut skill_mode_ambient_evaluation = false;
    if let Some((base_participation, participation_context)) = group_participation {
        let arithmetic_coverage = crate::group_participation::resolve_arithmetic_coverage(
            &base_participation,
            &participation_context,
        );
        let arithmetic_coverage = match arithmetic_coverage {
            Some(coverage)
                if coverage.action
                    == crate::group_participation::ArithmeticCoverageAction::AwaitActiveOcto =>
            {
                crate::group_participation::revalidate_awaited_default_octo_job(
                    &transaction,
                    &project.id,
                    &conversation.id,
                    coverage,
                )
                .await?
            }
            coverage => coverage,
        };
        let mut canceled_arithmetic_coverage = None;
        let mut covered_refund_org_id = None;
        let mut canceled_job_input_state_updates = Vec::new();
        let mut participation = match arithmetic_coverage {
            Some(coverage)
                if coverage.action
                    == crate::group_participation::ArithmeticCoverageAction::CancelActiveOcto =>
            {
                if let Some(canceled) = crate::group_participation::cancel_covered_default_octo_job(
                    &transaction,
                    &project.id,
                    &conversation.id,
                    coverage,
                )
                .await?
                {
                    covered_refund_org_id = canceled.refunded_org_id;
                    canceled_job_input_state_updates.extend(
                        crate::send_intents::reject_unacknowledged_inputs_for_job(
                            &transaction,
                            &coverage.job_id,
                            "agent job was canceled before input acknowledgement",
                        )
                        .await?,
                    );
                    canceled_arithmetic_coverage = Some(coverage);
                    crate::group_participation::apply_arithmetic_coverage(
                        base_participation,
                        coverage,
                    )
                } else {
                    base_participation
                }
            }
            Some(coverage) => {
                crate::group_participation::apply_arithmetic_coverage(base_participation, coverage)
            }
            None => base_participation,
        };
        // Ambient turns (reason skill_mode_ambient) dispatch as agent
        // evaluations. A managed-AI turn while managed AI is hard-disabled
        // and the sender has no credential cannot run an evaluation job;
        // that fallback records the human's chat message without dispatch
        // so it still lands instead of erroring.
        let ambient_agent_evaluation =
            participation.reason == crate::group_participation::SKILL_MODE_AMBIENT_REASON;
        let dispatch_agent_evaluation = if ambient_agent_evaluation {
            if !dispatch_requires_ai_access(&request.intent) || state.config.managed_ai_enabled {
                true
            } else {
                // With managed AI off, an evaluation needs an AI of the
                // sender's own: their default connection, or agents that
                // all run on their own Claude Code (crate::claude_code_lane).
                credentials::load_default_credential_id(&transaction, context.user_id)
                    .await?
                    .is_some()
                    || match context.user_id {
                        Some(user_id) => selects_only_claude_code_agents(
                            &transaction,
                            user_id,
                            &request.metadata,
                        )
                        .await
                        .map_err(|error| {
                            internal_error(format!(
                                "failed to read the sender's Claude Code agents: {error}"
                            ))
                        })?,
                        None => false,
                    }
            }
        } else {
            false
        };
        if dispatch_agent_evaluation {
            crate::group_participation::inject_skill_mode_agent_evaluation_metadata(
                &mut request.metadata,
            );
            skill_mode_ambient_evaluation = true;
        } else {
            if ambient_agent_evaluation {
                // Record-only fallback: stamp the controller-silent marker
                // so idempotent retries recognize the delivered message.
                participation.decision =
                    crate::group_participation::GroupParticipationDecision::Silent;
            }
            crate::group_participation::inject_group_participation_metadata(
                &mut request.metadata,
                &participation,
            );
        }
        if !dispatch_agent_evaluation
            && participation.decision
                == crate::group_participation::GroupParticipationDecision::Silent
        {
            if request.placement.is_some() {
                return Err(bad_request("Mention an agent to start a placed turn."));
            }
            conversations::strip_silent_group_views(&mut request.metadata);
            let (user_message, silenced_existing_message) = match existing_recorded_message.as_ref()
            {
                Some(existing) => {
                    let updated = conversations::persist_controller_enforced_group_participation(
                        &transaction,
                        existing,
                        &request.metadata,
                    )
                    .await?;
                    (None, Some(updated))
                }
                None => (
                    Some(
                        conversations::record_conversation_message_without_dispatch(
                            &transaction,
                            &project,
                            &conversation,
                            &request,
                            context,
                        )
                        .await?,
                    ),
                    None,
                ),
            };
            transaction.commit().await.map_err(|error| {
                internal_error(format!(
                    "failed to finalize ambient human-only message: {error}"
                ))
            })?;
            crate::send_intents::publish_job_input_state_updates(
                state,
                &canceled_job_input_state_updates,
            );
            if let Some(message) = user_message.as_ref() {
                conversations::publish_conversation_message_event(&state.events, message);
            }
            if let Some(message) = silenced_existing_message.as_ref() {
                // Clients already hold this row from the record path and
                // upsert message_created events by id, so republishing the
                // updated record delivers the controller-silenced marker.
                // Push notifications went out when it was first recorded.
                conversations::publish_conversation_message_event(&state.events, message);
            }
            if let Some(coverage) = canceled_arithmetic_coverage {
                conversations::publish_job_run_cancellation_events(
                    state,
                    &mut *connection,
                    project.id,
                    conversation.id,
                    &[(coverage.job_id, coverage.run_id)],
                    crate::group_participation::HUMAN_ANSWER_CANCELLATION_REASON,
                )
                .await;
                crate::send_queue::spawn_send_queue_drain(state.clone(), conversation.id);
            }
            if let Some(org_id) = covered_refund_org_id {
                crate::credits::spawn_credits_updated(
                    state,
                    org_id,
                    crate::credits::CREDITS_UPDATED_LEDGER,
                );
            }
            return Ok(recorded_dispatch_response(conversation.id));
        }
    }

    // Scheduled automations can explicitly opt in to the same authenticated
    // NO_RESPONSE decline protocol as ambient evaluations. Keep this outside
    // the ambient gate: automations are ordinary billed runs and must not gain
    // ambient roster or deferred-billing semantics.
    let automation_evaluation = should_mark_silent_automation_decline(
        request.allow_silent_automation_decline,
        request.thread_kind.as_deref(),
        conversation.thread_kind.as_deref(),
    );
    if automation_evaluation {
        crate::group_participation::inject_automation_agent_evaluation_metadata(
            &mut request.metadata,
        );
    }

    let default_credential_id = if request.research_agent_id.is_some() {
        // A missing connection must not silently select the user's default.
        None
    } else {
        credentials::load_default_credential_id(&transaction, context.user_id).await?
    };
    if subscription.is_some() && default_credential_id != subscription {
        return Err(crate::forbidden("Private Support subscription unavailable"));
    }
    let agent_handles = extract_agent_selection_handles(&request.metadata);
    if request.intent == "multi_agent_plan"
        || request
            .metadata
            .get("multiAgentPlan")
            .or_else(|| request.metadata.get("multi_agent_plan"))
            .and_then(|plan| plan.get("role"))
            .and_then(JsonValue::as_str)
            .map(str::trim)
            == Some("worker")
    {
        crate::multi_agent_settings::validate_plan_size(team_settings, agent_handles.len())?;
    }
    if strict_shared_browser_runtime_id.is_some() && agent_handles.len() != 1 {
        return Err(bad_request(
            "Shared Browser requests must target exactly one agent",
        ));
    }
    // A person's own message that names its agents, which no team plan,
    // evaluation or agent's job made: when it names several and may change
    // files, with no write scope for any of them, each agent's turn gets the
    // whole space and the turns run one after another, in the order it names
    // them (crate::message_turns, docs/Local-Engine-Turns.md 11.22).
    let may_take_turns = context.user_id.is_some()
        && !context.is_service_role
        && has_explicit_agent_mentions(&request.metadata)
        && !skill_mode_ambient_evaluation
        && !automation_evaluation
        && request.delegating_job.is_none()
        && request.plan_seed.is_none()
        && request.intent != "multi_agent_plan"
        && request.metadata.get("multiAgentPlan").is_none()
        && request.metadata.get("multi_agent_plan").is_none();
    let mut prompt_segments =
        extract_agent_selection_prompt_segments(&request.metadata, &agent_handles);
    let mut follow_on = crate::message_turns::FollowOns::new();
    if has_explicit_agent_mentions(&request.metadata) {
        let parts = agent_parts(&request.prompt_text, &agent_handles, may_take_turns).map_err(
            |handle| {
                bad_request(format!(
                    "@{handle} runs once per message. Send its next step separately."
                ))
            },
        )?;
        prompt_segments.extend(parts.segments);
        follow_on = parts.follow_on;
    }
    // A verified browser hand-back can change the recipient after the busy
    // check. Validate the final recipients and the text each one will receive.
    check_learn_dispatch(&request, &agent_handles, &prompt_segments)?;
    // How each target's turn may use its agent's Claude Code logins
    // (crate::sign_in_room::LoginUse, docs/Local-Engine-Turns.md 11.20): one
    // the lane's gates would refuse this turn on (L1-L3, or a write scope it
    // cannot be held to) is passed over where the turn reaches it only as a
    // backup; and a goal's next step that may not run on Claude Code (11.5:
    // it would quote another's words) never takes one.
    let ai_turn = dispatch_requires_ai_access(&request.intent);
    let mut login_uses: HashMap<String, crate::sign_in_room::LoginUse> = HashMap::new();
    if ai_turn {
        let step_may_use_claude_code = match (request.goal_wakeup, context.user_id) {
            (Some((source_job_id, _)), Some(owner)) => {
                crate::conversation_goals::step_may_run_on_claude_code(
                    &transaction,
                    conversation.id,
                    source_job_id,
                    owner,
                )
                .await?
            }
            (Some(_), None) => false,
            (None, _) => true,
        };
        let uses_browser = strict_browser_runtime_id.is_some()
            || metadata_uses_personal_browser(&request.metadata)
            || metadata_uses_shared_browser(&request.metadata);
        let mut scopes = build_agent_write_scope_plan(
            &request.metadata,
            &request.prompt_text,
            &agent_handles,
            &prompt_segments,
            may_take_turns,
        );
        if skill_mode_ambient_evaluation {
            evaluate_without_writing(&mut scopes);
        }
        for handle in &agent_handles {
            // The words a turn on Claude Code would get, as
            // `apply_agent_prompt_segment` gives them.
            let prompt_text = claude_code_words(
                prompt_segments
                    .get(handle)
                    .map(|segment| segment.trim())
                    .filter(|segment| !segment.is_empty())
                    .unwrap_or(request.prompt_text.as_str()),
                &agent_handles,
            );
            let refused = crate::claude_code_lane::refuses_turn(
                &state.config,
                context,
                &request,
                uses_browser,
                prompt_text,
            ) || scopes
                .get(handle)
                .is_some_and(|scope| !scope.is_unscoped_or_read_only());
            login_uses.insert(
                handle.clone(),
                crate::sign_in_room::LoginUse {
                    refused,
                    forbidden: !step_may_use_claude_code,
                },
            );
        }
    }
    // The agents the message names, whose leading mentions a Claude Code
    // agent's words leave out (`claude_code_words`).
    let message_handles = agent_handles.clone();
    // Try again on a failed turn of a message to several agents runs only the
    // agents whose turns of it did not finish and are not still running, and
    // the ones after them whose parts follow on from theirs, each with its
    // own part of the message: never an agent's finished work that stands
    // again, nor a second turn beside one still at work (11.24, D59).
    let agent_handles = crate::message_turns::agents_a_retry_runs(
        &transaction,
        &conversation.id,
        &request.metadata,
        &agent_handles,
        &follow_on,
    )
    .await?
    .unwrap_or(agent_handles);
    let mut agent_targets = resolve_agent_targets(
        &transaction,
        &project.id,
        context.user_id,
        // A pinned event uses the built-in Octo target, without profile
        // credentials, backup logins or a local-engine preference.
        if subscription.is_some() {
            Vec::new()
        } else {
            agent_handles
        },
        default_credential_id,
        ai_turn,
        request.placement.is_some(),
        &login_uses,
    )
    .await?;
    // The handle can have changed hands while a machine was starting.
    if let Some(agent) = request.automation_agent_id {
        if !matches!(agent_targets.as_slice(), [target] if target.agent_id == Some(agent)) {
            return Err(crate::automations::selection::unavailable());
        }
    }
    if let Some(agent) = request.research_agent_id {
        research::check_target(agent, &agent_targets)?;
    }
    agent_review::check(
        &transaction,
        context.user_id,
        project.id,
        conversation.id,
        &request.metadata,
        &agent_targets,
    )
    .await?;
    // Before anything is stamped with them: each AI without a profile wears
    // its face of this chat, a rerun the face its lane already wears.
    agent_faces::stamp_faces(
        &mut transaction,
        context,
        project.id,
        &conversation,
        &request.metadata,
        &mut agent_targets,
    )
    .await?;
    // A plain one-agent turn that its person's own message started may hold
    // their device grants. It is then delivered once, and only soon.
    let plain_turn = strict_browser_runtime_id.is_none()
        && !metadata_uses_personal_browser(&request.metadata)
        && !metadata_uses_shared_browser(&request.metadata)
        && !metadata_allows_runtime_spread(&request.metadata)
        && !skill_mode_ambient_evaluation
        && request.plan_seed.is_none();
    // Each target that is a Claude Code agent passes L1-L3 here
    // (crate::claude_code_lane, docs/Local-Engine-Turns.md 11.6), before
    // anything is written: a target that cannot take this turn refuses the
    // whole send, which never runs on another engine. An ambient evaluation
    // only asks the agent whether to join in, so it never refuses its person's
    // message to the others in the chat: the agent sits that one out (below,
    // 11.7). A terminal command is no AI turn, and runs as it would for any
    // agent.
    let mut claude_code_refused: Vec<(String, String)> = Vec::new();
    if dispatch_requires_ai_access(&request.intent) {
        let uses_browser = strict_browser_runtime_id.is_some()
            || metadata_uses_personal_browser(&request.metadata)
            || metadata_uses_shared_browser(&request.metadata);
        for target in agent_targets.iter().filter(|target| target.claude_code) {
            // The words its job will get: its own part of a message to several
            // agents, or the whole, after the mentions it opens with, as
            // `apply_agent_prompt_segment` gives them.
            let prompt_text = claude_code_words(
                prompt_segments
                    .get(&target.handle)
                    .map(|segment| segment.trim())
                    .filter(|segment| !segment.is_empty())
                    .unwrap_or(request.prompt_text.as_str()),
                &message_handles,
            );
            let checked = crate::claude_code_lane::check_target(
                &state.config,
                context,
                &request,
                crate::claude_code_lane::Target {
                    agent_id: target.agent_id,
                    uses_browser,
                    prompt_text,
                },
            );
            match checked {
                Err(refusal) if skill_mode_ambient_evaluation => claude_code_refused.push((
                    target.handle.clone(),
                    crate::claude_code_lane::refusal_reason(&refusal),
                )),
                checked => checked?,
            }
        }
    } else {
        for target in agent_targets.iter_mut() {
            target.claude_code = false;
            target.claude_code_login_ids.clear();
            target.claude_code_login = None;
            target.sign_in = None;
        }
    }
    // A send whose every target is a Claude Code agent needs no runtime of
    // the space's: its jobs wait for their person's own computer (11.7). It
    // neither names nor prefers one, and the person's message and prompt
    // carry the lane's stamps, with the first login every target shares
    // (11.19), and none when their first logins differ.
    let all_claude_code =
        !agent_targets.is_empty() && agent_targets.iter().all(|target| target.claude_code);
    if all_claude_code {
        let first_login = agent_targets
            .first()
            .and_then(AgentTarget::first_claude_code_login)
            .filter(|login| {
                agent_targets
                    .iter()
                    .all(|target| target.first_claude_code_login() == Some(*login))
            });
        request.runtime_id = None;
        request.prefer_runtime = false;
        crate::claude_code_lane::stamp(ensure_object(&mut request.metadata), first_login);
        request.claude_code_lane = Some(crate::claude_code_lane::LaneAdmission {
            login_id: first_login,
        });
    }
    request.grant_ids = match agent_targets.as_slice() {
        [target] if plain_turn && !target.claude_code => {
            crate::device_grants::grants_for_dispatch(
                &state.config,
                &transaction,
                context,
                request.trigger.as_ref(),
                project.id,
                conversation.id,
                target.agent_id,
            )
            .await?
        }
        _ => Vec::new(),
    };

    // Select under the dispatch transaction, after resolving the actual
    // account, engine and grants. An agent's configured pin is a constraint.
    // Never call ensure_runtime_record or start a provider for a placed turn.
    let strict_runtime_record = if let Some(placement) = request.placement.as_ref() {
        let [target] = agent_targets.as_slice() else {
            return Err(bad_request("Choose one agent for this runtime request."));
        };
        if !plain_turn
            || request.intent != DEFAULT_PROMPT_INTENT
            || crate::system_turns::carries_prompt_segments(&request.metadata)
            || target.claude_code
            || !request.grant_ids.is_empty()
            || context.is_service_role
        {
            return Err(bad_request(
                "Runtime placement needs one ordinary chat turn without browser, device or local engine access.",
            ));
        }
        if placement.runtime != Some(runtime::agent_capacity::Affinity::Current)
            && crate::multi_agent_plan::text_references_runtime_local_source(&request.prompt_text)
        {
            return Err(bad_request(
                "This task references a local path. Use the current runtime or share the files first.",
            ));
        }
        let user_id = context
            .user_id
            .ok_or_else(|| unauthorized("Sign in to request a runtime."))?;
        Some(
            runtime::agent_capacity::select_runtime(
                state,
                &transaction,
                project.id,
                user_id,
                request.delegating_job,
                target.runtime_id,
                target.credential_id.is_none(),
                placement,
            )
            .await?,
        )
    } else {
        strict_browser_runtime_record
    };
    let strict_runtime_id = strict_runtime_record.as_ref().map(|record| record.id);
    let mut runtime_id = strict_runtime_id.or(request.runtime_id);
    let mut runtime_source = request.runtime_source.clone();
    let mut runtime_updated_at = request.runtime_updated_at;
    let mut runtime_display_name = request.runtime_display_name.clone();

    // Keep an eligible computer free without reserving it or changing a
    // preference. This is an ordinary target, recoverable if the peer stops.
    let mut research_runtime = match request.research_partner.take() {
        Some(pair)
            if plain_turn
                && runtime_id.is_none()
                && project_runtime_preference
                    .as_ref()
                    .is_none_or(|p| !p.chosen_by_a_person()) =>
        {
            research::lead_runtime(
                state,
                &transaction,
                context,
                &conversation,
                &request,
                &agent_targets,
                pair,
                project_runtime_preference
                    .as_ref()
                    .and_then(|p| p.runtime_id),
            )
            .await?
        }
        _ => None,
    };
    if let Some(record) = &research_runtime {
        runtime_id = Some(record.id);
    }

    let allow_runtime_spread = metadata_allows_runtime_spread(&request.metadata);
    if runtime_id.is_none() && !allow_runtime_spread && !all_claude_code {
        if let Some(entry) = project_runtime_preference.as_ref() {
            if let Some(preference_id) = entry.runtime_id {
                runtime_id = Some(preference_id);
                runtime_source = entry.source.clone().or_else(|| Some("project".to_string()));
                runtime_updated_at = Some(entry.updated_at);
                if runtime_display_name.is_none() {
                    runtime_display_name = entry.display_name.clone();
                }
            }
        }
    }

    let mut selected_runtime_provider = ensure_runtime_target_owner(
        &state,
        &transaction,
        &project.id,
        runtime_id,
        context.user_id,
        context.is_service_role,
        metadata_uses_personal_browser(&request.metadata),
    )
    .await?;

    let prompt_id = Uuid::new_v4();
    let mut agent_runs: Vec<(Uuid, AgentTarget)> = agent_targets
        .into_iter()
        .map(|target| (Uuid::new_v4(), target))
        .collect();

    // Instafy AI never runs on a private runtime. One nobody chose is left, and
    // the dispatch goes as if no computer were connected: to the hosted runtime
    // selected for the space, or else with its jobs queued unpinned for the
    // space's hosted machine, started first when it is off.
    //
    // An ambient evaluation keeps its runtime and skips the participant
    // (below): no machine is started to ask an agent whether it has anything
    // to say.
    let mut left_by_its_automation: Option<Uuid> = None;
    if let (Some(given_runtime_id), Some(provider), false) = (
        runtime_id,
        selected_runtime_provider.as_deref(),
        skill_mode_ambient_evaluation,
    ) {
        // Whether an automation's settings ask for the runtime it named is for
        // the automation to say (crate::automations).
        let named_by_its_automation = named_runtime_id.is_some()
            && request.runtime_source.as_deref() == Some(AUTOMATION_RUNTIME_SOURCE);
        let leaves = instafy_ai_could_run_elsewhere(state, context, &request, &agent_runs, provider)
            && (named_by_its_automation
                || nobody_chose_this_runtime(
                    &transaction,
                    &request,
                    &conversation.id,
                    project_runtime_preference.as_ref(),
                    named_runtime_id,
                    given_runtime_id,
                )
                .await?)
            // Not when an agent's own private runtime is refused all the same.
            && platform_runs_on_private_self_hosted_runtimes(
                state,
                &transaction,
                &project.id,
                &request.metadata,
                &agent_runs,
                None,
                None,
            )
            .await?
            .is_empty()
            && (named_by_its_automation
                || a_hosted_runtime_could_take(state, &transaction, &project, &request).await?);
        if leaves && named_by_its_automation {
            // Refused below, once Instafy AI would take the run: no machine is
            // started for one over the person's daily limit. The automation
            // then names the hosted runtime too, so that one that cannot start
            // is told on the automation and nothing is queued behind it.
            left_by_its_automation = Some(given_runtime_id);
        } else if leaves {
            info!(
                project_id = %project.id,
                runtime_id = %given_runtime_id,
                "dispatch prompt leaves a private runtime nobody chose, for Instafy AI"
            );
            let selected = hosted_runtime_selected_for_the_space(state, &transaction, &project.id)
                .await?
                .map(|(selected, _)| selected);
            runtime_id = selected.as_ref().and_then(|entry| entry.runtime_id);
            runtime_source = selected.as_ref().and_then(|entry| entry.source.clone());
            runtime_updated_at = selected.as_ref().map(|entry| entry.updated_at);
            runtime_display_name = selected
                .as_ref()
                .and_then(|entry| entry.display_name.clone());
            selected_runtime_provider = ensure_runtime_target_owner(
                &state,
                &transaction,
                &project.id,
                runtime_id,
                context.user_id,
                context.is_service_role,
                false,
            )
            .await?;
            project_runtime_preference = selected;
            runtime_preference_target_user = None;
            // The person's message does not name the one it left, from which
            // the app reads the machine its chat is on, and neither do its jobs.
            request.runtime_id = None;
            request.runtime_source = None;
            request.runtime_updated_at = None;
            request.runtime_display_name = None;
            request.prefer_runtime = false;
            ensure_object(&mut request.metadata).remove("runtimePreference");
            // Its agents on the person's own AI stay on the computer while it
            // is up, as those that are set to run there do.
            let left = workspace::fetch_runtime_candidate_with_client(
                &transaction,
                &project.id,
                &given_runtime_id,
            )
            .await?;
            if left.is_some_and(|left| {
                runtime_is_dispatch_ready(&left.status, left.last_seen_at, &left.capabilities)
            }) {
                for (_, target) in &mut agent_runs {
                    if target.credential_id.is_some() && !target.claude_code {
                        target.runtime_id.get_or_insert(given_runtime_id);
                    }
                }
            }
        }
    }

    // Only the two authorized, independent checkouts may work without taking
    // turns. A normal multi-recipient send retains its original ordering.
    let mut split = match candidate {
        Some(candidate)
            if plain_turn
                && may_take_turns
                && !automation_evaluation
                && conversation.created_by == context.user_id
                && conversation.thread_kind.is_none()
                && subscription.is_none()
                && existing_recorded_message.is_none()
                && busy_agent_turns.is_empty()
                && follow_on.is_empty()
                && automatic_retry_claim.is_none()
                && hand_back_claim.is_none()
                && site_intent_claim.is_none() =>
        {
            Box::pin(
                candidate.admit(
                    state,
                    context,
                    &transaction,
                    &mut request,
                    &conversation,
                    &mut agent_runs,
                    &mut prompt_segments,
                    runtime_id,
                    strict_runtime_id.is_none()
                        && research_runtime.is_none()
                        && project_runtime_preference
                            .as_ref()
                            .is_none_or(|p| !p.chosen_by_a_person()),
                    None,
                ),
            )
            .await?
        }
        _ => None,
    };
    // Apply the automatic placement only after the pair has been admitted.
    // A solo fallback keeps the same machine and preferences as any other send.
    if let Some(record) = split.as_mut().and_then(|s| s.auto_lead.take()) {
        runtime_id = Some(record.id);
        runtime_display_name = record.display_name.clone();
        request.runtime_id = runtime_id;
        request.runtime_display_name = runtime_display_name.clone();
        ensure_object(&mut request.metadata).remove("runtimePreference");
        research_runtime = Some(record);
    }
    // Check the actual targets after defaults, backups, retries and delegation.
    // This also covers service-role sends that never reserve a paid prompt.
    // Hold that decision through the reserve and job inserts. Ambient turns
    // must still deliver the person's message and any personal-AI jobs.
    let platform_lane_ai_dispatch = ai_turn
        && agent_runs
            .iter()
            .any(|(_, target)| target.needs_platform_ai());
    let uses_managed_ai = platform_lane_ai_dispatch && !context.is_service_role;
    let managed_disabled = platform_lane_ai_dispatch
        && !crate::project_ai_policy::allows_managed_ai(&transaction, &project.id).await?;
    if managed_disabled && !(uses_managed_ai && skill_mode_ambient_evaluation) {
        return Err(crate::project_ai_policy::disabled());
    }
    let needs_space_runtime = !all_claude_code
        && (!managed_disabled
            || agent_runs
                .iter()
                .any(|(_, target)| target.credential_id.is_some()));
    let agent_handles_for_scope: Vec<String> = agent_runs
        .iter()
        .map(|(_, target)| target.handle.clone())
        .collect();
    let mut write_scope_plan = if let Some(split) = &split {
        agent_handles_for_scope
            .into_iter()
            .map(|handle| (handle, split.work_scope()))
            .collect()
    } else {
        build_agent_write_scope_plan(
            &request.metadata,
            &request.prompt_text,
            &agent_handles_for_scope,
            &prompt_segments,
            may_take_turns,
        )
    };
    if skill_mode_ambient_evaluation {
        evaluate_without_writing(&mut write_scope_plan);
    }
    // Sharing a writable space serializes turns regardless of success.
    // "Then" also orders read-only work and needs the earlier results.
    let takes_turns = write_scope_plan
        .values()
        .any(AgentWriteScopeAssignment::takes_turns);
    let prerequisites = |id: &Uuid, target: &AgentTarget| {
        split
            .as_ref()
            .and_then(|s| s.required(id))
            .or_else(|| follow_on.get(&target.handle).filter(|_| may_take_turns))
    };
    // A Claude Code agent's turn can be held to the whole space or to none of
    // it: it runs read-only under a read-only scope (11.12), and takes its
    // turn with the whole space when a message's agents take turns (11.22).
    // One that would own part of the space, or must coordinate its writes with
    // other agents writing at once, is refused before anything is written
    // (crate::claude_code_lane), or sits an ambient evaluation out.
    for (_, target) in agent_runs.iter().filter(|(_, target)| target.claude_code) {
        if write_scope_plan
            .get(&target.handle)
            .is_some_and(|scope| !scope.is_unscoped_or_read_only())
        {
            let refusal = crate::claude_code_lane::cannot_share_a_write_scope();
            if !skill_mode_ambient_evaluation {
                return Err(refusal);
            }
            claude_code_refused.push((
                target.handle.clone(),
                crate::claude_code_lane::refusal_reason(&refusal),
            ));
        }
    }
    let primary_run_id = agent_runs
        .first()
        .map(|(run_id, _)| *run_id)
        .unwrap_or_else(Uuid::new_v4);
    // A plan helper's own notices speak as the AI that made the plan, not as its first lane.
    let primary_agent_metadata = match agent_faces::plan_lead_agent(
        &mut transaction,
        context,
        project.id,
        &request.metadata,
    )
    .await?
    {
        Some(lead) => Some(lead),
        None => agent_runs
            .first()
            .map(|(_, target)| notice_agent_identity(target)),
    };

    insert_prompt_record(&transaction, &project, context, &request, &prompt_id).await?;

    // The runs of the agents named before each, and whether each is a Claude
    // Code turn, while the agents take turns: a Claude Code agent's waits only
    // for the agents on other AIs (crate::message_turns::waited_for, 11.23).
    let mut earlier_turn_runs: Vec<((Uuid, &str), bool)> = Vec::new();
    for (run_id, target) in agent_runs.iter() {
        let mut run_request = request.clone();
        apply_agent_prompt_segment(&mut run_request, &prompt_segments, target, &message_handles);
        inject_agent_target_metadata(&mut run_request.metadata, target);
        // A busy agent's turn waits for the turns its agent already has
        // (D61), and then, while the agents take turns, for the message's
        // earlier ones: its run names them all, in that order.
        let mut waited_for: Vec<(Uuid, &str)> = busy_agent_turns
            .get(&target.handle)
            .into_iter()
            .flatten()
            .filter_map(|turn| turn.run_id)
            .map(|busy_run_id| (busy_run_id, target.handle.as_str()))
            .collect();
        let required = prerequisites(run_id, target);
        waited_for.extend(crate::message_turns::waited_for(
            &earlier_turn_runs,
            takes_turns,
            target.claude_code,
            required,
        ));
        earlier_turn_runs.push(((*run_id, target.handle.as_str()), target.claude_code));
        if !waited_for.is_empty() {
            // A comparison waits for both readers but can still answer from
            // the lead's evidence if the optional helper fails. A combined
            // edit verification still needs both successful writers.
            let lead_only = split
                .as_ref()
                .filter(|s| s.checks_evidence() && s.required(run_id).is_some())
                .map(|_| HashSet::from([target.handle.clone()]));
            crate::message_turns::stamp_run(
                ensure_object(&mut run_request.metadata),
                &waited_for,
                lead_only.as_ref().or(required),
            );
        }
        if target.claude_code {
            crate::claude_code_lane::stamp(
                ensure_object(&mut run_request.metadata),
                target.first_claude_code_login(),
            );
        }
        // The sign-in of its person's the turn runs on, and whether it is one
        // of its agent's backups (crate::sign_in_room, 11.20): ids only, on
        // the run alone. A turn that runs no AI names none.
        if let Some(chosen) = target.sign_in {
            crate::sign_in_room::stamp(
                ensure_object(&mut run_request.metadata),
                chosen.sign_in,
                chosen.backup,
            );
        }
        let scope = split
            .as_ref()
            .and_then(|s| s.configure(run_id, &mut run_request))
            .or_else(|| write_scope_plan.get(&target.handle));
        apply_target_write_scope(&mut run_request, target, scope);
        if let Some(split) = &split {
            split.record_origin(run_id, &mut run_request.metadata);
        }
        insert_run_record(&transaction, &project, &run_request, run_id, &prompt_id).await?;
    }

    let user_message = if should_suppress_dispatch_user_message(&request.metadata) {
        None
    } else if let Some(existing) = existing_recorded_message.as_ref() {
        Some(
            conversations::attach_dispatch_to_recorded_message(
                &transaction,
                existing,
                &request,
                &prompt_id,
                &primary_run_id,
            )
            .await?,
        )
    } else {
        Some(
            conversations::record_conversation_message(
                &transaction,
                &project,
                &conversation,
                &request,
                &prompt_id,
                &primary_run_id,
                context,
            )
            .await?,
        )
    };

    // A natural reply can resolve pending worker questions only for one ordinary
    // human turn. Never race several independently routed agents or reinterpret
    // an explicitly addressed, browser, automation or controller-owned turn, or
    // one a Claude Code agent takes, whose words go to its person's own Claude
    // Code alone.
    if should_route_worker_input(
        &request,
        context,
        conversation.thread_kind.as_deref(),
        agent_runs.len(),
        strict_browser_runtime_id.is_some()
            || agent_runs.iter().any(|(_, target)| target.claude_code),
    ) {
        if let Some(message) = user_message.as_ref() {
            if let Some(snapshot) = crate::user_input_requests::routing::snapshot(
                &transaction,
                context,
                project.id,
                conversation.id,
                message.id,
            )
            .await?
            {
                ensure_object(&mut request.metadata)
                    .insert("workerInputRouting".to_string(), snapshot);
            }
        }
    }

    let mut runtime_metadata_map = JsonMap::new();
    runtime_metadata_map.insert(
        "source".to_string(),
        JsonValue::String("dispatch_prompt".to_string()),
    );
    runtime_metadata_map.insert(
        "intent".to_string(),
        JsonValue::String(request.intent.clone()),
    );
    runtime_metadata_map.insert(
        "execution_mode".to_string(),
        JsonValue::String(request.execution_mode.clone()),
    );
    runtime_metadata_map.insert("priority".to_string(), JsonValue::from(request.priority));
    runtime_metadata_map.insert(
        "run_id".to_string(),
        JsonValue::String(primary_run_id.to_string()),
    );
    if let Some(session_raw) = request.session_raw.as_ref() {
        runtime_metadata_map.insert(
            "session_id".to_string(),
            JsonValue::String(session_raw.clone()),
        );
    }
    if let Some(preview) = request.requested_preview {
        runtime_metadata_map.insert("requested_preview".to_string(), JsonValue::Bool(preview));
    }
    if let Some(repo) = request.repo.as_ref() {
        if let Some(owner) = repo.owner.as_ref() {
            runtime_metadata_map.insert("repo_owner".to_string(), JsonValue::String(owner.clone()));
        }
        if let Some(name) = repo.name.as_ref() {
            runtime_metadata_map.insert("repo_name".to_string(), JsonValue::String(name.clone()));
        }
    }
    if let Some(conversation_id) = request.conversation_id {
        runtime_metadata_map.insert(
            "conversation_id".to_string(),
            JsonValue::String(conversation_id.to_string()),
        );
    }
    let runtime_metadata = JsonValue::Object(runtime_metadata_map);

    let runtime_idle_ttl = coerce_idle_ttl(request.idle_ttl_seconds);
    let default_provider_id = state.provider_registry.default_provider_id();
    let runtime_type = request
        .runtime_type
        .as_deref()
        .or(selected_runtime_provider.as_deref())
        .unwrap_or(default_provider_id.as_str());

    let runtime_record = if !needs_space_runtime {
        // Local-engine turns wait for their person's own computer, and
        // skipped ambient participants need no machine.
        None
    } else if let Some(record) = strict_runtime_record.or(research_runtime) {
        // These targets were already validated under this
        // transaction. Re-ensuring them with the
        // project's default provider can both mutate the record and
        // misclassify a valid self-hosted Personal runtime as an unavailable
        // Instafy Cloud runtime.
        Some(record)
    } else {
        // The dispatch goes on without the record when ensuring it fails, so the attempt runs in
        // a savepoint: a failed statement (a deadlock with a concurrent dispatch, in run
        // r11-pacing) must not leave the dispatch's transaction aborted, which failed every
        // statement after it and lost the dispatch.
        let savepoint = transaction
            .savepoint("dispatch_ensure_runtime")
            .await
            .map_err(|error| internal_error(format!("failed to open a savepoint: {error}")))?;
        match runtime::ensure_runtime_record(
            &savepoint,
            &project.id,
            runtime_id,
            runtime_type,
            runtime_idle_ttl,
            runtime_display_name.as_deref(),
            Some(runtime_metadata),
            request.idle_ttl_seconds.is_some(),
        )
        .await
        {
            Ok(record) => {
                savepoint.commit().await.map_err(|error| {
                    internal_error(format!("failed to keep the runtime record: {error}"))
                })?;
                Some(record)
            }
            Err((status, Json(api_error))) => {
                savepoint.rollback().await.map_err(|error| {
                    internal_error(format!("failed to roll back the runtime record: {error}"))
                })?;
                warn!(
                    project_id = %project.id,
                    runtime_type,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "dispatch prompt failed to ensure runtime"
                );
                None
            }
        }
    };
    if let Some(record) = runtime_record.as_ref() {
        runtime::ensure_self_hosted_runtime_access(
            &state,
            &record.provider,
            &record.capabilities,
            context.user_id,
            context.is_service_role,
        )?;
    }
    let starts_on_request = runtime_record.as_ref().is_some_and(|record| {
        runtime::runtime_starts_on_request(
            state,
            &record.provider,
            &record.capabilities,
            project.org_id,
        )
    });
    // Held until this dispatch is over, so before its jobs can be seen and
    // until the notice of a start that failed is stored: the runtime picked
    // for the space has its jobs to itself while it is being started, below,
    // however far that is (`runtime::picked_runtime_holds_unpinned_jobs`).
    let _being_started = runtime_record
        .as_ref()
        .filter(|_| starts_on_request)
        .map(|record| state.runtime_preferences.hold_while_starting(record.id));

    let runtime_display_name_resolved = runtime_display_name.clone().or_else(|| {
        runtime_record
            .as_ref()
            .and_then(|record| record.display_name.clone())
    });

    if let Some(runtime_value) = runtime_id.filter(|_| request.placement.is_none()) {
        let updated_at_value = runtime_updated_at.unwrap_or_else(Utc::now);
        runtime_updated_at = Some(updated_at_value);
        merge_runtime_preference(
            &mut request.metadata,
            Some(runtime_value),
            runtime_source.as_deref(),
            Some(updated_at_value),
            runtime_display_name_resolved.as_deref(),
        );
        if request.prefer_runtime {
            merge_runtime_preference_option(
                &mut request.conversation_metadata,
                Some(runtime_value),
                runtime_source.as_deref(),
                Some(updated_at_value),
                runtime_display_name_resolved.as_deref(),
            );
            conversations::upsert_conversation_runtime_preference(
                &transaction,
                &conversation.id,
                &runtime_value,
                runtime_source.as_deref(),
                updated_at_value,
                runtime_display_name_resolved.as_deref(),
            )
            .await?;
        }
    }

    runtime_display_name = runtime_display_name_resolved;
    request.runtime_id = runtime_id;
    request.runtime_source = runtime_source;
    request.runtime_updated_at = runtime_updated_at;
    request.runtime_display_name = runtime_display_name.clone();

    // The runtime alert below unpins this dispatch's queued jobs from its
    // runtime when that runtime is not dispatch-ready, and another runtime
    // then takes them. Set to that runtime when the alert will.
    let unpinned_runtime_id = match runtime_id {
        Some(runtime_id) if platform_lane_ai_dispatch && !managed_disabled => {
            dispatch_unpins_jobs_from_its_runtime(
                &transaction,
                &project.id,
                runtime_record.as_ref(),
                strict_runtime_id,
            )
            .await?
            .then_some(runtime_id)
        }
        _ => None,
    };

    // A desktop or self-hosted machine never leases a platform job, and no
    // other runtime leases a job pinned to one (or a spread plan worker whose
    // plan has only private runtimes), so such a job would stay queued
    // forever. Refuse it here, before the proxy check, the daily count
    // and the reserve, so the refusal spends no credit and no daily prompt.
    // A ready private runtime, an agent's own pin to a runtime other than
    // this dispatch's, and a spread plan are refused. A job pinned to this
    // dispatch's runtime while that runtime is not dispatch-ready (a stopped
    // desktop, say) is not: the alert below unpins it and a hosted runtime
    // answers, as before this refusal existed. Such a platform job is queued
    // unpinned in this transaction ([`queued_job_runtime_id`]), so no restart,
    // failed read or heartbeat between the commit and the alert can leave it
    // pinned to a runtime that never leases it.
    // Service-role dispatches (plan workers, lead continuations, queued sends
    // with no user) have no managed gate and are refused whatever
    // MANAGED_AI_ENABLED says, because the lease rule does not depend on it;
    // their callers record the failure. A user's dispatch with managed AI off
    // gets the gate's own "unavailable" refusal below instead, since the
    // credential-less lane is then not Instafy AI. Ambient participants are
    // skipped rather than refused (below), by the same rule. A run whose
    // automation may name a hosted runtime instead is refused after the reserve.
    if platform_lane_ai_dispatch
        && !skill_mode_ambient_evaluation
        && left_by_its_automation.is_none()
        && (context.is_service_role || state.config.managed_ai_enabled)
    {
        let private_runs = platform_runs_on_private_self_hosted_runtimes(
            state,
            &transaction,
            &project.id,
            &request.metadata,
            &agent_runs,
            runtime_id,
            unpinned_runtime_id,
        )
        .await?;
        if !private_runs.is_empty() {
            return Err(managed_ai_hosted_runtime_refusal(&private_runs));
        }
    }

    // Set when this dispatch wrote the managed-AI reserve burn, so the org's
    // viewers get credits.updated once the dispatch transaction commits.
    let mut managed_ai_credit_org_id: Option<Uuid> = None;
    // Managed ambient participants that get no job; their runs are closed.
    let mut managed_ai_skipped_runs: Vec<(Uuid, ManagedAiSkipReason)> = Vec::new();
    if uses_managed_ai && skill_mode_ambient_evaluation {
        // Deferred billing: ambient evaluations are free unless the agent
        // actually speaks. The flat prompt burn (and the managedAiUsed
        // marking that feeds the daily prompt count) happens in agent_message
        // when the run's first visible assistant message persists; a declined
        // turn (NO_RESPONSE sentinel) burns nothing. The availability gate is
        // deferred with it: erroring here would reject the human's own chat
        // message, which these ambient turns must never do.
        //
        // For the same reason a managed participant whose job would run on a
        // private self-hosted runtime is skipped rather than refused. The
        // human's message and every BYO participant still go ahead.
        if !managed_disabled {
            for (run_id, _) in platform_runs_on_private_self_hosted_runtimes(
                state,
                &transaction,
                &project.id,
                &request.metadata,
                &agent_runs,
                runtime_id,
                unpinned_runtime_id,
            )
            .await?
            {
                managed_ai_skipped_runs.push((run_id, ManagedAiSkipReason::SelfHostedRuntime));
            }
        } else {
            managed_ai_skipped_runs.extend(
                agent_runs
                    .iter()
                    .filter(|(_, target)| target.needs_platform_ai())
                    .map(|(run_id, _)| (*run_id, ManagedAiSkipReason::SpacePolicy)),
            );
        }
        for &(run_id, reason) in &managed_ai_skipped_runs {
            skip_managed_ai_ambient_participant(&transaction, &project.id, &run_id, reason).await?;
        }
        let map = ensure_object(&mut request.metadata);
        map.insert(
            "aiAccessMode".to_string(),
            JsonValue::String("managed".to_string()),
        );
        map.insert("managedAiUsed".to_string(), JsonValue::Bool(false));
        map.insert(
            "managedAiBillingDeferred".to_string(),
            JsonValue::Bool(true),
        );
        map.insert(
            "managedAiLabel".to_string(),
            JsonValue::String(state.config.managed_ai_label.clone()),
        );
        map.insert(
            "managedAiProvider".to_string(),
            JsonValue::String(DEFAULT_MANAGED_AI_PROVIDER_ID.to_string()),
        );
        map.insert(
            "managedAiModelLabel".to_string(),
            JsonValue::String(state.config.managed_ai_model_label.clone()),
        );
        map.insert(
            "managedAiCreditBurnAmount".to_string(),
            JsonValue::from(state.config.managed_ai_credit_burn_amount),
        );
    } else if uses_managed_ai {
        let proxy_started = Instant::now();
        let proxy_requirements = if let Some(proxy_base_url) = state.config.proxy_base_url.as_ref()
        {
            let requirements = credentials::fetch_proxy_credential_requirements(
                &state.http_client,
                proxy_base_url,
                Duration::from_secs(2),
            )
            .await;
            timings.proxy = Some(proxy_started.elapsed());
            requirements
        } else {
            credentials::ProxyCredentialRequirements {
                requires_user_credentials: true,
                proxy_backend: "disabled".to_string(),
                platform_lane: None,
                error: None,
            }
        };
        if state.config.proxy_base_url.is_some() {
            if let Some(error_message) = proxy_requirements
                .error
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Err(report_error) = record_system_bug_report(
                    state,
                    SystemBugReportInput {
                        message: "Managed AI proxy credential check failed".to_string(),
                        details: Some(error_message.to_string()),
                        project_id: Some(project.id),
                        runtime_id,
                        run_id: None,
                        conversation_id: Some(conversation.id),
                        priority: "high".to_string(),
                        labels: vec![
                            "managed-ai".to_string(),
                            "proxy".to_string(),
                            "monitoring".to_string(),
                        ],
                        metadata: json!({
                            "source": "dispatch.managed_ai",
                            "promptId": prompt_id,
                            "proxyBackend": proxy_requirements.proxy_backend,
                        }),
                        logs: json!([
                            {
                                "kind": "managed_ai.proxy.credential_check_failed",
                                "error": error_message,
                            }
                        ]),
                        fingerprint: Some("managed_ai.proxy.credential_check".to_string()),
                        dedupe_window_seconds: Some(15 * 60),
                    },
                )
                .await
                {
                    warn!(
                        %report_error,
                        "failed to record managed AI proxy credential check issue"
                    );
                }
            }
        }
        let daily_prompts_used = credentials::count_recent_managed_ai_prompts(
            &transaction,
            context.user_id,
            Utc::now() - ChronoDuration::hours(24),
        )
        .await?;
        // Every target of this branch runs without a credential, so the
        // person has no default connection here.
        let managed_ai = credentials::build_managed_ai_access_response(
            &state.config,
            &proxy_requirements,
            daily_prompts_used,
        );

        if !managed_ai.available {
            return Err(bad_request(managed_ai_gate_message(&managed_ai)));
        }

        let org_id = project
            .org_id
            .ok_or_else(|| internal_error("managed AI requires project organization"))?;
        let mut credit_burn_metadata = json!({
            "source": "managed_ai",
            "promptId": prompt_id,
            "proxyBackend": proxy_requirements.proxy_backend,
            "dailyPromptsUsedBeforeBurn": daily_prompts_used,
            "managedAiLabel": managed_ai.label,
            "managedAiProvider": DEFAULT_MANAGED_AI_PROVIDER_ID,
            "managedAiModelLabel": state.config.managed_ai_model_label,
        });
        credits::process_credit_burn(
            &transaction,
            &project.id,
            &org_id,
            runtime_id,
            state.config.managed_ai_credit_burn_amount,
            "managed_ai_prompt",
            Some(&format!("managed-ai-prompt:{prompt_id}")),
            &mut credit_burn_metadata,
        )
        .await?;
        if let Some(runtime_id) = left_by_its_automation {
            // Instafy AI would take the run. This try keeps nothing: the reserve
            // goes with its transaction.
            return Err(hosted_runtime_would_take_refusal(runtime_id));
        }
        if credits::credit_ledger_row_written(&credit_burn_metadata) {
            managed_ai_credit_org_id = Some(org_id);
        }
        let reserve_idempotency_key = format!("managed-ai-prompt:{prompt_id}");
        let managed_ai_credit_trace = match build_managed_ai_reserve_trace(
            &transaction,
            &org_id,
            &project.id,
            &prompt_id,
            state.config.managed_ai_credit_burn_amount,
        )
        .await
        {
            Ok(trace) => trace,
            Err((status, Json(api_error))) => {
                warn!(
                    project_id = %project.id,
                    prompt_id = %prompt_id,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "failed to resolve managed AI reserve ledger trace"
                );
                json!({
                    "promptId": prompt_id,
                    "reserve": {
                        "ledgerId": JsonValue::Null,
                        "idempotencyKey": reserve_idempotency_key,
                        "reason": "managed_ai_prompt",
                        "delta": -(state.config.managed_ai_credit_burn_amount.abs()),
                    }
                })
            }
        };

        let map = ensure_object(&mut request.metadata);
        map.insert("managedAiUsed".to_string(), JsonValue::Bool(true));
        map.insert(
            "aiAccessMode".to_string(),
            JsonValue::String("managed".to_string()),
        );
        map.insert(
            "managedAiLabel".to_string(),
            JsonValue::String(managed_ai.label.clone()),
        );
        map.insert(
            "managedAiProvider".to_string(),
            JsonValue::String(DEFAULT_MANAGED_AI_PROVIDER_ID.to_string()),
        );
        map.insert(
            "managedAiModelLabel".to_string(),
            JsonValue::String(state.config.managed_ai_model_label.clone()),
        );
        map.insert(
            "managedAiCreditBurnAmount".to_string(),
            JsonValue::from(state.config.managed_ai_credit_burn_amount),
        );
        map.insert(
            "managedAiDailyPromptLimit".to_string(),
            JsonValue::from(state.config.managed_ai_daily_prompt_limit),
        );
        map.insert(
            "managedAiDailyPromptsUsedBeforeBurn".to_string(),
            JsonValue::from(daily_prompts_used),
        );
        map.insert(
            "managedAiCredit".to_string(),
            managed_ai_credit_trace.clone(),
        );
        // The reserve is the managed targets' alone: a target with its own
        // credential is billed by that credential's account.
        let (managed_run_ids, _) = split_run_ids_by_credential(&agent_runs);
        if let Err((status, Json(api_error))) = persist_run_managed_ai_credit_metadata(
            &transaction,
            &managed_run_ids,
            &managed_ai_credit_trace,
        )
        .await
        {
            warn!(
                project_id = %project.id,
                prompt_id = %prompt_id,
                status = status.as_u16(),
                error = %api_error.message,
                "failed to persist managed AI credit trace onto queued runs"
            );
        }
    } else if all_claude_code {
        crate::claude_code_lane::stamp(
            ensure_object(&mut request.metadata),
            request.claude_code_lane.and_then(|lane| lane.login_id),
        );
    } else {
        let map = ensure_object(&mut request.metadata);
        map.insert(
            "aiAccessMode".to_string(),
            JsonValue::String("byoc".to_string()),
        );
        map.insert("managedAiUsed".to_string(), JsonValue::Bool(false));
    }

    // Runs are inserted before runtime allocation and AI access selection so a
    // failed allocation still has a durable run to report. Persist the
    // authoritative access decision after selection as a separate step; do not
    // trust similarly named client metadata for billing or audit assertions.
    // The prompt holds the dispatch's one reserve and daily prompt slot, so
    // it is managed when any target is. A run whose target has its own
    // credential is billed by that credential's account, so it is `byoc`
    // whatever its siblings answer on.
    let (access_mode_run_ids, own_credential_run_ids) = if uses_managed_ai {
        split_run_ids_by_credential(&agent_runs)
    } else {
        (
            agent_runs
                .iter()
                .filter(|(_, target)| !target.claude_code)
                .map(|(run_id, _)| *run_id)
                .collect(),
            Vec::new(),
        )
    };
    // A Claude Code agent's run answers on its person's own Claude Code,
    // whatever its siblings answer on.
    let claude_code_run_ids: Vec<Uuid> = agent_runs
        .iter()
        .filter(|(_, target)| target.claude_code)
        .map(|(run_id, _)| *run_id)
        .collect();
    // Deferred skill-mode evaluations audit as managed access without a usage
    // mark: managedAiUsed flips to true (and the burn lands) only when the
    // run's first visible assistant message persists.
    let managed_ai_used_at_dispatch = uses_managed_ai && !skill_mode_ambient_evaluation;
    let access_mode = if all_claude_code {
        crate::claude_code_lane::AI_ACCESS_MODE
    } else {
        ai_access_mode(uses_managed_ai)
    };
    persist_prompt_ai_access_mode(
        &transaction,
        &prompt_id,
        access_mode,
        managed_ai_used_at_dispatch,
    )
    .await?;
    persist_run_ai_access_mode(
        &transaction,
        &access_mode_run_ids,
        access_mode,
        managed_ai_used_at_dispatch,
    )
    .await?;
    persist_run_ai_access_mode(
        &transaction,
        &own_credential_run_ids,
        ai_access_mode(false),
        false,
    )
    .await?;
    persist_run_ai_access_mode(
        &transaction,
        &claude_code_run_ids,
        crate::claude_code_lane::AI_ACCESS_MODE,
        false,
    )
    .await?;

    // An ambient evaluation asks an agent whether to join in now. A Claude
    // Code agent that can't take it, or none of whose person's computers could
    // take it now, on the login its job would take, sits the message out: its
    // run is closed, and it gets no job that would wait
    // (crate::claude_code_lane, docs/Local-Engine-Turns.md 11.7, 11.19). Nor
    // would a lease take it on a login with no room, chosen only because none
    // of the agent's AIs has room (crate::sign_in_room, 11.20).
    let mut claude_code_skipped_runs: Vec<(Uuid, String)> = Vec::new();
    if skill_mode_ambient_evaluation {
        if let Some(person) = context.user_id {
            let mut ready_on: Vec<(Option<Uuid>, bool)> = Vec::new();
            for (run_id, target) in agent_runs.iter().filter(|(_, target)| target.claude_code) {
                let refused = claude_code_refused
                    .iter()
                    .find(|(handle, _)| *handle == target.handle)
                    .map(|(_, reason)| reason.clone());
                let login = target.first_claude_code_login();
                let known = ready_on
                    .iter()
                    .find(|(on, _)| *on == login)
                    .map(|(_, ready)| *ready);
                let room = target.sign_in.is_none_or(|chosen| chosen.room);
                let ready = match known {
                    _ if refused.is_some() || !room => false,
                    Some(ready) => ready,
                    None => {
                        let ready = crate::claude_code_lane::a_computer_is_ready(
                            state,
                            &transaction,
                            &project.id,
                            person,
                            login,
                        )
                        .await?;
                        ready_on.push((login, ready));
                        ready
                    }
                };
                if !ready {
                    let reason = refused
                        .unwrap_or_else(|| crate::claude_code_lane::COMPUTER_AWAY.to_string());
                    skip_claude_code_ambient_participant(
                        &transaction,
                        &project.id,
                        run_id,
                        &reason,
                    )
                    .await?;
                    claude_code_skipped_runs.push((*run_id, reason));
                }
            }
        }
    }

    let supports_provider_state = runtime_record
        .as_ref()
        .map(|record| {
            runtime::runtime_supports_conversation_state(&record.capabilities)
                && runtime::runtime_supports_agent_and_origin(&record.capabilities)
        })
        .unwrap_or(false);

    let mut job_ids: Vec<Uuid> = Vec::new();
    // Platform jobs queued unpinned from `unpinned_runtime_id`; the runtime
    // alert reports them as retargeted with the jobs it unpins itself.
    let mut unpinned_job_ids: Vec<Uuid> = Vec::new();
    let mut primary_job_id: Option<Uuid> = None;
    let mut dispatches: Vec<(Uuid, Option<Uuid>, Option<JsonValue>, Option<JsonValue>)> =
        Vec::new();

    // Evaluation dispatches carry the full AI-participant roster so each
    // agent's delivered turn can name the peers that are also evaluating it
    // (the wrapper excludes the agent itself). Job-payload-only: the persisted
    // human message keeps only the server-authored participation marker.
    let is_skipped = |run_id: &Uuid| {
        managed_ai_skipped_runs
            .iter()
            .any(|(skipped, _)| skipped == run_id)
            || claude_code_skipped_runs
                .iter()
                .any(|(skipped, _)| skipped == run_id)
    };
    let ambient_ai_participants = skill_mode_ambient_evaluation
        .then(|| {
            let evaluating_runs: Vec<(Uuid, AgentTarget)> = agent_runs
                .iter()
                .filter(|(run_id, _)| !is_skipped(run_id))
                .cloned()
                .collect();
            build_ambient_ai_participants(&evaluating_runs)
        })
        .filter(|value| value.as_array().is_some_and(|list| !list.is_empty()));

    // Never start extra work from a scheduled, delegated or browser turn.
    // The opt-in belongs to an agent, not to the sender's prompt metadata.
    let persistent_chat = plain_turn
        && request.research_agent_id.is_none()
        && context.user_id.is_some()
        && !context.is_service_role
        && context.scoped_claims.is_none()
        && request.intent == DEFAULT_PROMPT_INTENT
        && request.thread_kind.is_none()
        && conversation.thread_kind.is_none()
        && request.delegating_job.is_none()
        && request.goal_wakeup.is_none()
        && request.goal_parent_job_id.is_none()
        && request.grant_ids.is_empty()
        && automatic_retry_claim.is_none()
        && hand_back_claim.is_none();
    let mut research_dispatch_parent = None;
    // The jobs of the agents named before each, and whether each is a Claude
    // Code turn, while the agents take turns.
    let mut earlier_turn_jobs: Vec<((Uuid, &str), bool)> = Vec::new();
    for (run_id, target) in agent_runs.iter() {
        if is_skipped(run_id) {
            continue;
        }
        let mut agent_request = request.clone();
        apply_agent_prompt_segment(
            &mut agent_request,
            &prompt_segments,
            target,
            &message_handles,
        );
        inject_agent_target_metadata(&mut agent_request.metadata, target);
        if let Some(id) = request.research_agent_id {
            agent_request.metadata["researchAgentId"] = json!(id);
        }
        // Only this target's own copy says whether its job runs on its
        // person's own Claude Code.
        agent_request.claude_code_lane =
            target
                .claude_code
                .then_some(crate::claude_code_lane::LaneAdmission {
                    login_id: target.first_claude_code_login(),
                });
        // Job-payload-only, and never the sender's word for it.
        ensure_object(&mut agent_request.metadata).insert(
            CONVERSATION_VISIBILITY_KEY.to_string(),
            json!(conversation_visibility),
        );
        // A job on a connection records the sign-in it runs on, as its run
        // does, so its secrets can tell a backup of another provider from its
        // agent's first AI (crate::sign_in_room, `secrets::agent_secrets`). A
        // lane job's payload keeps none: its login is its lease's.
        if let Some(chosen) = target.sign_in.filter(|_| !target.claude_code) {
            crate::sign_in_room::stamp(
                ensure_object(&mut agent_request.metadata),
                chosen.sign_in,
                chosen.backup,
            );
        }
        crate::multi_agent_plan::apply_worker_tool_requirement(
            &mut agent_request.metadata,
            &target.handle,
        )?;
        let scope = split
            .as_ref()
            .and_then(|s| s.configure(run_id, &mut agent_request))
            .or_else(|| write_scope_plan.get(&target.handle));
        apply_target_write_scope(&mut agent_request, target, scope);
        if skill_mode_ambient_evaluation {
            if let Some(participants) = ambient_ai_participants.as_ref() {
                ensure_object(&mut agent_request.metadata)
                    .insert("groupAiParticipants".to_string(), participants.clone());
            }
        }
        // A job on its own credential bills its upstream usage to that
        // credential's account. The managed markers (and an ambient
        // evaluation's deferral of the flat burn) were stamped on the shared
        // dispatch metadata for the managed targets, and completion
        // reconciliation, the failed-turn refunds and the expiry sweep read
        // them per job. Override them per credentialed job, or its completion
        // would settle the prompt's managed reserve from its own tokens, its
        // failure would give that reserve and the daily slot back, and a
        // custom agent's first visible message would burn a managed prompt it
        // never used.
        if target.credential_id.is_some() && (uses_managed_ai || skill_mode_ambient_evaluation) {
            stamp_own_credential_job_metadata(
                &mut agent_request.metadata,
                skill_mode_ambient_evaluation,
            );
        }
        if let Some(scope) = write_scope_plan.get(&target.handle) {
            if scope.is_coordination_required() {
                warn!(
                    project_id = %project.id,
                    run_id = %run_id,
                    agent_handle = %target.handle,
                    rationale = %scope.rationale(),
                    "queued multi-agent job requires write-scope coordination"
                );
            }
        }
        // A Claude Code agent's turn continues no worker and resumes no Codex
        // thread: each engine resumes only its own state.
        let input_source_job = if target.claude_code {
            None
        } else {
            crate::multi_agent_plan::user_input::continuation_source_for_dispatch(
                &transaction,
                context,
                project.id,
                request.conversation_id,
                &agent_request.metadata,
                target.agent_id,
                target.credential_id,
                &target.handle,
            )
            .await?
        };
        // A granted turn resumes no provider thread. The conversation's holds
        // other people's words, and a thread of its own would replay every
        // earlier granted turn's tool calls and results, which nothing here
        // can cap. So each granted turn starts afresh from the history its
        // lease carries: its person's words and the granted turns' replies.
        let resumes_provider_thread =
            !target.claude_code && supports_provider_state && agent_request.grant_ids.is_empty();
        // A Claude Code agent's turn resumes only its own engine's session:
        // its person's, with this agent, in this conversation, on the login
        // its job expects, on whichever of their computers holds it
        // (docs/Local-Engine-Turns.md 11.9, 11.19).
        // A self-contained evidence check must not resume a thread (including
        // a local session) that already contains the other reader's answer.
        let provider_conversation_state = if split.as_ref().is_some_and(|s| s.checks_evidence()) {
            None
        } else if target.claude_code {
            match (context.user_id, request.conversation_id) {
                (Some(person), Some(conversation_id)) => {
                    crate::claude_code_lane::load_session(
                        &transaction,
                        &project.id,
                        &conversation_id,
                        &person,
                        target.agent_id.as_ref(),
                        target.first_claude_code_login().as_ref(),
                    )
                    .await?
                }
                _ => None,
            }
        } else if resumes_provider_thread {
            if let Some(conversation_id) = request.conversation_id {
                load_provider_conversation_state_for_job(
                    &transaction,
                    &project.id,
                    &conversation_id,
                    target.credential_id.as_ref(),
                    target.agent_id.as_ref(),
                    Some(target.handle.as_str()),
                    input_source_job.as_ref(),
                )
                .await?
            } else {
                None
            }
        } else {
            None
        };
        // A Claude Code agent's job has no pin: it waits for one of its
        // person's own computers in this space with Claude Code ready, and
        // neither the agent's own per-project runtime nor spread metadata can
        // move it (docs/Local-Engine-Turns.md 11.7).
        let target_runtime_id = if request.placement.is_some() {
            strict_runtime_id
        } else if target.claude_code {
            None
        } else {
            target_runtime_for_agent_job(&agent_request.metadata, target.runtime_id, runtime_id)
        };
        ensure_runtime_target_owner(
            &state,
            &transaction,
            &project.id,
            target_runtime_id,
            context.user_id,
            context.is_service_role,
            metadata_uses_personal_browser(&agent_request.metadata),
        )
        .await?;
        let queued_runtime_id = if target.claude_code {
            None
        } else {
            queued_job_runtime_id(target_runtime_id, target.credential_id, unpinned_runtime_id)
        };
        let research_parent_job_id = match agent_request.delegating_job {
            Some(parent) => Some(parent.job_id),
            None => {
                crate::research_budget::dispatch_parent(
                    &transaction,
                    state,
                    context,
                    &agent_request.metadata,
                )
                .await?
            }
        }
        .or(research_dispatch_parent);
        let job_id = agent::enqueue_agent_job_record(
            &transaction,
            &project,
            context,
            &agent_request,
            run_id,
            &prompt_id,
            queued_runtime_id,
            split.is_some() && !target.claude_code,
            target.credential_id,
            &target.claude_code_login_ids,
            provider_conversation_state.as_ref(),
            research_parent_job_id,
        )
        .await?;
        if let Some(job_uuid) = job_id {
            if persistent_chat
                && target.persistent_credential.is_some()
                && target.persistent_credential == target.credential_id
                && target.sign_in.is_some_and(|chosen| !chosen.backup)
            {
                crate::persistent::enable(&transaction, job_uuid).await?;
            }
            // A busy agent's turn waits, queued, until every turn its agent
            // already has in the conversation has ended, so it never runs
            // beside one of them (D61): two turns of one Claude Code agent at
            // once would resume one session, or each start one. Its lease
            // reads the session or thread again, which those turns save as
            // they end. While the agents take turns, each agent's turn after
            // the first also waits until the turns of every agent named
            // before it have ended, and a Claude Code agent's until those of
            // the agents on other AIs have (crate::message_turns).
            let mut waited_for: Vec<Uuid> = busy_agent_turns
                .get(&target.handle)
                .into_iter()
                .flatten()
                .map(|turn| turn.job_id)
                .collect();
            waited_for.extend(
                crate::message_turns::waited_for(
                    &earlier_turn_jobs,
                    takes_turns,
                    target.claude_code,
                    prerequisites(run_id, target),
                )
                .into_iter()
                .map(|(job, _)| job),
            );
            earlier_turn_jobs.push(((job_uuid, target.handle.as_str()), target.claude_code));
            if !waited_for.is_empty() {
                crate::message_turns::wait_for(&transaction, &project.id, &job_uuid, &waited_for)
                    .await?;
            }
            research_dispatch_parent.get_or_insert(job_uuid);
            // The run is the frontend's authoritative live-activity record,
            // while the job is the controller's exact steer CAS target. Keep
            // that one-to-one identity durable in the same transaction as the
            // enqueue so initial hydration and reconnect cannot lose it.
            persist_run_job_identity(&transaction, &project.id, run_id, &job_uuid).await?;
            // A credential-less AI job runs on the platform key, service-role
            // dispatches included, so it gets its platform job record here.
            // The waiver follows this dispatch's own ambient decision, never
            // the job payload. A Claude Code agent's job runs on no Instafy key.
            let platform_org_id = project.org_id.filter(|_| {
                !target.claude_code
                    && dispatch_requires_ai_access(&request.intent)
                    && target.credential_id.is_none()
            });
            if let Some(org_id) = platform_org_id {
                let decline_waiver_units = if skill_mode_ambient_evaluation {
                    state.config.managed_ai_decline_waiver_units
                } else {
                    0
                };
                insert_platform_job_record(
                    &transaction,
                    &PlatformJobRecord {
                        job_id: job_uuid,
                        org_id,
                        project_id: project.id,
                        run_id: *run_id,
                        prompt_id,
                        decline_waiver_units,
                    },
                )
                .await?;
            }
        }
        dispatches.push((
            *run_id,
            job_id,
            write_scope_plan
                .get(&target.handle)
                .map(AgentWriteScopeAssignment::to_json),
            agent_request
                .metadata
                .get("multiAgentPlan")
                .or_else(|| agent_request.metadata.get("multi_agent_plan"))
                .cloned(),
        ));
        if let Some(job_uuid) = job_id {
            if primary_job_id.is_none() {
                primary_job_id = Some(job_uuid);
            }
            job_ids.push(job_uuid);
            if queued_runtime_id != target_runtime_id {
                unpinned_job_ids.push(job_uuid);
            }
        }
    }

    if let Some(claim) = request.support_claim {
        if agent_runs.len() != 1 || job_ids.len() != 1 {
            return Err(bad_request("Support dispatch requires exactly one job."));
        }
        claim
            .bind_run(
                &transaction,
                project.id,
                context
                    .user_id
                    .ok_or_else(|| crate::forbidden("missing support owner"))?,
                conversation.id,
                primary_run_id,
                job_ids[0],
            )
            .await?;
    }
    crate::conversation_goals::record_dispatch(&transaction, request.goal_wakeup, primary_run_id)
        .await?;
    transaction
        .commit()
        .await
        .map_err(|error| internal_error(format!("failed to commit dispatch prompt: {error}")))?;
    let committed = Instant::now();
    let committed_at = Utc::now();
    timings.transaction = Some(committed.duration_since(transaction_started));

    if let Some(user_message) = user_message.as_ref() {
        // A reused record-then-dispatch row is published again so clients
        // upsert the run linkage by message id.
        conversations::publish_conversation_message_event(&state.events, user_message);
    }

    let mut primary_event_session = request.session_id;
    let mut primary_event_conversation = request.conversation_id;

    for (run_id, job_id, write_scope, multi_agent_plan) in dispatches.iter() {
        let (event_session, event_conversation, run_payload) =
            match runs::load_run_snapshot(&mut *connection, run_id).await {
                Ok(Some(snapshot)) => {
                    let session = snapshot.session_id.or(request.session_id);
                    let conversation = snapshot.conversation_id.or(request.conversation_id);
                    let run_json = runs::run_snapshot_to_json(&snapshot);
                    (session, conversation, run_json)
                }
                Ok(None) => {
                    warn!(run_id = %run_id, "run snapshot missing after dispatch_prompt commit");
                    (request.session_id, request.conversation_id, JsonValue::Null)
                }
                Err((status, Json(api_error))) => {
                    warn!(
                        run_id = %run_id,
                        status = status.as_u16(),
                        error = %api_error.message,
                        "failed to load run snapshot after dispatch"
                    );
                    (request.session_id, request.conversation_id, JsonValue::Null)
                }
            };

        if *run_id == primary_run_id {
            primary_event_session = event_session;
            primary_event_conversation = event_conversation;
        }

        publish_controller_event_with_conversation(
            &state.events,
            "run.queued",
            Some(project.id),
            event_session,
            event_conversation,
            Some(*run_id),
            *job_id,
            json!({
                "status": "queued",
                "promptId": prompt_id,
                "jobId": job_id,
                "writeScope": write_scope,
                "multiAgentPlan": multi_agent_plan,
                "run": run_payload,
            }),
        );
    }

    // A skipped participant's run was never queued. Settle it for clients that
    // already hold its id from this response, as a cancellation does.
    for (run_id, reason) in managed_ai_skipped_runs.iter() {
        let (event_session, run_payload) =
            match runs::load_run_snapshot(&mut *connection, run_id).await {
                Ok(Some(snapshot)) => (
                    snapshot.session_id.or(request.session_id),
                    runs::run_snapshot_to_json(&snapshot),
                ),
                Ok(None) => (request.session_id, JsonValue::Null),
                Err((status, Json(api_error))) => {
                    warn!(
                        run_id = %run_id,
                        status = status.as_u16(),
                        error = %api_error.message,
                        "failed to load skipped managed AI run snapshot"
                    );
                    (request.session_id, JsonValue::Null)
                }
            };
        publish_controller_event_with_conversation(
            &state.events,
            "run.completed",
            Some(project.id),
            event_session,
            request.conversation_id,
            Some(*run_id),
            None,
            json!({
                "outcome": "canceled",
                "finalStatus": "canceled",
                "runStatus": "canceled",
                "summary": reason.message(),
                "errorMessage": null,
                "managedAiSkipped": { "reason": reason.code() },
                "run": run_payload,
            }),
        );
    }
    for (run_id, reason) in claude_code_skipped_runs.iter() {
        let (event_session, run_payload) =
            match runs::load_run_snapshot(&mut *connection, run_id).await {
                Ok(Some(snapshot)) => (
                    snapshot.session_id.or(request.session_id),
                    runs::run_snapshot_to_json(&snapshot),
                ),
                Ok(None) => (request.session_id, JsonValue::Null),
                Err((status, Json(api_error))) => {
                    warn!(
                        run_id = %run_id,
                        status = status.as_u16(),
                        error = %api_error.message,
                        "failed to load skipped Claude Code run snapshot"
                    );
                    (request.session_id, JsonValue::Null)
                }
            };
        publish_controller_event_with_conversation(
            &state.events,
            "run.completed",
            Some(project.id),
            event_session,
            request.conversation_id,
            Some(*run_id),
            None,
            json!({
                "outcome": "canceled",
                "finalStatus": "canceled",
                "runStatus": "canceled",
                "summary": crate::claude_code_lane::skipped_run_message(reason),
                "errorMessage": null,
                crate::claude_code_lane::SKIPPED_KEY: { "reason": reason },
                "run": run_payload,
            }),
        );
    }

    if request.conversation_is_new {
        let conversation_metadata = conversation
            .metadata
            .clone()
            .unwrap_or_else(|| JsonValue::Object(serde_json::Map::new()));
        publish_controller_event_with_conversation(
            &state.events,
            "conversation.created",
            Some(project.id),
            conversation.session_id.or(primary_event_session),
            Some(conversation.id),
            Some(primary_run_id),
            None,
            json!({
                "conversationId": conversation.id,
                "runId": primary_run_id,
                "promptId": prompt_id,
                "projectId": project.id,
                "sessionId": conversation.session_id,
                "createdBy": conversation.created_by,
                "metadata": conversations::public_conversation_metadata(Some(conversation_metadata)),
                "visibility": conversation.visibility,
                "parentConversationId": conversation.parent_conversation_id,
                "rootConversationId": conversation.root_conversation_id,
                "threadKind": conversation.thread_kind,
                "lastMessageId": conversation.last_message_id,
                "lastMessageAt": conversation.last_message_at.map(|value| value.to_rfc3339()),
                "lastMessagePreview": conversation.last_message_preview,
                "createdAt": conversation.created_at.to_rfc3339(),
                "updatedAt": conversation.updated_at.to_rfc3339(),
            }),
        );
    }

    // After the message and run events: the org project lookup must not
    // delay them.
    if let Some(org_id) = managed_ai_credit_org_id {
        credits::publish_credits_updated(
            state,
            &*connection,
            org_id,
            credits::CREDITS_UPDATED_LEDGER,
        )
        .await;
    }

    let mut runtime_alert_reason: Option<&'static str> = None;
    let mut runtime_alert_detail: Option<String> = None;

    if request.placement.is_some() {
        // The idle sweep settles a lost placement with a single retry message.
        // Do not announce a reconnect or offer a different machine here.
    } else if !needs_space_runtime {
        // No machine to reconnect for local-engine or skipped ambient turns.
    } else if let Some(record) = runtime_record.as_ref() {
        match workspace::fetch_runtime_candidate_with_client(&*connection, &project.id, &record.id)
            .await
        {
            Ok(candidate_opt) => {
                // The same readiness the private runtime refusal above read,
                // so the jobs it let through are the ones unpinned here.
                if let Some(detail) =
                    runtime_not_dispatch_ready_detail(record, candidate_opt.as_ref(), Utc::now())
                {
                    runtime_alert_reason = Some("runtime_not_ready");
                    runtime_alert_detail = Some(detail);
                }
            }
            Err((status, Json(api_error))) => {
                warn!(
                    project_id = %project.id,
                    run_id = %primary_run_id,
                    status = status.as_u16(),
                    error = %api_error.message,
                    "dispatch prompt could not inspect runtime availability"
                );
                runtime_alert_reason = Some("runtime_inspection_failed");
                runtime_alert_detail = Some(format!(
                    "status={}, error={}",
                    status.as_u16(),
                    api_error.message
                ));
            }
        }
    } else {
        runtime_alert_reason = Some("runtime_unavailable");
    }

    if let Some(reason) = runtime_alert_reason {
        let detail_message = runtime_alert_detail
            .as_deref()
            .filter(|value| !value.is_empty());
        let mut retargeted_job_ids: Vec<Uuid> = unpinned_job_ids.clone();
        let mut cleared_runtime_preference = false;
        let mut reconnect_metadata: Option<JsonValue> = None;
        let mut runs_instead: Option<runtime::RunsInstead> = None;
        // A strict job stays on its runtime: it is never unpinned, the
        // preference is never cleared, and nothing is reconnected or launched
        // for it. A Claude Code agent's job has no pin to move (the update
        // below also leaves out every job with an engine).
        if should_retarget_unavailable_runtime(reason, strict_runtime_id) {
            let is_the_picked_runtime = runtime_id.is_some()
                && project_runtime_preference
                    .as_ref()
                    .and_then(|entry| entry.runtime_id)
                    == runtime_id;
            let is_starting = reason == "runtime_not_ready"
                && detail_message.is_some_and(|detail| {
                    detail.contains("status=requested") && detail.contains("lastSeen=unknown")
                });
            // An automation has its runtime started before it sends, and its
            // jobs wait for that one unless it cannot start (below).
            let waits_for_the_start = is_starting
                && starts_on_request
                && request.runtime_source.as_deref() == Some(AUTOMATION_RUNTIME_SOURCE);
            if let Some(target_runtime_id) = runtime_id {
                if !waits_for_the_start {
                    retargeted_job_ids.extend(
                        unpin_queued_jobs(&*connection, &project.id, &target_runtime_id, &job_ids)
                            .await,
                    );
                }

                let should_clear_preference = reason == "runtime_unavailable" || is_starting;
                // A runtime that a person picked and a message can start stays
                // picked: while it is off it keeps no other runtime from the
                // space's jobs, and the next message asks for it again.
                let stays_picked = starts_on_request
                    && project_runtime_preference
                        .as_ref()
                        .is_some_and(|entry| entry.chosen_by_a_person());
                if should_clear_preference && is_the_picked_runtime && !stays_picked {
                    clear_unavailable_runtime_preference(
                        state,
                        &project.id,
                        runtime_preference_target_user,
                    )
                    .await;
                    cleared_runtime_preference = true;
                }
            }

            if let Some(record) = runtime_record.as_ref() {
                let force_new_lease = reason == "runtime_not_ready"
                    && detail_message
                        .map(|detail| {
                            detail.contains("lastSeen=") && !detail.contains("lastSeen=unknown")
                        })
                        .unwrap_or(false);
                // Reconnect owns its database lifecycle and may wait on a
                // provider. Do not pin the dispatch connection while it runs.
                drop(connection);
                let reconnect_result = runtime::ensure_runtime_for_dispatch_reconnect(
                    state,
                    record,
                    "dispatch_runtime_alert",
                    force_new_lease,
                )
                .await;
                connection = state.pool.get().await.map_err(|error| {
                    internal_error(format!("failed to get connection: {error}"))
                })?;
                match reconnect_result {
                    Ok(response) => {
                        runtime::announce_requested_runtime(
                            state,
                            project.id,
                            &response,
                            "dispatch_runtime_alert",
                        );
                        reconnect_metadata = Some(json!({
                            "status": "requested",
                            "runtimeId": response.runtime_id,
                            "leaseId": response.lease_id,
                            "provider": response.provider,
                            "forceNewLease": force_new_lease,
                        }));
                    }
                    Err((status, Json(api_error))) => {
                        warn!(
                            project_id = %project.id,
                            run_id = %primary_run_id,
                            runtime_id = %record.id,
                            status = status.as_u16(),
                            error = %api_error.message,
                            "dispatch prompt failed to reconnect unavailable runtime"
                        );
                        let live_lease = load_live_runtime_lease(&connection, &record.id).await;
                        let reconnect = dispatch_reconnect_failure_metadata(
                            &record.id,
                            &api_error,
                            live_lease.as_ref(),
                            Utc::now(),
                        );
                        if reconnect["status"] == "failed" && waits_for_the_start {
                            retargeted_job_ids.extend(
                                unpin_queued_jobs(&*connection, &project.id, &record.id, &job_ids)
                                    .await,
                            );
                        }
                        if reconnect["status"] == "failed"
                            && !runtime::runtime_is_private_self_hosted(
                                state,
                                &record.provider,
                                &record.capabilities,
                            )
                        {
                            // A lease that the failed start left as it was
                            // reads as a start until it times out, and the
                            // pick would keep the jobs for it that long.
                            if is_the_picked_runtime
                                && !cleared_runtime_preference
                                && live_lease
                                    .as_ref()
                                    .is_some_and(LiveRuntimeLease::reads_as_live)
                            {
                                clear_unavailable_runtime_preference(
                                    state,
                                    &project.id,
                                    runtime_preference_target_user,
                                )
                                .await;
                                cleared_runtime_preference = true;
                            }
                            runs_instead =
                                runtime::runs_instead_of(&*connection, &record.id, &job_ids)
                                    .await
                                    .unwrap_or_else(|error| {
                                        warn!(
                                            project_id = %project.id,
                                            run_id = %primary_run_id,
                                            runtime_id = %record.id,
                                            %error,
                                            "dispatch prompt could not read which runtime takes \
                                             the jobs of one that did not start"
                                        );
                                        None
                                    });
                        }
                        reconnect_metadata = Some(reconnect);
                    }
                }
            }
        }

        let persist_runtime_alert_message = should_persist_runtime_alert_conversation_message(
            reason,
            detail_message,
            reconnect_metadata.as_ref(),
        );
        let message = runtime_alert_message(
            reason,
            persist_runtime_alert_message,
            reconnect_metadata.as_ref(),
            runs_instead,
        );
        warn!(
            project_id = %project.id,
            run_id = %primary_run_id,
            reason,
            detail = detail_message.unwrap_or("n/a"),
            "dispatch prompt queued but runtime is unavailable"
        );
        let mut runtime_alert_metadata = json!({
            "reason": reason,
            "message": message,
            "updatedAt": Utc::now().to_rfc3339(),
        });
        if let Some(extra) = detail_message {
            if let Some(map) = runtime_alert_metadata.as_object_mut() {
                map.insert("detail".to_string(), JsonValue::String(extra.to_string()));
            }
        }
        if !retargeted_job_ids.is_empty() {
            let ids: Vec<String> = retargeted_job_ids
                .iter()
                .map(|job_id| job_id.to_string())
                .collect();
            if let Some(map) = runtime_alert_metadata.as_object_mut() {
                map.insert("retargetedJobIds".to_string(), json!(ids));
            }
        }
        if cleared_runtime_preference {
            if let Some(map) = runtime_alert_metadata.as_object_mut() {
                map.insert(
                    "clearedRuntimePreference".to_string(),
                    JsonValue::Bool(true),
                );
            }
        }
        if let Some(reconnect) = reconnect_metadata.clone() {
            if let Some(map) = runtime_alert_metadata.as_object_mut() {
                map.insert("reconnect".to_string(), reconnect);
            }
        }
        if let Some(instead) = runs_instead {
            if let Some(map) = runtime_alert_metadata.as_object_mut() {
                map.insert("runsOn".to_string(), instead.metadata());
            }
        }
        // A Claude Code agent's run never used this runtime: its alert is not
        // that run's.
        let queued_run_ids: Vec<Uuid> = agent_runs
            .iter()
            .filter(|(_, target)| !target.claude_code)
            .map(|(run_id, _)| *run_id)
            .collect();
        if let Err(error) = persist_run_runtime_alert_metadata(
            &mut connection,
            &project.id,
            &queued_run_ids,
            &runtime_alert_metadata,
        )
        .await
        {
            warn!(
                project_id = %project.id,
                run_id = %primary_run_id,
                ?error,
                "failed to persist runtime alert metadata onto queued runs"
            );
        }
        let mut payload = json!({
            "reason": reason,
            "message": message,
            "runId": primary_run_id,
            "jobId": primary_job_id,
        });
        if let Some(extra) = detail_message {
            if let Some(map) = payload.as_object_mut() {
                map.insert("detail".to_string(), JsonValue::String(extra.to_string()));
            }
        }
        if !retargeted_job_ids.is_empty() {
            let ids: Vec<String> = retargeted_job_ids
                .iter()
                .map(|job_id| job_id.to_string())
                .collect();
            if let Some(map) = payload.as_object_mut() {
                map.insert("retargetedJobIds".to_string(), json!(ids));
            }
            warn!(
                project_id = %project.id,
                run_id = %primary_run_id,
                runtime_id = ?runtime_id,
                retargeted_job_count = retargeted_job_ids.len(),
                retargeted_job_ids = ?retargeted_job_ids,
                "dispatch prompt unpinned queued jobs from unavailable runtime target"
            );
        }
        if cleared_runtime_preference {
            if let Some(map) = payload.as_object_mut() {
                map.insert(
                    "clearedRuntimePreference".to_string(),
                    JsonValue::Bool(true),
                );
            }
        }
        if let Some(reconnect) = reconnect_metadata {
            if let Some(map) = payload.as_object_mut() {
                map.insert("reconnect".to_string(), reconnect);
            }
        }
        if let Some(instead) = runs_instead {
            if let Some(map) = payload.as_object_mut() {
                map.insert("runsOn".to_string(), instead.metadata());
            }
        }
        publish_controller_event_with_conversation(
            &state.events,
            "runtime.unavailable",
            Some(project.id),
            primary_event_session,
            primary_event_conversation,
            Some(primary_run_id),
            primary_job_id,
            payload,
        );
        // Ambient evaluations have not chosen to speak. Keep startup failures
        // on the run and runtime event above, without creating a conversation
        // message or notification on the agent's behalf. Direct requests and
        // scheduled automations retain their actionable startup notices.
        if persist_runtime_alert_message && !skill_mode_ambient_evaluation {
            if let Some(conversation_id) = request.conversation_id {
                let controller_message_metadata = build_runtime_alert_conversation_metadata(
                    runtime_alert_metadata,
                    primary_agent_metadata,
                );
                let controller_message = match connection.transaction().await {
                    Ok(transaction) => {
                        let inserted = conversations::record_controller_assistant_message(
                            &transaction,
                            &project.id,
                            &conversation_id,
                            primary_event_session,
                            Some(prompt_id),
                            Some(primary_run_id),
                            message,
                            &controller_message_metadata,
                        )
                        .await;
                        match inserted {
                            Ok(message_row) => {
                                if let Err(error) = transaction.commit().await {
                                    warn!(
                                        project_id = %project.id,
                                        conversation_id = %conversation_id,
                                        run_id = %primary_run_id,
                                        %error,
                                        "failed to commit runtime alert conversation message"
                                    );
                                    None
                                } else {
                                    Some(message_row)
                                }
                            }
                            Err((status, Json(api_error))) => {
                                warn!(
                                    project_id = %project.id,
                                    conversation_id = %conversation_id,
                                    run_id = %primary_run_id,
                                    status = status.as_u16(),
                                    error = %api_error.message,
                                    "failed to persist runtime alert conversation message"
                                );
                                let _ = transaction.rollback().await;
                                None
                            }
                        }
                    }
                    Err(error) => {
                        warn!(
                            project_id = %project.id,
                            conversation_id = %conversation_id,
                            run_id = %primary_run_id,
                            %error,
                            "failed to start runtime alert conversation message transaction"
                        );
                        None
                    }
                };
                if let Some(message_row) = controller_message.as_ref() {
                    conversations::publish_conversation_message_event(&state.events, message_row);
                }
            }
        }
    }

    timings.post = Some(committed.elapsed());
    let dispatched_run_ids: Vec<Uuid> = dispatches.iter().map(|(run_id, ..)| *run_id).collect();
    record_dispatch_timings(&connection, &dispatched_run_ids, timings, committed_at).await;
    info!(
        run_id = %primary_run_id,
        project_id = %project.id,
        job_id = ?primary_job_id,
        phases = %server_timing_value(&[
            ("pre", timings.pre),
            ("tx", timings.transaction),
            ("proxy", timings.proxy),
            ("post", timings.post),
        ]),
        "dispatch prompt enqueued"
    );

    Ok(DispatchPromptResponse {
        run_id: Some(primary_run_id),
        run_ids: if agent_runs.len() > 1 {
            Some(agent_runs.iter().map(|(run_id, _)| *run_id).collect())
        } else {
            None
        },
        prompt_id: Some(prompt_id),
        job_id: primary_job_id,
        job_ids: if job_ids.len() > 1 {
            Some(job_ids)
        } else {
            None
        },
        status: "queued".to_string(),
        conversation_id: request.conversation_id,
    })
}

pub(crate) fn normalize_dispatch_request(
    payload: DispatchPromptRequest,
) -> Result<DispatchPromptNormalized, (StatusCode, Json<ApiError>)> {
    let project_id_str = payload
        .project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| bad_request("projectId is required"))?;
    let project_id = Uuid::from_str(&project_id_str)
        .map_err(|_| bad_request("projectId must be a valid UUID"))?;

    let prompt_text = payload
        .prompt_text
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| bad_request("promptText is required"))?;

    let session_raw = payload
        .session_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let session_id = session_raw
        .as_ref()
        .and_then(|value| Uuid::from_str(value).ok());

    let conversation_raw = payload
        .conversation_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let conversation_id = conversation_raw
        .as_ref()
        .and_then(|value| Uuid::from_str(value).ok());
    let conversation_metadata = payload.conversation_metadata.and_then(|value| match value {
        JsonValue::Object(_) => Some(value),
        _ => None,
    });

    let parent_conversation_id = payload
        .parent_conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            Uuid::from_str(value)
                .map_err(|_| bad_request("parentConversationId must be a valid UUID"))
        })
        .transpose()?;

    let thread_kind = payload
        .thread_kind
        .as_deref()
        .and_then(conversations::normalize_thread_kind);

    let intent = payload
        .intent
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_PROMPT_INTENT.to_string());

    let (metadata, execution_mode, workspace_mode) =
        normalize_metadata(payload.metadata, session_raw.as_ref());

    let tool_limits = normalize_tool_limits(payload.tool_limits);
    let repo = normalize_repo(payload.repo);
    let requested_preview = payload.ui.and_then(|ui| ui.requested_preview);

    let priority_candidate = payload.priority.unwrap_or(DEFAULT_PROMPT_PRIORITY);
    let priority = priority_candidate.clamp(1, 1000);

    let runtime_type = payload
        .runtime_type
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let runtime_id_raw = payload
        .runtime_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let runtime_display_name = payload
        .runtime_display_name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let (runtime_id, runtime_source, runtime_updated_at) = match runtime_id_raw {
        Some(value) => {
            let parsed = Uuid::from_str(&value)
                .map_err(|_| bad_request("runtimeId must be a valid UUID"))?;
            (
                Some(parsed),
                Some("conversation".to_string()),
                Some(Utc::now()),
            )
        }
        None => (None, None, None),
    };

    let prefer_runtime = payload.prefer_runtime.unwrap_or(runtime_id.is_some());

    Ok(DispatchPromptNormalized {
        project_id,
        session_id,
        session_raw,
        conversation_id,
        conversation_raw,
        conversation_metadata,
        parent_conversation_id,
        thread_kind,
        conversation_is_new: false,
        prompt_text,
        intent,
        plan_seed: payload.plan_seed,
        metadata,
        tool_limits,
        repo,
        requested_preview,
        priority,
        runtime_type,
        idle_ttl_seconds: payload.idle_ttl_seconds,
        execution_mode,
        workspace_mode,
        runtime_id,
        runtime_source,
        runtime_updated_at,
        runtime_display_name,
        prefer_runtime,
        expected_lane_idle: false,
        ask_agents_later: None,
        support_claim: None,
        automation_agent_id: None,
        dispatch_queue_entry_id: None,
        goal_wakeup: None,
        goal_parent_job_id: None,
        delegating_job: None,
        placement: None,
        research_agent_id: None,
        research_partner: None,
        allow_silent_automation_decline: false,
        allow_internal_review: false,
        trigger: None,
        grant_ids: Vec::new(),
        claude_code_lane: None,
    })
}

async fn insert_prompt_record(
    transaction: &Transaction<'_>,
    project: &ProjectRecord,
    context: &RequestContext,
    request: &DispatchPromptNormalized,
    prompt_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let plan_seed_param = request.plan_seed.as_ref().map(|value| PgJson(value));
    let metadata_param = PgJson(&request.metadata);

    transaction
        .execute_typed(
            "insert into prompts (
                 id,
                 project_id,
                 session_id,
                 conversation_id,
                 user_id,
                 intent,
                 prompt_text,
                 plan_seed,
                 metadata
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)",
            typed![
                prompt_id,
                &project.id,
                &request.session_id,
                &request.conversation_id,
                &context.user_id,
                &request.intent,
                &request.prompt_text,
                &plan_seed_param,
                &metadata_param,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to insert prompt: {error}")))?;

    Ok(())
}

async fn insert_run_record(
    transaction: &Transaction<'_>,
    project: &ProjectRecord,
    request: &DispatchPromptNormalized,
    run_id: &Uuid,
    prompt_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let metadata_param = PgJson(&request.metadata);
    let run_type = "prompt";
    let status = "queued";
    let progress_stage = "agent:queued";
    transaction
        .execute_typed(
            "insert into runs (
                 id,
                 project_id,
                 session_id,
                 conversation_id,
                 prompt_id,
                 run_type,
                 status,
                 progress,
                 progress_stage,
                 metadata
             ) values ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9::jsonb)",
            typed![
                &run_id,
                &project.id,
                &request.session_id,
                &request.conversation_id,
                prompt_id,
                &run_type,
                &status,
                &progress_stage,
                &metadata_param,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to insert run: {error}")))?;

    Ok(())
}

pub(crate) fn build_run_result_payload(
    job_id: &Uuid,
    run_id: &Uuid,
    project_id: &Uuid,
    conversation_id: Option<Uuid>,
    session_id: Option<Uuid>,
    prompt_id: Option<Uuid>,
    summary: Option<&String>,
    error_message: Option<&String>,
    outcome: &str,
    run_status: &str,
    final_status: &str,
    provider: Option<&str>,
    conversation_state: Option<&JsonValue>,
    artifacts: &JsonValue,
) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert("jobId".to_string(), JsonValue::String(job_id.to_string()));
    map.insert("runId".to_string(), JsonValue::String(run_id.to_string()));
    map.insert(
        "projectId".to_string(),
        JsonValue::String(project_id.to_string()),
    );
    if let Some(conversation) = conversation_id {
        map.insert(
            "conversationId".to_string(),
            JsonValue::String(conversation.to_string()),
        );
    }
    if let Some(session) = session_id {
        map.insert(
            "sessionId".to_string(),
            JsonValue::String(session.to_string()),
        );
    }
    if let Some(prompt) = prompt_id {
        map.insert(
            "promptId".to_string(),
            JsonValue::String(prompt.to_string()),
        );
    }
    if let Some(value) = summary {
        map.insert("summary".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(value) = error_message {
        map.insert("errorMessage".to_string(), JsonValue::String(value.clone()));
    }
    map.insert(
        "outcome".to_string(),
        JsonValue::String(outcome.to_string()),
    );
    map.insert(
        "runStatus".to_string(),
        JsonValue::String(run_status.to_string()),
    );
    map.insert(
        "status".to_string(),
        JsonValue::String(final_status.to_string()),
    );
    if let Some(value) = provider {
        map.insert("provider".to_string(), JsonValue::String(value.to_string()));
    }
    if let Some(state) = conversation_state {
        map.insert("conversationState".to_string(), state.clone());
    }
    map.insert("artifacts".to_string(), artifacts.clone());
    map.insert(
        "timestamp".to_string(),
        JsonValue::String(Utc::now().to_rfc3339()),
    );

    JsonValue::Object(map)
}

fn normalize_metadata(
    metadata: Option<JsonValue>,
    session_id: Option<&String>,
) -> (JsonValue, String, String) {
    let mut map = match metadata {
        Some(JsonValue::Object(map)) => map,
        _ => JsonMap::new(),
    };

    // Review settings travel with the message. Derive the effective
    // permissions here even when a client replays only the review link.
    agent_review::normalize(&mut map);
    let execution_mode_raw = map
        .get("execution_mode")
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_lowercase());

    let execution_mode = match execution_mode_raw.as_deref() {
        Some("approval_required") => EXECUTION_MODE_APPROVAL,
        Some("plan_only") => EXECUTION_MODE_PLAN_ONLY,
        Some("apply") => EXECUTION_MODE_APPLY,
        _ => EXECUTION_MODE_APPLY,
    };
    let write_intent = if execution_mode == EXECUTION_MODE_PLAN_ONLY {
        false
    } else {
        resolve_structured_write_intent(&map)
    };
    let workspace_mode = resolve_workspace_mode(&map, execution_mode);

    map.insert(
        "execution_mode".to_string(),
        JsonValue::String(execution_mode.to_string()),
    );
    map.insert(
        "executionMode".to_string(),
        JsonValue::String(workspace_mode.clone()),
    );
    map.insert(
        "workspaceMode".to_string(),
        JsonValue::String(workspace_mode.clone()),
    );
    map.insert("writeIntent".to_string(), JsonValue::Bool(write_intent));

    let session_value = session_id
        .filter(|value| !value.is_empty())
        .map(|value| JsonValue::String(value.clone()))
        .unwrap_or(JsonValue::Null);
    map.insert("session_id".to_string(), session_value);

    (
        JsonValue::Object(map),
        execution_mode.to_string(),
        workspace_mode,
    )
}

fn resolve_structured_write_intent(metadata: &JsonMap<String, JsonValue>) -> bool {
    first_runtime_bool(metadata, &["writeIntent", "write_intent"])
        .or_else(|| {
            runtime_expectation_bool(
                metadata,
                &["workspaceFileChanges", "workspace_file_changes"],
            )
        })
        .unwrap_or(false)
}

fn runtime_expectation_bool(
    metadata: &JsonMap<String, JsonValue>,
    expectation_keys: &[&str],
) -> Option<bool> {
    ["runtimeExpectations", "runtime_expectations"]
        .iter()
        .filter_map(|key| metadata.get(*key).and_then(JsonValue::as_object))
        .find_map(|expectations| first_runtime_bool(expectations, expectation_keys))
}

fn first_runtime_bool(map: &JsonMap<String, JsonValue>, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| map.get(*key).and_then(parse_runtime_bool))
}

fn parse_runtime_bool(value: &JsonValue) -> Option<bool> {
    match value {
        JsonValue::Bool(value) => Some(*value),
        JsonValue::Number(value) => value.as_i64().map(|number| number != 0),
        JsonValue::String(value) => match value.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" | "required" | "require" => Some(true),
            "0" | "false" | "no" | "off" | "none" | "optional" | "disabled" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn resolve_workspace_mode(metadata: &JsonMap<String, JsonValue>, execution_mode: &str) -> String {
    let explicit = metadata
        .get("workspaceMode")
        .or_else(|| metadata.get("executionMode"))
        .or_else(|| metadata.get("workspace_mode"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());

    match explicit.as_deref() {
        Some(WORKSPACE_MODE_SHARED_READ) => WORKSPACE_MODE_SHARED_READ.to_string(),
        Some(WORKSPACE_MODE_SHARED_WRITE) => WORKSPACE_MODE_SHARED_WRITE.to_string(),
        Some(WORKSPACE_MODE_ISOLATED_WRITE) => WORKSPACE_MODE_ISOLATED_WRITE.to_string(),
        _ if execution_mode == EXECUTION_MODE_PLAN_ONLY => WORKSPACE_MODE_SHARED_READ.to_string(),
        _ => WORKSPACE_MODE_SHARED_WRITE.to_string(),
    }
}

fn normalize_tool_limits(value: Option<JsonValue>) -> Option<JsonValue> {
    match value {
        Some(JsonValue::Object(map)) if !map.is_empty() => Some(JsonValue::Object(map)),
        _ => None,
    }
}

fn ensure_object(value: &mut JsonValue) -> &mut JsonMap<String, JsonValue> {
    if !matches!(value, JsonValue::Object(_)) {
        *value = JsonValue::Object(JsonMap::new());
    }
    value.as_object_mut().expect("value must be object")
}

fn should_suppress_dispatch_user_message(metadata: &JsonValue) -> bool {
    metadata
        .as_object()
        .and_then(|map| {
            map.get("controllerDispatch")
                .or_else(|| map.get("controller_dispatch"))
        })
        .and_then(JsonValue::as_object)
        .and_then(|dispatch| {
            dispatch
                .get("suppressUserMessage")
                .or_else(|| dispatch.get("suppress_user_message"))
        })
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy)]
struct AmbientDispatchGateInput<'a> {
    intent: &'a str,
    prompt_text: &'a str,
    metadata: &'a JsonValue,
    request_thread_kind: Option<&'a str>,
    conversation_thread_kind: Option<&'a str>,
    has_plan_seed: bool,
    has_tool_limits: bool,
    has_repo_request: bool,
    has_preview_request: bool,
    execution_mode: &'a str,
    strict_browser_target: bool,
    authenticated_human: bool,
    verified_custom_agent_mention: bool,
}

/// What the controller's own gate says of a message that names no agent, and
/// what it read of the chat to say so (docs/Group-Conversation-Participation.md).
/// None for one that goes straight to an agent: named in it, in a browser, or
/// not a person's. `recorded` is the message's own row, when the chat holds it
/// already.
async fn read_group_participation(
    transaction: &Transaction<'_>,
    context: &RequestContext,
    project: &ProjectRecord,
    conversation: &conversations::ConversationRecord,
    request: &DispatchPromptNormalized,
    strict_browser_target: bool,
    recorded: Option<&conversations::ConversationMessageRow>,
) -> Result<
    Option<(
        crate::group_participation::GroupParticipationResolution,
        crate::group_participation::GroupParticipationContext,
    )>,
    (StatusCode, Json<ApiError>),
> {
    let verified_custom_agent_mention =
        has_verified_custom_agent_mention(transaction, context.user_id, &request.metadata).await?;
    if !should_enforce_ambient_group_participation(AmbientDispatchGateInput {
        intent: &request.intent,
        prompt_text: &request.prompt_text,
        metadata: &request.metadata,
        request_thread_kind: request.thread_kind.as_deref(),
        conversation_thread_kind: conversation.thread_kind.as_deref(),
        has_plan_seed: request.plan_seed.is_some(),
        has_tool_limits: request.tool_limits.is_some(),
        has_repo_request: request.repo.is_some(),
        has_preview_request: request.requested_preview == Some(true),
        execution_mode: &request.execution_mode,
        strict_browser_target,
        authenticated_human: context.user_id.is_some() && !context.is_service_role,
        verified_custom_agent_mention,
    }) {
        return Ok(None);
    }
    let reply_targets = crate::group_participation::resolve_group_participation_reply_targets(
        transaction,
        &conversation.id,
        &request.metadata,
    )
    .await?;
    let read = crate::group_participation::load_group_participation_context(
        transaction,
        conversation,
        project,
        context.user_id,
        recorded.map(|message| message.id),
    )
    .await?;
    let participation = crate::group_participation::classify_group_participation(
        &request.prompt_text,
        read.participant_count,
        false,
        reply_targets.reply_to_octo,
        reply_targets.reply_to_human,
        crate::group_participation::extract_target_message_id(Some(&request.metadata)),
        read.previous_user_content.as_deref(),
    );
    Ok(Some((participation, read)))
}

/// Writes a person's message in its chat without starting a turn, unless the
/// chat holds it already, and shows it to everyone there. Nothing else of the
/// dispatch follows, so it ends the transaction.
async fn record_without_a_turn(
    state: &AppState,
    transaction: Transaction<'_>,
    context: &RequestContext,
    project: &ProjectRecord,
    conversation: &conversations::ConversationRecord,
    request: &DispatchPromptNormalized,
    is_recorded: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let message = if is_recorded || should_suppress_dispatch_user_message(&request.metadata) {
        None
    } else {
        Some(
            conversations::record_conversation_message_without_dispatch(
                &transaction,
                project,
                conversation,
                request,
                context,
            )
            .await?,
        )
    };
    transaction.commit().await.map_err(|error| {
        internal_error(format!(
            "failed to record a message that starts no turn: {error}"
        ))
    })?;
    if let Some(message) = message.as_ref() {
        conversations::publish_conversation_message_event(&state.events, message);
    }
    Ok(())
}

fn should_enforce_ambient_group_participation(input: AmbientDispatchGateInput<'_>) -> bool {
    if !input.authenticated_human
        || input.intent != DEFAULT_PROMPT_INTENT
        || input.execution_mode != EXECUTION_MODE_APPLY
        || input.strict_browser_target
        || input.request_thread_kind.is_some()
        || input.conversation_thread_kind.is_some()
        || input.has_plan_seed
        || input.has_tool_limits
        || input.has_repo_request
        || input.has_preview_request
        || input.verified_custom_agent_mention
        || input.prompt_text.trim_start().starts_with('/')
        || prompt_contains_explicit_octo_mention(input.prompt_text)
        || metadata_marks_special_dispatch(input.metadata)
        || crate::system_turns::is_sent_again_by_hand(input.metadata)
    {
        return false;
    }

    let explicit_mentions = extract_explicit_agent_mention_handles(input.metadata);
    if !explicit_mentions.is_empty() {
        return !explicit_mentions.iter().any(|handle| handle == "octo");
    }

    // Ambient turns arbitrate through the dispatched agents themselves,
    // regardless of which AI participants are active: every ambient-active
    // agent (default and/or custom) receives an evaluation dispatch and
    // decides participation via the skill-mode decline protocol. Explicit
    // mentions of the default agent or of a verified custom agent already
    // bailed above as direct dispatches, and `extract_agent_selection_handles`
    // falls back to the default agent when the selection is empty, so every
    // remaining selection qualifies.
    true
}

fn should_mark_silent_automation_decline(
    opted_in: bool,
    request_thread_kind: Option<&str>,
    conversation_thread_kind: Option<&str>,
) -> bool {
    opted_in
        && request_thread_kind.is_some_and(|kind| kind.eq_ignore_ascii_case("automation"))
        && conversation_thread_kind.is_some_and(|kind| kind.eq_ignore_ascii_case("automation"))
}

fn extract_explicit_agent_mention_handles(metadata: &JsonValue) -> Vec<String> {
    metadata
        .as_object()
        .and_then(|map| map.get("agentSelection"))
        .and_then(JsonValue::as_object)
        .and_then(|selection| selection.get("mentions"))
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(JsonValue::as_str)
                .filter_map(normalize_agent_handle)
                .collect()
        })
        .unwrap_or_default()
}

async fn has_verified_custom_agent_mention(
    transaction: &Transaction<'_>,
    user_id: Option<Uuid>,
    metadata: &JsonValue,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let Some(user_id) = user_id else {
        return Ok(false);
    };
    let handles = extract_explicit_agent_mention_handles(metadata)
        .into_iter()
        .filter(|handle| handle != "octo")
        .collect::<Vec<_>>();
    if handles.is_empty() {
        return Ok(false);
    }

    transaction
        .query_one(
            "select exists (
                 select 1
                 from user_agents
                 where user_id = $1
                   and lower(handle) = any($2::text[])
                   and deleted_at is null
             )",
            &[&user_id, &handles],
        )
        .await
        .map(|row| row.get::<_, bool>(0))
        .map_err(|error| {
            internal_error(format!(
                "failed to verify explicit custom agent mention: {error}"
            ))
        })
}

fn prompt_contains_explicit_octo_mention(prompt: &str) -> bool {
    routed_mentions(prompt, true)
        .iter()
        .any(|(handle, _, _)| handle == "octo")
}

fn should_route_worker_input(
    request: &DispatchPromptNormalized,
    context: &RequestContext,
    conversation_thread_kind: Option<&str>,
    agent_count: usize,
    strict_browser_target: bool,
) -> bool {
    let collaboration = request
        .metadata
        .get("agentCollaboration")
        .or_else(|| request.metadata.get("agent_collaboration"));
    let decided_team_route = collaboration.is_some_and(|value| {
        let requested = value
            .get("requested")
            .or_else(|| value.get("multiAgent"))
            .or_else(|| value.get("multi_agent"))
            .and_then(JsonValue::as_bool)
            .unwrap_or(false);
        let mode = value
            .get("mode")
            .or_else(|| value.get("kind"))
            .and_then(JsonValue::as_str)
            .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"));
        requested
            || matches!(
                mode.as_deref(),
                Some("thread" | "team_plan" | "multi_agent")
            )
    });
    agent_count == 1
        && context.user_id.is_some()
        && !context.is_service_role
        && context.scoped_claims.is_none()
        && request.intent == DEFAULT_PROMPT_INTENT
        && request.execution_mode == EXECUTION_MODE_APPLY
        && request.thread_kind.is_none()
        && conversation_thread_kind.is_none()
        && request.plan_seed.is_none()
        && request.tool_limits.is_none()
        && request.repo.is_none()
        && request.requested_preview != Some(true)
        && !strict_browser_target
        && !request.prompt_text.trim_start().starts_with('/')
        && !request
            .prompt_text
            .split_whitespace()
            .any(|word| word.starts_with('@'))
        && !has_explicit_agent_mentions(&request.metadata)
        && !metadata_marks_special_dispatch(&request.metadata)
        && request.metadata.get("agentRoutingPreflight").is_none()
        && !decided_team_route
        && crate::group_participation::extract_target_message_id(Some(&request.metadata)).is_none()
}

fn metadata_marks_special_dispatch(metadata: &JsonValue) -> bool {
    let Some(map) = metadata.as_object() else {
        return false;
    };
    if metadata_uses_personal_browser(metadata) || metadata_uses_shared_browser(metadata) {
        return true;
    }
    if [
        "agentThread",
        "agent_thread",
        "automation",
        crate::browser_hand_back::HAND_BACK_KEY,
        "command",
        "goalContinuation",
        "goal_continuation",
        "linkedThreadId",
        "linked_thread_id",
        "multiAgentPlan",
        "multi_agent_plan",
    ]
    .iter()
    .any(|key| map.contains_key(*key))
    {
        return true;
    }
    map.get("controllerDispatch")
        .or_else(|| map.get("controller_dispatch"))
        .and_then(JsonValue::as_object)
        .and_then(|dispatch| {
            let suppress_user_message = dispatch
                .get("suppressUserMessage")
                .or_else(|| dispatch.get("suppress_user_message"))
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            Some(suppress_user_message)
        })
        .unwrap_or(false)
}

fn recorded_dispatch_response(conversation_id: Uuid) -> DispatchPromptResponse {
    DispatchPromptResponse {
        run_id: None,
        run_ids: None,
        prompt_id: None,
        job_id: None,
        job_ids: None,
        status: "recorded".to_string(),
        conversation_id: Some(conversation_id),
    }
}

fn runtime_preference_json(
    runtime_id: Uuid,
    source: Option<&str>,
    updated_at: DateTime<Utc>,
    display_name: Option<&str>,
) -> JsonValue {
    let mut map = JsonMap::new();
    map.insert(
        "runtimeId".to_string(),
        JsonValue::String(runtime_id.to_string()),
    );
    if let Some(source_value) = source {
        map.insert(
            "source".to_string(),
            JsonValue::String(source_value.to_string()),
        );
    }
    map.insert(
        "updatedAt".to_string(),
        JsonValue::String(updated_at.to_rfc3339()),
    );
    if let Some(name) = display_name {
        map.insert(
            "displayName".to_string(),
            JsonValue::String(name.to_string()),
        );
    }
    JsonValue::Object(map)
}

fn merge_runtime_preference(
    metadata: &mut JsonValue,
    runtime_id: Option<Uuid>,
    source: Option<&str>,
    updated_at: Option<DateTime<Utc>>,
    display_name: Option<&str>,
) {
    let runtime_id = match runtime_id {
        Some(value) => value,
        None => return,
    };
    let updated_at_value = updated_at.unwrap_or_else(Utc::now);
    let map = ensure_object(metadata);
    map.insert(
        "runtimePreference".to_string(),
        runtime_preference_json(runtime_id, source, updated_at_value, display_name),
    );
}

fn merge_runtime_preference_option(
    target: &mut Option<JsonValue>,
    runtime_id: Option<Uuid>,
    source: Option<&str>,
    updated_at: Option<DateTime<Utc>>,
    display_name: Option<&str>,
) {
    if runtime_id.is_none() {
        return;
    }
    let mut value = target.take().unwrap_or(JsonValue::Object(JsonMap::new()));
    merge_runtime_preference(&mut value, runtime_id, source, updated_at, display_name);
    *target = Some(value);
}

fn metadata_allows_runtime_spread(metadata: &JsonValue) -> bool {
    let Some(routing) = metadata
        .get("runtimeRouting")
        .or_else(|| metadata.get("runtime_routing"))
        .and_then(JsonValue::as_object)
    else {
        return false;
    };

    if routing
        .get("allowUntargetedAcrossPreferredRuntimes")
        .or_else(|| routing.get("allowRuntimeSpread"))
        .or_else(|| routing.get("allow_runtime_spread"))
        .and_then(JsonValue::as_bool)
        == Some(true)
    {
        return true;
    }

    routing
        .get("strategy")
        .or_else(|| routing.get("mode"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .is_some_and(|value| matches!(value.as_str(), "spread" | "parallel" | "scale_out"))
}

fn metadata_uses_personal_browser(metadata: &JsonValue) -> bool {
    metadata
        .get("browserTransport")
        .or_else(|| metadata.get("browser_transport"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('_', "-"))
        .as_deref()
        == Some("desktop-personal")
}

fn metadata_uses_shared_browser(metadata: &JsonValue) -> bool {
    metadata
        .get("browserTransport")
        .or_else(|| metadata.get("browser_transport"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase().replace('_', "-"))
        .as_deref()
        == Some("shared")
}

fn validate_shared_browser_consent_version(
    metadata: &JsonMap<String, JsonValue>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let mut observed = None;
    for key in ["browserConsentVersion", "browser_consent_version"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        let version = value.as_u64().ok_or_else(|| {
            bad_request(
                "Shared Browser action approvals require a current Studio client; refresh and try again",
            )
        })?;
        if version != SHARED_BROWSER_CONSENT_VERSION || observed.is_some_and(|seen| seen != version)
        {
            return Err(bad_request(
                "Shared Browser action approvals require a current Studio client; refresh and try again",
            ));
        }
        observed = Some(version);
    }
    if observed != Some(SHARED_BROWSER_CONSENT_VERSION) {
        return Err(bad_request(
            "Shared Browser action approvals require a current Studio client; refresh and try again",
        ));
    }
    Ok(())
}

/// The UI-selected CDP target the runtime agent pins the browser job to.
///
/// The runtime fails a Shared Browser job without one only after the run, job
/// and credit exist, and reports its internal error text as the run failure.
/// Current Studio keeps a browser task unsent when no page is targeted, so this
/// refusal reaches an older open tab, a send-queue entry one created, or a
/// target Studio inferred from chat history before the live pages loaded (its
/// id is the page URL). A refresh reloads the live pages. The copy asks for the
/// message to be written again because "Send now" on a failed queue entry
/// resends the same stored request.
fn shared_browser_page_id(
    metadata: &JsonMap<String, JsonValue>,
) -> Result<String, (StatusCode, Json<ApiError>)> {
    let mut observed: Option<&str> = None;
    for key in ["browserPageId", "browser_page_id"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        let page_id = value
            .as_str()
            .map(str::trim)
            .filter(|page_id| is_shared_browser_page_id(page_id))
            .ok_or_else(shared_browser_page_required)?;
        if observed.is_some_and(|seen| seen != page_id) {
            return Err(shared_browser_page_required());
        }
        observed = Some(page_id);
    }
    observed
        .map(str::to_string)
        .ok_or_else(shared_browser_page_required)
}

/// Mirrors the runtime agent's `validate_page_id`: one bounded CDP target id.
fn is_shared_browser_page_id(page_id: &str) -> bool {
    !page_id.is_empty()
        && page_id.len() <= SHARED_BROWSER_MAX_PAGE_ID_BYTES
        && page_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn shared_browser_page_required() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::BAD_REQUEST,
        Json(ApiError::with_details(
            "This browser task has no open page selected, so it was not sent. Refresh Studio, then write the message again.",
            SHARED_BROWSER_PAGE_REQUIRED_CODE,
            json!({}),
        )),
    )
}

fn personal_browser_runtime_id(
    metadata: &JsonValue,
    explicit_runtime_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    if !metadata_uses_personal_browser(metadata) {
        return Ok(None);
    }

    explicit_runtime_id.map(Some).ok_or_else(|| {
        bad_request("Personal Browser requests require an explicit desktop runtimeId")
    })
}

fn shared_browser_runtime_id(
    metadata: &JsonValue,
    explicit_runtime_id: Option<Uuid>,
) -> Result<Option<Uuid>, (StatusCode, Json<ApiError>)> {
    let Some(metadata) = metadata.as_object() else {
        return Ok(None);
    };

    let mut declares_shared_browser = false;
    for key in ["browserTransport", "browser_transport"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        let normalized = value
            .as_str()
            .map(|value| value.trim().to_ascii_lowercase().replace('_', "-"));
        if normalized.as_deref() == Some("shared") {
            declares_shared_browser = true;
        }
    }
    if !declares_shared_browser {
        return Ok(None);
    }

    for key in ["browserTransport", "browser_transport"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        let normalized = value
            .as_str()
            .map(|value| value.trim().to_ascii_lowercase().replace('_', "-"));
        if normalized.as_deref() != Some("shared") {
            return Err(bad_request(
                "Shared Browser requests cannot contain conflicting browser transport metadata",
            ));
        }
    }

    let explicit_runtime_id = explicit_runtime_id
        .ok_or_else(|| bad_request("Shared Browser requests require an explicit runtimeId"))?;

    for key in ["browserRuntimeId", "browser_runtime_id"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        let raw = value
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| bad_request("browserRuntimeId must be a valid UUID"))?;
        let browser_runtime_id = Uuid::parse_str(raw)
            .map_err(|_| bad_request("browserRuntimeId must be a valid UUID"))?;
        if browser_runtime_id != explicit_runtime_id {
            return Err(bad_request(
                "browserRuntimeId must match runtimeId for Shared Browser requests",
            ));
        }
    }

    Ok(Some(explicit_runtime_id))
}

/// `browserCardSites` names the sites of the browser cards a person pressed
/// in the chat (Studio reads them from the chat's own continuations). The
/// runtime starts a Shared Browser run with each one approved on the
/// person's page, as an answered site prompt would leave it, so only that
/// person's own signed-in message may carry it: a service, a runtime or an
/// agent's scoped token never does.
pub(crate) const BROWSER_CARD_SITES_METADATA_KEY: &str = "browserCardSites";

fn strip_browser_card_sites_unless_person(metadata: &mut JsonValue, context: &RequestContext) {
    let person =
        context.user_id.is_some() && !context.is_service_role && context.scoped_claims.is_none();
    if !person {
        if let Some(metadata) = metadata.as_object_mut() {
            metadata.remove(BROWSER_CARD_SITES_METADATA_KEY);
        }
    }
}

fn canonicalize_shared_browser_request(
    request: &mut DispatchPromptNormalized,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let metadata = request
        .metadata
        .as_object_mut()
        .ok_or_else(|| bad_request("Shared Browser metadata must be an object"))?;
    validate_shared_browser_consent_version(metadata)?;
    let page_id = shared_browser_page_id(metadata)?;

    for key in ["writeIntent", "write_intent"] {
        if let Some(value) = metadata.get(key) {
            if parse_runtime_bool(value) != Some(false) {
                return Err(bad_request(
                    "Shared Browser requests cannot modify workspace files",
                ));
            }
        }
    }

    for key in ["writeScope", "write_scope"] {
        if let Some(scope) = metadata.get(key) {
            validate_shared_browser_write_scope(scope)?;
        }
    }

    for key in [
        "agentWriteScopes",
        "agent_write_scopes",
        "writeScopes",
        "write_scopes",
    ] {
        if metadata.get(key).is_some_and(|value| !value.is_null()) {
            return Err(bad_request(
                "Shared Browser requests cannot use per-agent write scopes",
            ));
        }
    }
    if metadata
        .get("agentSelection")
        .and_then(JsonValue::as_object)
        .is_some_and(|selection| {
            ["writeScopes", "write_scopes"]
                .iter()
                .any(|key| selection.get(*key).is_some_and(|value| !value.is_null()))
        })
    {
        return Err(bad_request(
            "Shared Browser requests cannot use per-agent write scopes",
        ));
    }

    validate_shared_browser_runtime_routing(metadata)?;
    if metadata.contains_key("multiAgentPlan") || metadata.contains_key("multi_agent_plan") {
        return Err(bad_request(
            "Shared Browser requests cannot use multi-agent plans",
        ));
    }
    for key in ["agentCollaboration", "agent_collaboration"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        let collaboration = value.as_object().ok_or_else(|| {
            bad_request("Shared Browser agent collaboration metadata must be an object")
        })?;
        for flag in ["requested", "multiAgent", "multi_agent"] {
            if collaboration
                .get(flag)
                .is_some_and(|value| parse_runtime_bool(value) != Some(false))
            {
                return Err(bad_request(
                    "Shared Browser requests cannot use multi-agent planning or fanout",
                ));
            }
        }
        for mode_key in ["mode", "kind"] {
            let Some(value) = collaboration.get(mode_key) else {
                continue;
            };
            if value.is_null() {
                continue;
            }
            let mode = value
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    bad_request(
                        "Shared Browser agent collaboration mode must be a non-empty string",
                    )
                })?
                .to_ascii_lowercase()
                .replace('-', "_");
            if matches!(mode.as_str(), "team_plan" | "multi_agent") {
                return Err(bad_request(
                    "Shared Browser requests cannot use multi-agent planning or fanout",
                ));
            }
        }
    }
    if extract_agent_selection_handles(&JsonValue::Object(metadata.clone())).len() != 1 {
        return Err(bad_request(
            "Shared Browser requests must target exactly one agent",
        ));
    }

    for key in ["runtimeExpectations", "runtime_expectations"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        let expectations = value
            .as_object()
            .ok_or_else(|| bad_request("Shared Browser runtime expectations must be an object"))?;
        validate_shared_browser_expectation(
            expectations,
            &["workspaceFileChanges", "workspace_file_changes"],
            false,
            "Shared Browser requests cannot modify workspace files",
        )?;
        validate_shared_browser_expectation(
            expectations,
            &["commandExecution", "command_execution"],
            false,
            "Shared Browser requests cannot execute shell commands",
        )?;
        validate_shared_browser_expectation(
            expectations,
            &[
                "genericMcpToolExecution",
                "generic_mcp_tool_execution",
                "mcpToolExecution",
                "mcp_tool_execution",
            ],
            false,
            "Shared Browser requests cannot execute generic MCP tools",
        )?;
        validate_shared_browser_expectation(
            expectations,
            &["browserExecution", "browser_execution"],
            true,
            "Shared Browser requests require browser execution",
        )?;
    }

    for alias in [
        "browser_transport",
        "browser_consent_version",
        "browser_runtime_id",
        "browser_page_id",
        "write_intent",
        "write_scope",
        "runtime_expectations",
        "runtime_routing",
        "workspace_mode",
        "agent_collaboration",
    ] {
        metadata.remove(alias);
    }
    // Collaboration routing is not part of the Shared Browser execution
    // contract. Remove it after rejecting every team-planning shape recognized
    // by the runtime so later stages cannot reinterpret the turn as fanout.
    metadata.remove("agentCollaboration");
    metadata.insert(
        "browserTransport".to_string(),
        JsonValue::String("shared".to_string()),
    );
    metadata.insert(
        "browserConsentVersion".to_string(),
        JsonValue::Number(SHARED_BROWSER_CONSENT_VERSION.into()),
    );
    metadata.insert(
        "browserRuntimeId".to_string(),
        JsonValue::String(
            request
                .runtime_id
                .expect("Shared Browser runtime was validated before canonicalization")
                .to_string(),
        ),
    );
    metadata.insert("browserPageId".to_string(), JsonValue::String(page_id));
    metadata.insert("writeIntent".to_string(), JsonValue::Bool(false));
    metadata.insert(
        "writeScope".to_string(),
        json!({ "mode": "read_only", "ownedPaths": [] }),
    );
    metadata.insert(
        "runtimeExpectations".to_string(),
        json!({
            "workspaceFileChanges": false,
            "commandExecution": false,
            "genericMcpToolExecution": false,
            "browserExecution": true,
        }),
    );
    metadata.insert(
        "runtimeRouting".to_string(),
        json!({
            "strategy": "exact",
            "allowUntargetedAcrossPreferredRuntimes": false,
        }),
    );
    metadata.insert(
        "executionMode".to_string(),
        JsonValue::String(WORKSPACE_MODE_SHARED_READ.to_string()),
    );
    metadata.insert(
        "workspaceMode".to_string(),
        JsonValue::String(WORKSPACE_MODE_SHARED_READ.to_string()),
    );
    request.workspace_mode = WORKSPACE_MODE_SHARED_READ.to_string();

    Ok(())
}

fn validate_shared_browser_expectation(
    expectations: &JsonMap<String, JsonValue>,
    keys: &[&str],
    expected: bool,
    error_message: &'static str,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    for key in keys {
        if let Some(value) = expectations.get(*key) {
            if parse_runtime_bool(value) != Some(expected) {
                return Err(bad_request(error_message));
            }
        }
    }
    Ok(())
}

fn validate_shared_browser_write_scope(
    scope: &JsonValue,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if scope.is_null() {
        return Ok(());
    }

    let read_only = match scope {
        JsonValue::String(mode) => {
            matches!(
                mode.trim().to_ascii_lowercase().replace('-', "_").as_str(),
                "read_only" | "readonly"
            )
        }
        JsonValue::Object(scope) if scope.is_empty() => true,
        JsonValue::Object(scope) => {
            let mode = scope
                .get("mode")
                .or_else(|| scope.get("status"))
                .and_then(JsonValue::as_str)
                .map(|mode| mode.trim().to_ascii_lowercase().replace('-', "_"));
            let declares_read_only = matches!(mode.as_deref(), Some("read_only" | "readonly"))
                || scope
                    .get("readOnly")
                    .or_else(|| scope.get("read_only"))
                    .is_some_and(|value| parse_runtime_bool(value) == Some(true));
            let declares_owned_paths = [
                "ownedPaths",
                "owned_paths",
                "paths",
                "pathGlobs",
                "path_globs",
                "ownedPathGlobs",
                "owned_path_globs",
            ]
            .iter()
            .any(|key| {
                scope.get(*key).is_some_and(|value| match value {
                    JsonValue::Null => false,
                    JsonValue::String(value) => !value.trim().is_empty(),
                    JsonValue::Array(values) => !values.is_empty(),
                    _ => true,
                })
            });
            declares_read_only && !declares_owned_paths
        }
        _ => false,
    };

    if !read_only {
        return Err(bad_request(
            "Shared Browser requests require a read-only write scope",
        ));
    }
    Ok(())
}

fn validate_shared_browser_runtime_routing(
    metadata: &JsonMap<String, JsonValue>,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    for key in ["runtimeRouting", "runtime_routing"] {
        let Some(value) = metadata.get(key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        let routing = value
            .as_object()
            .ok_or_else(|| bad_request("Shared Browser runtime routing must be an object"))?;
        for allow_key in [
            "allowUntargetedAcrossPreferredRuntimes",
            "allowRuntimeSpread",
            "allow_runtime_spread",
        ] {
            if let Some(value) = routing.get(allow_key) {
                if parse_runtime_bool(value) != Some(false) {
                    return Err(bad_request(
                        "Shared Browser requests cannot use runtime spread",
                    ));
                }
            }
        }
        for strategy_key in ["strategy", "mode"] {
            if let Some(value) = routing.get(strategy_key) {
                let normalized = value
                    .as_str()
                    .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"));
                if !matches!(
                    normalized.as_deref(),
                    Some("exact" | "reuse" | "pinned" | "single_runtime")
                ) {
                    return Err(bad_request(
                        "Shared Browser requests cannot use runtime spread",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn should_retarget_unavailable_runtime(
    reason: &str,
    strict_browser_runtime_id: Option<Uuid>,
) -> bool {
    matches!(reason, "runtime_not_ready" | "runtime_unavailable")
        && strict_browser_runtime_id.is_none()
}

/// Leave the jobs among `job_ids` that are queued for `runtime_id`, which
/// cannot run them, to any runtime that can. Returns them.
async fn unpin_queued_jobs(
    client: &(impl tokio_postgres::GenericClient + Sync),
    project_id: &Uuid,
    runtime_id: &Uuid,
    job_ids: &[Uuid],
) -> Vec<Uuid> {
    let mut unpinned = Vec::new();
    for job_id in job_ids {
        match client
            .query_opt(
                "update agent_jobs
                 set target_runtime_id = null,
                     updated_at = now()
                 where id = $1
                   and project_id = $2
                   and status = 'queued'
                   and target_runtime_id = $3
                   and engine is null
                 returning id",
                &[job_id, project_id, runtime_id],
            )
            .await
        {
            Ok(Some(row)) => unpinned.push(row.get("id")),
            Ok(None) => {}
            Err(error) => {
                warn!(
                    %project_id,
                    %job_id,
                    %runtime_id,
                    %error,
                    "dispatch prompt failed to unpin queued job runtime target"
                );
            }
        }
    }
    unpinned
}

/// End the selection of a runtime that cannot run the space's jobs, or
/// `user_id`'s own selection of one, and tell the apps.
async fn clear_unavailable_runtime_preference(
    state: &AppState,
    project_id: &Uuid,
    user_id: Option<Uuid>,
) {
    let preference_event = json!({
        "runtimeId": JsonValue::Null,
        "source": "auto_clear_unavailable",
        "updatedAt": Utc::now().to_rfc3339(),
        "displayName": JsonValue::Null,
    });
    if let Some(user_id) = user_id {
        state
            .runtime_preferences
            .clear_private(project_id, &user_id)
            .await;
        publish_controller_event_to_user(
            &state.events,
            "runtime.preference_updated",
            Some(*project_id),
            user_id,
            preference_event,
        );
    } else {
        state.runtime_preferences.clear(project_id).await;
        publish_controller_event(
            &state.events,
            "runtime.preference_updated",
            Some(*project_id),
            None,
            None,
            None,
            preference_event,
        );
    }
}

/// Why the dispatch's runtime `record` cannot run its queued jobs now, as the
/// detail of a `runtime_not_ready` alert, or `None` when it is dispatch-ready:
/// its status is ready or running, its last heartbeat (`candidate`, its row)
/// is at most [`DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS`] old, and it
/// has the agent and origin capabilities.
pub(crate) fn runtime_not_dispatch_ready_detail(
    record: &runtime::RuntimeRecord,
    candidate: Option<&workspace::RuntimeCandidate>,
    now: DateTime<Utc>,
) -> Option<String> {
    let status_viable = matches!(record.status.as_str(), "ready" | "running");
    let candidate_recent_strict = candidate
        .and_then(|candidate| candidate.last_seen_at)
        .is_some_and(|last_seen| {
            now.signed_duration_since(last_seen).num_seconds()
                <= DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS
        });
    if !(status_viable && candidate_recent_strict) {
        let mut detail_parts = Vec::new();
        detail_parts.push(format!("status={}", record.status));
        if let Some(candidate) = candidate {
            let last_seen = candidate
                .last_seen_at
                .map(|value| value.to_rfc3339())
                .unwrap_or_else(|| "unknown".to_string());
            detail_parts.push(format!("lastSeen={}", last_seen));
        }
        return Some(detail_parts.join(", "));
    }
    if !runtime::runtime_supports_agent_and_origin(&record.capabilities) {
        return Some("agent/origin capabilities missing".to_string());
    }
    None
}

/// The runtime a job for `target_runtime_id` is queued pinned to. A platform
/// job (no `credential_id`) for `unpinned_runtime_id`, the dispatch's runtime
/// when [`dispatch_unpins_jobs_from_its_runtime`] says the alert unpins its
/// jobs, is queued unpinned instead, in the dispatch's own transaction: were
/// it committed pinned and unpinned only by the alert after the commit, a
/// restart, a failed runtime read or a heartbeat in between would leave it
/// pinned to a runtime that never leases it. Every other job keeps its
/// target until the alert unpins it, an automation's only when the runtime
/// cannot start.
fn queued_job_runtime_id(
    target_runtime_id: Option<Uuid>,
    credential_id: Option<Uuid>,
    unpinned_runtime_id: Option<Uuid>,
) -> Option<Uuid> {
    if credential_id.is_none()
        && target_runtime_id.is_some()
        && target_runtime_id == unpinned_runtime_id
    {
        None
    } else {
        target_runtime_id
    }
}

/// Whether this dispatch's runtime alert will unpin its queued jobs from its
/// runtime once they are queued, so that another runtime takes them: the
/// runtime has no record (`runtime_record`, `runtime_unavailable`) or is not
/// dispatch-ready ([`runtime_not_dispatch_ready_detail`],
/// `runtime_not_ready`), and the dispatch has no strict browser target
/// ([`should_retarget_unavailable_runtime`]). Read in the dispatch's
/// transaction, as the alert reads it once that commits.
async fn dispatch_unpins_jobs_from_its_runtime(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    runtime_record: Option<&runtime::RuntimeRecord>,
    strict_browser_runtime_id: Option<Uuid>,
) -> Result<bool, (StatusCode, Json<ApiError>)> {
    let reason = match runtime_record {
        Some(record) => {
            let candidate =
                workspace::fetch_runtime_candidate_with_client(transaction, project_id, &record.id)
                    .await?;
            if runtime_not_dispatch_ready_detail(record, candidate.as_ref(), Utc::now()).is_none() {
                return Ok(false);
            }
            "runtime_not_ready"
        }
        None => "runtime_unavailable",
    };
    Ok(should_retarget_unavailable_runtime(
        reason,
        strict_browser_runtime_id,
    ))
}

/// The runtime's live lease generation, read after the dispatch reconnect
/// failed, with what the runtime row says about its health.
struct LiveRuntimeLease {
    lease_id: Uuid,
    status: String,
    requested_at: DateTime<Utc>,
    runtime_status: String,
    runtime_last_seen_at: Option<DateTime<Utc>>,
    runtime_capabilities: JsonValue,
}

impl LiveRuntimeLease {
    /// Whether this generation is a start that can still run the queued job.
    ///
    /// A launching lease counts only inside the launch-timeout window: a
    /// controller replaced mid-launch leaves its lease launching until the
    /// sweep stops it, and nothing re-alerts once that happens. An active
    /// lease counts only when its runtime passes the same readiness check
    /// that sent this prompt to the reconnect, so a registered runtime whose
    /// heartbeat stopped is not mistaken for one that is coming up.
    fn is_live_start(&self, now: DateTime<Utc>) -> bool {
        match self.status.as_str() {
            "launching" => {
                now.signed_duration_since(self.requested_at).num_seconds()
                    <= runtime::REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS
            }
            "active" => {
                matches!(self.runtime_status.as_str(), "ready" | "running")
                    && self.runtime_last_seen_at.is_some_and(|last_seen| {
                        now.signed_duration_since(last_seen).num_seconds()
                            <= DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS
                    })
                    && runtime::runtime_supports_agent_and_origin(&self.runtime_capabilities)
            }
            _ => false,
        }
    }

    /// Whether the runtime counts as up or starting while this is its lease,
    /// for the jobs its pick keeps from the space's other runtimes
    /// (`runtime::picked_runtime_holds_unpinned_jobs`).
    fn reads_as_live(&self) -> bool {
        !matches!(self.status.as_str(), "failed" | "cleanup_pending")
    }
}

/// A read error counts as nothing starting, so the alert stays terminal
/// rather than hiding a real failure.
async fn load_live_runtime_lease(
    client: &tokio_postgres::Client,
    runtime_id: &Uuid,
) -> Option<LiveRuntimeLease> {
    match client
        .query_opt(
            "select rl.id, rl.status, rl.requested_at,
                    r.status as runtime_status, r.last_seen_at, r.capabilities
             from runtimes r
             join runtime_leases rl on rl.id = r.active_lease_id
             where r.id = $1
               and rl.released_at is null",
            &[runtime_id],
        )
        .await
    {
        Ok(row) => row.map(|row| LiveRuntimeLease {
            lease_id: row.get("id"),
            status: row.get("status"),
            requested_at: row.get("requested_at"),
            runtime_status: row.get("runtime_status"),
            runtime_last_seen_at: row.get("last_seen_at"),
            runtime_capabilities: row.get("capabilities"),
        }),
        Err(error) => {
            warn!(
                runtime_id = %runtime_id,
                %error,
                "dispatch prompt could not read the runtime lease after a failed reconnect"
            );
            None
        }
    }
}

/// Classify a reconnect the dispatch could not complete.
///
/// The code lets the studio tell a start that failed from one the team's
/// machine limit refused, which is a wait, not a failure. A limit refusal
/// therefore keeps the failed status the studio reads as that wait.
///
/// The reconnect can also lose to another start of the same runtime. The
/// studio's own ensure, for example, holds the runtime row through its
/// provider call, and this duplicate attempt then errors while that launch
/// is still in flight. The queued job is unpinned by now, or an automation's
/// and pinned to this runtime, so it runs once that start registers. While
/// the runtime's live lease is such a start (see
/// [`LiveRuntimeLease::is_live_start`]), the refusal is recorded as a start in
/// progress, so no terminal "Workspace startup failed" message is written,
/// whatever the error's status or code. The record names that lease so a
/// later failure of the start can be matched to this prompt. The error and
/// its code stay in the metadata. A failed lease is not starting anything,
/// and it stays terminal like a runtime with no live lease.
///
/// A reconnect that arrives while another stop, such as the idle sweep, is
/// releasing the runtime usually does not end up here. Its stale-generation
/// cleanup releases the same lease again, queued behind that stop's release,
/// and whichever of the two stops finalizes the lease, the cleanup then
/// launches the next lease itself and records "requested". It still ends up
/// here when that other stop removed the runtime, when the runtime could not
/// be re-read after the refusal, and for a forced handoff (`forceNewLease`),
/// whose own stop is refused with a 409 when the other stop finalizes first.
/// A cleanup_pending lease seen here means some stop's provider release is
/// still outstanding. That is usually the reconnect's own release that failed
/// or timed out, but it can be a person's Stop that quarantined the lease
/// before the reconnect allocated. Nothing on the server relaunches the
/// runtime for the queued job in any of these cases, so they stay terminal
/// on purpose.
///
/// The live lease can instead be the reconnect's own: the launch path can
/// fail after it committed this reconnect's launching lease, for example on
/// a missing token signing key, and nothing marks that lease failed. The
/// ensure error names the lease it committed, and that lease never counts as
/// another start.
fn dispatch_reconnect_failure_metadata(
    runtime_id: &Uuid,
    error: &ApiError,
    live_lease: Option<&LiveRuntimeLease>,
    now: DateTime<Utc>,
) -> JsonValue {
    let limit_refusal = error.code.as_deref() == Some(runtime::RUNTIME_LIMIT_REACHED_CODE);
    let own_lease_id = runtime::ensure_error_committed_lease_id(error);
    let other_start = live_lease.filter(|lease| {
        !limit_refusal && Some(lease.lease_id) != own_lease_id && lease.is_live_start(now)
    });
    match other_start {
        Some(lease) => json!({
            "status": "starting",
            "runtimeId": runtime_id.to_string(),
            "leaseId": lease.lease_id.to_string(),
            "error": error.message,
            "code": error.code,
        }),
        None => json!({
            "status": "failed",
            "runtimeId": runtime_id.to_string(),
            "error": error.message,
            "code": error.code,
        }),
    }
}

fn should_persist_runtime_alert_conversation_message(
    reason: &str,
    detail: Option<&str>,
    reconnect: Option<&JsonValue>,
) -> bool {
    if reason != "runtime_not_ready" {
        return true;
    }

    let reconnect_status = reconnect
        .and_then(JsonValue::as_object)
        .and_then(|value| value.get("status"))
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    if matches!(
        reconnect_status.as_deref(),
        Some("requested" | "starting" | "launching" | "provisioning" | "pending")
    ) {
        return false;
    }
    if reconnect_status.as_deref() == Some("failed") {
        return true;
    }

    let runtime_status = detail.and_then(|value| {
        value.split(',').find_map(|part| {
            part.trim()
                .strip_prefix("status=")
                .map(|status| status.trim().to_ascii_lowercase())
        })
    });
    !matches!(
        runtime_status.as_deref(),
        Some("requested" | "starting" | "launching" | "provisioning" | "pending")
    )
}

/// A reconnect refused by the team's hosted runtime limit is a wait, not a
/// failed startup: the queued request sends by itself once one of the team's
/// runtimes stops. The Studio already words it this way from the reconnect
/// code, but the stored content is what the CLI and the conversation history
/// read, so it has to say the same thing. The agent's leased history leaves
/// these dispatch alerts out (`should_include_message_in_agent_history`): the
/// jobs they held back run only once a runtime leases them, so the alert is
/// stale by the time an agent could read it. A scheduled run's launch failure
/// is not one of them and stays.
///
/// A request that another runtime runs (`runs_instead`) waits for nothing and
/// did not fail, whatever kept its own runtime from starting.
fn runtime_alert_message(
    reason: &str,
    terminal_alert: bool,
    reconnect: Option<&JsonValue>,
    runs_instead: Option<runtime::RunsInstead>,
) -> &'static str {
    if let Some(instead) = runs_instead {
        return instead.notice();
    }
    let limit_wait = reason == "runtime_not_ready"
        && reconnect
            .and_then(|value| value.get("code"))
            .and_then(JsonValue::as_str)
            == Some("runtime_limit_reached");
    if limit_wait {
        return RUNTIME_LIMIT_WAIT_MESSAGE;
    }
    runtime_alert_fallback_message(reason, terminal_alert)
}

/// Word for word what the Studio shows for it (`controllerConversationNotice.ts`).
/// It does not name a count: plans allow different numbers of hosted
/// machines, and the refusal's counts are only in its prose, so a number here
/// would be wrong for every plan but one. Nor does it say where the busy
/// machines are: the one holding the slot can be in this same space, such as
/// its standard runtime while its Webdev runtime waits to start.
const RUNTIME_LIMIT_WAIT_MESSAGE: &str = "Waiting for a free hosted machine. All of this team\u{2019}s hosted machines are in use; stop one in Machines and this request will send.";

/// These sentences name the surface the reader can actually reach. They used to
/// say "the Runtime button by the composer"; that button's only renderer lost
/// its last importer and has since been deleted, so the copy was pointing at a
/// control that no longer exists. Machines is where runtimes live now.
/// The Studio rewords these notices from their metadata in
/// `controllerConversationNotice.ts` and renders an "Open Machines" action
/// beside them, but the CLI and the conversation history show the text stored
/// here, so each says word for word what the Studio shows; keep the two in
/// step. The Studio still reads a notice's stored text when its metadata has no
/// status (`isRecoverableRuntimeStartAlert`), and takes "connecting", "is
/// starting", "still starting" or "has not connected yet" there for a start in
/// progress, so a terminal sentence must not use them.
fn runtime_alert_fallback_message(reason: &str, terminal_alert: bool) -> &'static str {
    match reason {
        "runtime_not_ready" if terminal_alert => {
            "Workspace startup failed. Open Machines to reconnect this space's machine."
        }
        "runtime_not_ready" => {
            "Starting the workspace. Your queued request will continue automatically."
        }
        "runtime_unavailable" => {
            "No machine is connected to this space. Open Machines to start one."
        }
        "runtime_inspection_failed" => {
            "Instafy couldn't check this space's machine. Open Machines to inspect or reconnect it."
        }
        _ => {
            "Instafy couldn't reach this space's machine. Open Machines to inspect or reconnect it."
        }
    }
}

pub(crate) fn build_runtime_alert_conversation_metadata(
    details: JsonValue,
    primary_agent_metadata: Option<JsonValue>,
) -> JsonValue {
    json!({
        "source": "controller",
        "kind": "runtime_alert",
        "details": details,
        "agent": primary_agent_metadata,
    })
}

/// Whether a runtime's row says that it can run a queued job now, by the rule
/// of [`runtime_not_dispatch_ready_detail`].
pub(crate) fn runtime_is_dispatch_ready(
    status: &str,
    last_seen_at: Option<DateTime<Utc>>,
    capabilities: &JsonValue,
) -> bool {
    let seen_recently = last_seen_at
        .map(|last_seen| {
            Utc::now().signed_duration_since(last_seen).num_seconds()
                <= DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS
        })
        .unwrap_or(false);
    matches!(status, "ready" | "running")
        && seen_recently
        && runtime::runtime_supports_agent_and_origin(capabilities)
}

fn shared_browser_runtime_is_dispatchable(
    status: &str,
    last_seen_at: Option<DateTime<Utc>>,
    capabilities: &JsonValue,
) -> bool {
    runtime_is_dispatch_ready(status, last_seen_at, capabilities)
        && runtime::runtime_supports_shared_browser_agent_consent(capabilities)
}

const SHARED_BROWSER_HOST_POLICY_OFF_MESSAGE: &str = "Instafy's browser on this space's machine is turned off for this space; this request was not sent to another runtime.";

/// Shared Browser work may go to a browser host only while the hosted browser
/// policy covers its space. Any stored `browserHost` counts, whatever its
/// generation, so a value left from an earlier lease cannot pass this gate.
fn shared_browser_host_dispatch_is_allowed(
    state: &AppState,
    project_id: &Uuid,
    provider: &str,
    capabilities: &JsonValue,
) -> bool {
    !runtime::runtime_holds_browser_host_capability(provider, capabilities)
        || state.config.hosted_browser_host.allows_project(project_id)
}

async fn ensure_shared_browser_runtime_dispatchable(
    state: &AppState,
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    runtime_id: &Uuid,
) -> Result<runtime::RuntimeRecord, (StatusCode, Json<ApiError>)> {
    let row = transaction
        .query_typed_opt(
            "select id, project_id, provider, status, idle_ttl_seconds,
                    last_seen_at, capabilities, display_name, active_lease_id
             from runtimes
             where project_id = $1 and id = $2
             for share",
            typed![project_id, runtime_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to validate Shared Browser runtime: {error}"
            ))
        })?;

    let Some(row) = row else {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "Shared Browser runtime is not connected to this project. Reconnect the browser runtime and try again.",
            )),
        ));
    };

    let provider: String = row.get("provider");
    let capabilities: JsonValue = row.get("capabilities");
    if !crate::provider_identifiers::is_trusted_instafy_cloud_provider_id(&provider)
        || runtime::runtime_is_private_self_hosted(state, &provider, &capabilities)
    {
        return Err(forbidden(
            "Shared Browser is available only on managed Instafy Cloud runtimes",
        ));
    }

    let status: String = row.get("status");
    let last_seen_at: Option<DateTime<Utc>> = row.get("last_seen_at");
    if !shared_browser_runtime_is_dispatchable(&status, last_seen_at, &capabilities) {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "Shared Browser runtime is unavailable or predates action approvals. Reconnect it and try again; this request was not sent to another runtime.",
            )),
        ));
    }
    // Registration does not read the policy: a space's own machine keeps its
    // stored browser-host consent until a reuse with the policy off drops the
    // lease's attestation, or until its next lease. This check is what
    // enforces the policy, so turning it off stops new browser turns to the
    // machine at once. Legacy webdev sessions keep their consent.
    if !shared_browser_host_dispatch_is_allowed(state, project_id, &provider, &capabilities) {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(SHARED_BROWSER_HOST_POLICY_OFF_MESSAGE)),
        ));
    }

    Ok(runtime::RuntimeRecord {
        id: row.get("id"),
        project_id: row.get("project_id"),
        provider,
        status,
        idle_ttl_seconds: row.get("idle_ttl_seconds"),
        capabilities,
        display_name: row.get("display_name"),
        active_lease_id: row.get("active_lease_id"),
    })
}

async fn ensure_personal_browser_runtime_dispatchable(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    runtime_id: &Uuid,
    requesting_user_id: Option<Uuid>,
) -> Result<runtime::RuntimeRecord, (StatusCode, Json<ApiError>)> {
    let requesting_user_id = requesting_user_id
        .ok_or_else(|| unauthorized("Personal Browser requests require an authenticated user"))?;
    let row = transaction
        .query_typed_opt(
            "select id, project_id, provider, status, idle_ttl_seconds,
                    last_seen_at, capabilities, display_name, active_lease_id
             from runtimes
             where project_id = $1 and id = $2
             for share",
            typed![project_id, runtime_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to validate Personal Browser desktop runtime: {error}"
            ))
        })?;

    let Some(row) = row else {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "Personal Browser agent is not connected to this project. Resume agent control and try again.",
            )),
        ));
    };

    let provider: String = row.get("provider");
    let status: String = row.get("status");
    let last_seen_at: Option<DateTime<Utc>> = row.get("last_seen_at");
    let capabilities: JsonValue = row.get("capabilities");
    let attested_owner = personal_browser_owner_user_id(&capabilities);
    if provider.trim().to_ascii_lowercase().replace('_', "-") != "self-hosted"
        || attested_owner != Some(requesting_user_id)
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(ApiError::new(
                "Personal Browser runtime is not available to the current user.",
            )),
        ));
    }
    let seen_recently = last_seen_at
        .map(|last_seen| {
            Utc::now().signed_duration_since(last_seen).num_seconds()
                <= DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS
        })
        .unwrap_or(false);
    let dispatchable = matches!(status.as_str(), "ready" | "running")
        && seen_recently
        && runtime::runtime_supports_agent_and_origin(&capabilities);

    if !dispatchable {
        return Err((
            StatusCode::CONFLICT,
            Json(ApiError::new(
                "Personal Browser agent is unavailable. Resume agent control and try again; this request was not sent to a shared runtime.",
            )),
        ));
    }

    Ok(runtime::RuntimeRecord {
        id: row.get("id"),
        project_id: row.get("project_id"),
        provider,
        status,
        idle_ttl_seconds: row.get("idle_ttl_seconds"),
        capabilities,
        display_name: row.get("display_name"),
        active_lease_id: row.get("active_lease_id"),
    })
}

fn personal_browser_owner_user_id(capabilities: &JsonValue) -> Option<Uuid> {
    let capability = capabilities
        .get("personalBrowser")
        .or_else(|| capabilities.get("personal_browser"))?;
    if capability.get("enabled").and_then(JsonValue::as_bool) != Some(true) {
        return None;
    }
    capability
        .get("ownerUserId")
        .or_else(|| capability.get("owner_user_id"))
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value.trim()).ok())
}

fn personal_browser_target_owner_is_authorized(
    capabilities: &JsonValue,
    requesting_user_id: Option<Uuid>,
    personal_browser_job: bool,
) -> bool {
    let has_personal_browser_capability = capabilities.get("personalBrowser").is_some()
        || capabilities.get("personal_browser").is_some();
    if !has_personal_browser_capability {
        return true;
    }
    if !personal_browser_job {
        return false;
    }
    personal_browser_owner_user_id(capabilities)
        .is_some_and(|owner| requesting_user_id == Some(owner))
}

pub(crate) async fn ensure_runtime_target_owner(
    state: &AppState,
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    runtime_id: Option<Uuid>,
    requesting_user_id: Option<Uuid>,
    is_service_role: bool,
    personal_browser_job: bool,
) -> Result<Option<String>, (StatusCode, Json<ApiError>)> {
    let Some(runtime_id) = runtime_id else {
        return Ok(None);
    };
    let row = transaction
        .query_typed_opt(
            "select provider, capabilities
             from runtimes
             where project_id = $1 and id = $2
             for share",
            typed![project_id, &runtime_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to validate Personal Browser runtime target owner: {error}"
            ))
        })?;
    let Some(row) = row else {
        return Ok(None);
    };
    let provider: String = row.get("provider");
    let capabilities: JsonValue = row.get("capabilities");
    runtime::ensure_self_hosted_runtime_access(
        state,
        &provider,
        &capabilities,
        requesting_user_id,
        is_service_role,
    )?;
    if !personal_browser_target_owner_is_authorized(
        &capabilities,
        requesting_user_id,
        personal_browser_job,
    ) {
        return Err(forbidden(
            "Personal Browser runtime is not available to the current user",
        ));
    }
    Ok(Some(provider))
}

fn target_runtime_for_agent_job(
    metadata: &JsonValue,
    target_runtime_id: Option<Uuid>,
    preferred_runtime_id: Option<Uuid>,
) -> Option<Uuid> {
    if metadata_uses_personal_browser(metadata) || metadata_uses_shared_browser(metadata) {
        // The explicit per-send runtime wins over both an agent's configured
        // runtime and spread metadata. Returning None here is intentional when
        // called with invalid input: it must not fall back to another worker.
        preferred_runtime_id
    } else if metadata_allows_runtime_spread(metadata) {
        None
    } else {
        target_runtime_id.or(preferred_runtime_id)
    }
}

async fn build_managed_ai_reserve_trace(
    transaction: &Transaction<'_>,
    org_id: &Uuid,
    project_id: &Uuid,
    prompt_id: &Uuid,
    reserve_units: i32,
) -> Result<JsonValue, (StatusCode, Json<ApiError>)> {
    let idempotency_key = format!("managed-ai-prompt:{prompt_id}");
    let reserve = credits::load_credit_ledger_reference_by_idempotency_key(
        transaction,
        org_id,
        project_id,
        &idempotency_key,
    )
    .await?;

    Ok(json!({
        "promptId": prompt_id,
        "reserve": reserve.map(|value| json!(value)).unwrap_or_else(|| json!({
            "ledgerId": JsonValue::Null,
            "idempotencyKey": idempotency_key,
            "reason": "managed_ai_prompt",
            "delta": -(reserve_units.abs()),
        }))
    }))
}

pub(crate) async fn persist_run_job_identity(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    run_id: &Uuid,
    job_id: &Uuid,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let updated = transaction
        .execute_typed(
            "update runs
             set metadata =
                 (case
                    when jsonb_typeof(metadata) = 'object' then metadata
                    else '{}'::jsonb
                  end)
                 || jsonb_build_object('jobId', $3::uuid)
             where id = $1
               and project_id = $2",
            typed![run_id, project_id, job_id],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to persist authoritative agent job identity onto run: {error}"
            ))
        })?;

    if updated != 1 {
        return Err(internal_error(
            "failed to persist authoritative agent job identity: run not found in project",
        ));
    }

    Ok(())
}

pub(crate) async fn persist_run_managed_ai_credit_metadata(
    transaction: &Transaction<'_>,
    run_ids: &[Uuid],
    managed_ai_credit: &JsonValue,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if run_ids.is_empty() {
        return Ok(());
    }

    for run_id in run_ids {
        let row = transaction
            .query_typed_opt(
                "select metadata from runs where id = $1 for no key update",
                typed![run_id],
            )
            .await
            .inspect_err(crate::errors::note_sql_state)
            .map_err(|error| {
                internal_error(format!(
                    "failed to load run metadata for managed AI credit trace: {error}"
                ))
            })?;

        let Some(row) = row else {
            continue;
        };

        let existing = row
            .get::<_, Option<PgJson<JsonValue>>>("metadata")
            .map(|json| json.0);
        let merged = merge_run_managed_ai_credit_metadata(existing.as_ref(), managed_ai_credit);
        let merged_param = PgJson(&merged);
        transaction
            .execute_typed(
                "update runs set metadata = $2::jsonb where id = $1",
                typed![run_id, &merged_param],
            )
            .await
            .inspect_err(crate::errors::note_sql_state)
            .map_err(|error| {
                internal_error(format!(
                    "failed to persist managed AI credit trace onto run: {error}"
                ))
            })?;
    }

    Ok(())
}

fn merge_run_managed_ai_credit_metadata(
    existing: Option<&JsonValue>,
    managed_ai_credit: &JsonValue,
) -> JsonValue {
    let mut root = match existing.cloned() {
        Some(JsonValue::Object(map)) => map,
        _ => JsonMap::new(),
    };

    let merged_credit = match (root.remove("managedAiCredit"), managed_ai_credit.clone()) {
        (Some(JsonValue::Object(mut existing_map)), JsonValue::Object(incoming_map)) => {
            for (key, value) in incoming_map {
                existing_map.insert(key, value);
            }
            JsonValue::Object(existing_map)
        }
        (_, incoming) => incoming,
    };

    root.insert("managedAiCredit".to_string(), merged_credit);
    JsonValue::Object(root)
}

/// The `aiAccessMode` of a dispatch that is not a lane turn: `managed` for
/// Instafy AI, `byoc` for the person's own credential.
fn ai_access_mode(managed_ai_access: bool) -> &'static str {
    if managed_ai_access {
        "managed"
    } else {
        "byoc"
    }
}

/// The run ids of `agent_runs` whose target has no credential of its own
/// (the platform lane), then those whose target has one.
fn split_run_ids_by_credential(agent_runs: &[(Uuid, AgentTarget)]) -> (Vec<Uuid>, Vec<Uuid>) {
    let mut platform_run_ids = Vec::new();
    let mut own_credential_run_ids = Vec::new();
    for (run_id, target) in agent_runs {
        // A Claude Code agent's run is neither: it bills nothing of Instafy's
        // or of a credential's account (crate::claude_code_lane).
        if target.claude_code {
            continue;
        }
        if target.credential_id.is_none() {
            platform_run_ids.push(*run_id);
        } else {
            own_credential_run_ids.push(*run_id);
        }
    }
    (platform_run_ids, own_credential_run_ids)
}

/// What dispatch stamps on its shared metadata for its managed targets once
/// any target answers on Instafy AI: the reserve's labels, amounts and ledger
/// trace, and an ambient evaluation's deferral of the flat burn. A dispatch
/// with no managed target stamps none of them.
const MANAGED_AI_TARGET_METADATA_KEYS: [&str; 8] = [
    "managedAiLabel",
    "managedAiProvider",
    "managedAiModelLabel",
    "managedAiCreditBurnAmount",
    "managedAiDailyPromptLimit",
    "managedAiDailyPromptsUsedBeforeBurn",
    "managedAiBillingDeferred",
    "managedAiCredit",
];

/// Stamps the job of a target that answers on its own credential, whatever
/// its dispatch's other targets answer on: `byoc`, unused, and none of the
/// managed targets' markers, as a dispatch with no managed target leaves it.
/// An ambient evaluation's job keeps the deferral flag, cleared: it has no
/// flat managed burn to defer.
fn stamp_own_credential_job_metadata(metadata: &mut JsonValue, ambient_evaluation: bool) {
    let map = ensure_object(metadata);
    for key in MANAGED_AI_TARGET_METADATA_KEYS {
        map.remove(key);
    }
    map.insert(
        "aiAccessMode".to_string(),
        JsonValue::String(ai_access_mode(false).to_string()),
    );
    map.insert("managedAiUsed".to_string(), JsonValue::Bool(false));
    if ambient_evaluation {
        map.insert(
            "managedAiBillingDeferred".to_string(),
            JsonValue::Bool(false),
        );
    }
}

pub(crate) async fn persist_run_ai_access_metadata(
    transaction: &Transaction<'_>,
    run_ids: &[Uuid],
    managed_ai_access: bool,
    managed_ai_used: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    persist_run_ai_access_mode(
        transaction,
        run_ids,
        ai_access_mode(managed_ai_access),
        managed_ai_used,
    )
    .await
}

/// Records `mode` as the authoritative `aiAccessMode` of `run_ids`
/// (`managed`, `byoc` or `claude-code`), with `managed_ai_used`.
pub(crate) async fn persist_run_ai_access_mode(
    transaction: &Transaction<'_>,
    run_ids: &[Uuid],
    mode: &str,
    managed_ai_used: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if run_ids.is_empty() {
        return Ok(());
    }

    for run_id in run_ids {
        let row = transaction
            .query_typed_opt(
                "select metadata from runs where id = $1 for no key update",
                typed![run_id],
            )
            .await
            .inspect_err(crate::errors::note_sql_state)
            .map_err(|error| {
                internal_error(format!(
                    "failed to load run metadata for AI access audit: {error}"
                ))
            })?;

        let Some(row) = row else {
            continue;
        };
        let existing = row
            .get::<_, Option<PgJson<JsonValue>>>("metadata")
            .map(|json| json.0);
        let merged = merge_ai_access_metadata(existing.as_ref(), mode, managed_ai_used);
        let merged_param = PgJson(&merged);
        transaction
            .execute_typed(
                "update runs set metadata = $2::jsonb where id = $1",
                typed![run_id, &merged_param],
            )
            .await
            .inspect_err(crate::errors::note_sql_state)
            .map_err(|error| {
                internal_error(format!("failed to persist run AI access audit: {error}"))
            })?;
    }

    Ok(())
}

pub(crate) async fn persist_prompt_ai_access_metadata(
    transaction: &Transaction<'_>,
    prompt_id: &Uuid,
    managed_ai_access: bool,
    managed_ai_used: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    persist_prompt_ai_access_mode(
        transaction,
        prompt_id,
        ai_access_mode(managed_ai_access),
        managed_ai_used,
    )
    .await
}

/// Records `mode` as the authoritative `aiAccessMode` of `prompt_id`
/// (`managed`, `byoc` or `claude-code`), with `managed_ai_used`.
pub(crate) async fn persist_prompt_ai_access_mode(
    transaction: &Transaction<'_>,
    prompt_id: &Uuid,
    mode: &str,
    managed_ai_used: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let row = transaction
        .query_typed_opt(
            "select metadata from prompts where id = $1 for no key update",
            typed![prompt_id],
        )
        .await
        .inspect_err(crate::errors::note_sql_state)
        .map_err(|error| {
            internal_error(format!(
                "failed to load prompt metadata for AI access audit: {error}"
            ))
        })?;

    let Some(row) = row else {
        return Ok(());
    };
    let existing = row
        .get::<_, Option<PgJson<JsonValue>>>("metadata")
        .map(|json| json.0);
    let merged = merge_ai_access_metadata(existing.as_ref(), mode, managed_ai_used);
    let merged_param = PgJson(&merged);
    transaction
        .execute_typed(
            "update prompts set metadata = $2::jsonb where id = $1",
            typed![prompt_id, &merged_param],
        )
        .await
        .inspect_err(crate::errors::note_sql_state)
        .map_err(|error| {
            internal_error(format!("failed to persist prompt AI access audit: {error}"))
        })?;

    Ok(())
}

fn merge_ai_access_metadata(
    existing: Option<&JsonValue>,
    mode: &str,
    managed_ai_used: bool,
) -> JsonValue {
    let mut root = match existing.cloned() {
        Some(JsonValue::Object(map)) => map,
        _ => JsonMap::new(),
    };
    root.insert(
        "aiAccessMode".to_string(),
        JsonValue::String(mode.to_string()),
    );
    root.insert(
        "managedAiUsed".to_string(),
        JsonValue::Bool(managed_ai_used),
    );
    JsonValue::Object(root)
}

pub(crate) async fn persist_run_runtime_alert_metadata(
    client: &mut tokio_postgres::Client,
    project_id: &Uuid,
    run_ids: &[Uuid],
    alert: &JsonValue,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    if run_ids.is_empty() {
        return Ok(());
    }

    let transaction = client.transaction().await.map_err(|error| {
        internal_error(format!(
            "failed to start runtime alert transaction: {error}"
        ))
    })?;

    for run_id in run_ids {
        let row = transaction
            .query_opt(
                "select metadata
                 from runs
                 where id = $1 and project_id = $2
                 for update",
                &[run_id, project_id],
            )
            .await
            .map_err(|error| {
                internal_error(format!(
                    "failed to load run metadata for runtime alert: {error}"
                ))
            })?;

        let Some(row) = row else {
            continue;
        };

        let existing = row
            .get::<_, Option<PgJson<JsonValue>>>("metadata")
            .map(|json| json.0);
        let merged = merge_run_runtime_alert_metadata(existing.as_ref(), alert);
        let merged_param = PgJson(&merged);
        transaction
            .execute(
                "update runs set metadata = $3::jsonb where id = $1 and project_id = $2",
                &[run_id, project_id, &merged_param],
            )
            .await
            .map_err(|error| {
                internal_error(format!("failed to persist runtime alert metadata: {error}"))
            })?;
    }

    transaction.commit().await.map_err(|error| {
        internal_error(format!("failed to commit runtime alert metadata: {error}"))
    })?;

    Ok(())
}

fn merge_run_runtime_alert_metadata(existing: Option<&JsonValue>, alert: &JsonValue) -> JsonValue {
    let mut root = match existing.cloned() {
        Some(JsonValue::Object(map)) => map,
        _ => JsonMap::new(),
    };
    root.insert("runtimeAlert".to_string(), alert.clone());
    JsonValue::Object(root)
}

/// Restore execution-engine state only within the same controller-selected
/// connection. `provider.id` names the engine (for example `codex-embedded`),
/// not the credential's upstream provider (`openai`, `gemini`, ...).
/// Agent targets have already passed credential ownership checks at dispatch.
/// The tests' shorthand for [`load_provider_conversation_state_for_job`] with no
/// source job.
#[cfg(test)]
pub(crate) async fn load_previous_provider_conversation_state(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    conversation_id: &Uuid,
    credential_id: Option<&Uuid>,
    agent_id: Option<&Uuid>,
    agent_handle: Option<&str>,
) -> Result<Option<JsonValue>, (StatusCode, Json<ApiError>)> {
    load_provider_conversation_state_for_job(
        transaction,
        project_id,
        conversation_id,
        credential_id,
        agent_id,
        agent_handle,
        None,
    )
    .await
}

/// A human-answer continuation binds history to its exact source job. If that
/// job has no saved provider state, use its explicit continuation note; never
/// adopt a newer, unrelated assignment using the same agent profile.
pub(crate) async fn load_provider_conversation_state_for_job(
    transaction: &Transaction<'_>,
    project_id: &Uuid,
    conversation_id: &Uuid,
    credential_id: Option<&Uuid>,
    agent_id: Option<&Uuid>,
    agent_handle: Option<&str>,
    source_job_id: Option<&Uuid>,
) -> Result<Option<JsonValue>, (StatusCode, Json<ApiError>)> {
    let normalized_handle = agent_handle
        .map(|value| value.trim().trim_start_matches('@').to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    // A deleted BYOC credential also leaves a NULL job credential, so only
    // the immutable platform job record can prove the historical managed lane.
    // Filter agent scope before LIMIT: busy siblings must not hide this agent's
    // latest state. A present stable ID takes precedence over a reused handle.
    let row = transaction
        .query_opt(
            // After a private comparison, replay the visible chat on the next
            // turn. Neither isolated reader thread contains the final answer.
            "select case when r.metadata #> '{parallelDecision,evidence}' = 'true'::jsonb
                         then null else j.proxy_metadata->'conversation' end as conversation_state
             from runs r
             join agent_jobs j on j.run_id = r.id
               and j.project_id = r.project_id
               and j.conversation_id = r.conversation_id
             where r.project_id = $1 and r.conversation_id = $2
               and ($6::uuid is null or j.id=$6)
               -- Each engine resumes only its own state: a local-engine
               -- turn's is claude_code_lane::load_session's.
               and j.engine is null
               and (r.metadata #> '{parallelDecision,evidence}' = 'true'::jsonb
                    or (j.proxy_metadata->'conversation' is not null
                        and j.proxy_metadata->'conversation' <> 'null'::jsonb))
               and (r.metadata->>'jobId' is null
                    or r.metadata->>'jobId' = j.id::text)
               and (j.credential_id = $3::uuid
                    or ($3::uuid is null and j.credential_id is null
                        and exists (
                            select 1 from ai_usage_jobs u
                            where u.job_id = j.id
                              and u.project_id = j.project_id
                              and u.run_id = j.run_id
                        )))
               and case
                   when $4::uuid is not null and r.metadata #>> '{agent,id}' is not null
                       then r.metadata #>> '{agent,id}' = $4::text
                   when $5::text is not null
                       then lower(ltrim(btrim(r.metadata #>> '{agent,handle}'), '@')) = $5
                   else $4::uuid is null
               end
             order by r.created_at desc, r.id desc, j.id desc
             limit 1",
            &[
                project_id,
                conversation_id,
                &credential_id,
                &agent_id,
                &normalized_handle,
                &source_job_id,
            ],
        )
        .await
        .map_err(|error| {
            internal_error(format!(
                "failed to load provider conversation state: {error}"
            ))
        })?;

    Ok(row.and_then(|row| row.get::<_, Option<JsonValue>>("conversation_state")))
}

fn normalize_repo(repo: Option<DispatchPromptRepo>) -> Option<DispatchPromptRepoNormalized> {
    let repo = repo?;
    let trim_string = |input: Option<String>| -> Option<String> {
        input
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };

    let normalized = DispatchPromptRepoNormalized {
        owner: trim_string(repo.owner),
        name: trim_string(repo.name),
        installation_id: repo.installation_id,
        default_branch: trim_string(repo.default_branch),
        working_branch: trim_string(repo.working_branch),
    };

    if normalized.owner.is_none()
        && normalized.name.is_none()
        && normalized.installation_id.is_none()
        && normalized.default_branch.is_none()
        && normalized.working_branch.is_none()
    {
        return None;
    }

    Some(normalized)
}

/// The type of a project dispatch bootstraps. Only the service role gets that
/// far (`ensure_project_record_for_dispatch`), so only it may name one in
/// `metadata.project_type`, and only a type the row can store; otherwise a
/// user's project is a customer space and a userless one a sandbox.
fn bootstrap_project_type(metadata: &JsonValue, context: &RequestContext) -> &'static str {
    let named = metadata
        .get("project_type")
        .and_then(JsonValue::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    match named.as_deref() {
        Some("sandbox") => "sandbox",
        Some("customer") => "customer",
        _ if context.user_id.is_some() => "customer",
        _ => "sandbox",
    }
}

async fn ensure_project_record_for_dispatch(
    transaction: &Transaction<'_>,
    config: &AppConfig,
    request: &DispatchPromptNormalized,
    context: &RequestContext,
) -> Result<ProjectRecord, (StatusCode, Json<ApiError>)> {
    let existing = transaction
        .query_typed_opt(
            "select id, org_id, name, sandbox_session_id, project_type, owner_user_id, status from projects where id = $1",
            typed![&request.project_id],
        )
        .await
        .map_err(|error| internal_error(format!("failed to load project: {error}")))?;

    if let Some(row) = existing {
        let project = map_project_row(&row);
        // Authorize before initializing organizations, billing, or credits.
        ensure_project_prompt_access(transaction, &project, context, request.session_id).await?;
        let project = ensure_project_org(transaction, &project).await?;
        credits::ensure_sandbox_credit_seed(transaction, config, &project).await?;
        return Ok(project);
    }

    // A caller-selected project/session pair is not an onboarding grant.
    // Interactive clients must create projects through the authenticated
    // project API; only trusted controller operations retain lazy bootstrap.
    if !context.is_service_role {
        return Err(forbidden(
            "Only service-role requests can create projects during dispatch",
        ));
    }

    let inferred_type = bootstrap_project_type(&request.metadata, context);

    let inserted = transaction
        .query_opt(
            "insert into projects (id, project_type, status, sandbox_session_id, owner_user_id)
             values ($1, $2, 'active', $3, $4)
             on conflict (id) do nothing
             returning id, org_id, name, sandbox_session_id, project_type, owner_user_id, status",
            &[
                &request.project_id,
                &inferred_type,
                &request.session_id,
                &context.user_id,
            ],
        )
        .await
        .map_err(|error| internal_error(format!("failed to insert project: {error}")))?;

    let project_row = if let Some(row) = inserted {
        row
    } else {
        transaction
            .query_one(
                "select id, org_id, name, sandbox_session_id, project_type, owner_user_id, status
                 from projects
                 where id = $1",
                &[&request.project_id],
            )
            .await
            .map_err(|error| internal_error(format!("failed to reload project: {error}")))?
    };

    let project = map_project_row(&project_row);
    ensure_project_prompt_access(transaction, &project, context, request.session_id).await?;
    let project = ensure_project_org(transaction, &project).await?;
    credits::ensure_sandbox_credit_seed(transaction, config, &project).await?;
    Ok(project)
}

fn map_project_row(row: &tokio_postgres::Row) -> ProjectRecord {
    ProjectRecord {
        id: row.get("id"),
        org_id: row.get("org_id"),
        name: row.get("name"),
        sandbox_session_id: row.get("sandbox_session_id"),
        project_type: row.get("project_type"),
        owner_user_id: row.get("owner_user_id"),
        _status: row.get("status"),
    }
}

#[cfg(test)]
#[path = "dispatch_security_tests.rs"]
mod security_tests;

#[cfg(test)]
mod browser_card_sites_tests {
    use super::*;

    fn metadata() -> JsonValue {
        json!({ "browserCardSites": ["www.example.com"], "browserTransport": "shared" })
    }

    #[test]
    fn only_a_persons_own_message_names_pressed_card_sites() {
        let person = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: false,
            scoped_claims: None,
        };
        let mut kept = metadata();
        strip_browser_card_sites_unless_person(&mut kept, &person);
        assert_eq!(kept["browserCardSites"], json!(["www.example.com"]));

        let service = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: true,
            scoped_claims: None,
        };
        let anonymous = RequestContext {
            user_id: None,
            is_service_role: false,
            scoped_claims: None,
        };
        for context in [service, anonymous] {
            let mut stripped = metadata();
            strip_browser_card_sites_unless_person(&mut stripped, &context);
            assert!(stripped.get("browserCardSites").is_none());
            assert_eq!(stripped["browserTransport"], "shared");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value as JsonValue};

    #[test]
    fn a_sends_runs_keep_its_phases_in_milliseconds_and_its_commit_time() {
        let committed_at = DateTime::parse_from_rfc3339("2026-11-17T10:19:57.123456Z")
            .unwrap()
            .with_timezone(&Utc);
        let timings = DispatchPhaseTimings {
            pre: Some(Duration::from_micros(412_600)),
            proxy: Some(Duration::from_micros(3_900)),
            transaction: Some(Duration::from_micros(5_930_400)),
            post: None,
        };
        assert_eq!(
            dispatch_timings_json(&timings, committed_at),
            json!({
                "preMs": 412,
                "txMs": 5930,
                "proxyMs": 3,
                "postMs": null,
                "committedAt": "2026-11-17T10:19:57.123Z",
            })
        );
    }

    #[test]
    fn natural_worker_replies_only_attach_to_one_ordinary_human_turn() {
        let context = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: false,
            scoped_claims: None,
        };
        let make = |text: &str, metadata: JsonValue| {
            normalize_dispatch_request(
                serde_json::from_value(
                    json!({"projectId":Uuid::new_v4(),"promptText":text,"metadata":metadata}),
                )
                .unwrap(),
            )
            .unwrap()
        };
        let ordinary = make(
            "Use the same tone for both",
            json!({"agentSelection":{"active":["octo"],"mentions":[]}}),
        );
        assert!(should_route_worker_input(
            &ordinary, &context, None, 1, false
        ));
        assert!(!should_route_worker_input(
            &ordinary, &context, None, 2, false
        ));
        assert!(!should_route_worker_input(
            &ordinary, &context, None, 1, true
        ));
        assert!(!should_route_worker_input(
            &ordinary,
            &context,
            Some("automation"),
            1,
            false
        ));
        for metadata in [
            json!({"agentSelection":{"mentions":["reviewer"]}}),
            json!({"replyTo":{"messageId":Uuid::new_v4()}}),
            json!({"multiAgentPlan":{"role":"worker"}}),
            json!({"multiAgentPlan":{"role":"lead_continuation"}}),
            json!({"agentRoutingPreflight":{"route":"direct"}}),
            json!({"agentCollaboration":{"mode":"thread"}}),
            json!({"agentCollaboration":{"mode":"team_plan"}}),
            json!({"agent_collaboration":{"kind":"multi-agent"}}),
            json!({"agentCollaboration":{"requested":true}}),
            json!({"automation":{}}),
            json!({"command":{}}),
        ] {
            assert!(
                !should_route_worker_input(
                    &make("Phone", metadata.clone()),
                    &context,
                    None,
                    1,
                    false
                ),
                "{metadata}"
            );
        }
        for text in ["@reviewer Phone", "/stop"] {
            assert!(!should_route_worker_input(
                &make(text, json!({})),
                &context,
                None,
                1,
                false
            ));
        }
        let service = RequestContext {
            user_id: context.user_id,
            is_service_role: true,
            scoped_claims: None,
        };
        assert!(!should_route_worker_input(
            &ordinary, &service, None, 1, false
        ));
    }

    #[test]
    fn server_timing_lists_only_the_phases_that_ran() {
        let value = server_timing_value(&[
            ("checkout", Some(Duration::from_micros(41_260))),
            ("proxy", None),
            ("tx", Some(Duration::from_millis(4_200))),
        ]);
        assert_eq!(value, "checkout;dur=41.3, tx;dur=4200.0");
        assert_eq!(server_timing_value(&[("pre", None)]), "");
    }

    fn ambient_gate_for(prompt: &str, intent: &str, metadata: &JsonValue) -> bool {
        ambient_gate_for_with_verified_agent(prompt, intent, metadata, false)
    }

    fn ambient_gate_for_with_verified_agent(
        prompt: &str,
        intent: &str,
        metadata: &JsonValue,
        verified_custom_agent_mention: bool,
    ) -> bool {
        should_enforce_ambient_group_participation(AmbientDispatchGateInput {
            intent,
            prompt_text: prompt,
            metadata,
            request_thread_kind: None,
            conversation_thread_kind: None,
            has_plan_seed: false,
            has_tool_limits: false,
            has_repo_request: false,
            has_preview_request: false,
            execution_mode: EXECUTION_MODE_APPLY,
            strict_browser_target: false,
            authenticated_human: true,
            verified_custom_agent_mention,
        })
    }

    #[test]
    fn ambient_group_enforcement_accepts_plain_turns_for_any_agent_selection() {
        assert!(ambient_gate_for(
            "Should the button be blue?",
            "feature",
            &json!({})
        ));
        assert!(ambient_gate_for(
            "Should the button be blue?",
            "feature",
            &json!({ "agentSelection": { "active": ["octo"], "mentions": [] } })
        ));
        assert!(!ambient_gate_for(
            "@octo should the button be blue?",
            "feature",
            &json!({})
        ));
        assert!(ambient_gate_for(
            "@Taylor should the button be blue?",
            "feature",
            &json!({})
        ));
        assert!(ambient_gate_for(
            "@Taylor should the button be blue?",
            "feature",
            &json!({ "agentSelection": { "active": ["octo"], "mentions": ["taylor"] } })
        ));
        assert!(!ambient_gate_for_with_verified_agent(
            "@reviewer please inspect this",
            "feature",
            &json!({ "agentSelection": { "active": ["octo"], "mentions": ["reviewer"] } }),
            true,
        ));
        assert!(ambient_gate_for(
            "Please review this",
            "feature",
            &json!({ "agentSelection": { "active": ["reviewer"], "mentions": [] } })
        ));
        assert!(ambient_gate_for(
            "Please review this",
            "feature",
            &json!({ "agentSelection": { "active": ["octo", "reviewer"], "mentions": [] } })
        ));
        assert!(!ambient_gate_for("ls -la", "terminal_command", &json!({})));
        assert!(!ambient_gate_for(
            "  /skills list",
            "feature",
            &json!({ "agentSelection": { "active": ["octo"], "mentions": [] } })
        ));
        assert!(!ambient_gate_for(
            "Open the page",
            "feature",
            &json!({ "browserTransport": "shared" })
        ));
        assert!(ambient_gate_for(
            "Continue the queued work",
            "feature",
            &json!({ "controllerDispatch": { "fromSendQueue": true } })
        ));
        assert!(ambient_gate_for(
            "Taylor, does this padding look right?",
            "feature",
            &json!({ "attachments": [{ "name": "phone.png" }] })
        ));
        assert!(ambient_gate_for(
            "Taylor, should we keep the blue version?",
            "feature",
            &json!({ "goal": { "id": "goal-1", "status": "active" } })
        ));
        assert!(!ambient_gate_for(
            "Continue the active goal",
            "feature",
            &json!({
                "goal": { "id": "goal-1", "status": "active" },
                "goalContinuation": { "turn": 2 }
            })
        ));
        // A press on an agent's own turn asks that agent. Instafy's own retry
        // asks nobody.
        for (metadata, asks_whether_to_join_in) in [
            (json!({ "retryOfMessageId": "failure" }), false),
            (json!({ "continuedStopMessageId": "stop" }), false),
            (
                json!({ "retryOfMessageId": "failure", "retryAutomatic": true }),
                true,
            ),
            (json!({ "retryOfMessageId": null }), true),
        ] {
            assert_eq!(
                ambient_gate_for("Shall we bring candles?", "feature", &metadata),
                asks_whether_to_join_in,
                "{metadata}"
            );
        }
        assert!(!ambient_gate_for(
            "/goal start Ship the release",
            "feature",
            &json!({
                "goal": { "id": "goal-1", "status": "active" },
                "command": { "type": "goal" }
            })
        ));
    }

    #[test]
    fn terminal_dispatch_does_not_require_ai_access() {
        assert!(!dispatch_requires_ai_access("terminal_command"));
        assert!(!dispatch_requires_ai_access(" TERMINAL_COMMAND "));
        assert!(dispatch_requires_ai_access("feature"));
    }

    #[test]
    fn recorded_dispatch_response_has_no_execution_identifiers() {
        let conversation_id = Uuid::new_v4();
        let serialized = serde_json::to_value(recorded_dispatch_response(conversation_id))
            .expect("serialize recorded response");
        assert_eq!(serialized["status"], "recorded");
        assert_eq!(serialized["conversationId"], conversation_id.to_string());
        assert!(serialized.get("runId").is_none());
        assert!(serialized.get("promptId").is_none());
        assert!(serialized.get("jobId").is_some());
    }

    #[test]
    fn normalize_dispatch_request_applies_defaults() {
        let project_id = Uuid::new_v4();
        let session_id = Uuid::new_v4();
        let request = DispatchPromptRequest {
            project_id: Some(project_id.to_string()),
            session_id: Some(format!(" {} ", session_id)),
            prompt_text: Some("  Hello world   ".to_string()),
            intent: None,
            plan_seed: None,
            metadata: None,
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");

        assert_eq!(normalized.project_id, project_id);
        assert_eq!(normalized.session_id, Some(session_id));
        assert_eq!(normalized.prompt_text, "Hello world");
        assert_eq!(normalized.intent, DEFAULT_PROMPT_INTENT);
        assert_eq!(normalized.priority, DEFAULT_PROMPT_PRIORITY);
        assert_eq!(normalized.execution_mode, EXECUTION_MODE_APPLY);
        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_SHARED_WRITE);
        assert!(normalized.runtime_id.is_none());
        assert!(normalized.runtime_source.is_none());
        assert!(!normalized.prefer_runtime);
        assert!(!normalized.allow_silent_automation_decline);
        let metadata_map = normalized.metadata.as_object().expect("metadata object");
        assert_eq!(
            metadata_map
                .get("session_id")
                .and_then(JsonValue::as_str)
                .map(|value| value.parse::<Uuid>().expect("uuid")),
            Some(session_id)
        );
        assert_eq!(
            metadata_map
                .get("executionMode")
                .and_then(JsonValue::as_str),
            Some(WORKSPACE_MODE_SHARED_WRITE)
        );
        assert_eq!(
            metadata_map
                .get("workspaceMode")
                .and_then(JsonValue::as_str),
            Some(WORKSPACE_MODE_SHARED_WRITE)
        );
        assert_eq!(
            metadata_map.get("writeIntent").and_then(JsonValue::as_bool),
            Some(false)
        );
    }

    #[test]
    fn normalize_dispatch_request_keeps_prompt_text_out_of_write_intent() {
        let request = DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Update the landing page and edit the README.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: None,
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");
        let metadata_map = normalized.metadata.as_object().expect("metadata object");

        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_SHARED_WRITE);
        assert_eq!(
            metadata_map.get("writeIntent").and_then(JsonValue::as_bool),
            Some(false)
        );
        assert_eq!(
            metadata_map
                .get("executionMode")
                .and_then(JsonValue::as_str),
            Some(WORKSPACE_MODE_SHARED_WRITE)
        );
    }

    #[test]
    fn normalize_dispatch_request_keeps_plan_only_read_only_by_default() {
        let request = DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Make a plan only.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: Some(json!({
                "execution_mode": "plan_only"
            })),
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");
        let metadata_map = normalized.metadata.as_object().expect("metadata object");

        assert_eq!(normalized.execution_mode, EXECUTION_MODE_PLAN_ONLY);
        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_SHARED_READ);
        assert_eq!(
            metadata_map.get("writeIntent").and_then(JsonValue::as_bool),
            Some(false)
        );
    }

    #[test]
    fn normalize_dispatch_request_marks_structured_write_intent_shared_write_without_requiring_files(
    ) {
        let request = DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Update the landing page and edit the README.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: Some(json!({
                "writeIntent": true
            })),
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");
        let metadata_map = normalized.metadata.as_object().expect("metadata object");

        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_SHARED_WRITE);
        assert_eq!(
            metadata_map.get("writeIntent").and_then(JsonValue::as_bool),
            Some(true)
        );
        assert_eq!(
            metadata_map
                .get("executionMode")
                .and_then(JsonValue::as_str),
            Some(WORKSPACE_MODE_SHARED_WRITE)
        );
        assert_eq!(
            metadata_map
                .get("runtimeExpectations")
                .and_then(JsonValue::as_object)
                .and_then(|expectations| expectations.get("workspaceFileChanges"))
                .and_then(JsonValue::as_bool),
            None
        );
    }

    #[test]
    fn normalize_dispatch_request_marks_runtime_expectation_write_shared_write() {
        let request = DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Any language can describe this.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: Some(json!({
                "runtimeExpectations": {
                    "workspaceFileChanges": true
                }
            })),
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");

        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_SHARED_WRITE);
    }

    #[test]
    fn runtime_spread_metadata_allows_bypassing_project_preference() {
        assert!(metadata_allows_runtime_spread(&json!({
            "runtimeRouting": {
                "strategy": "spread"
            }
        })));
        assert!(metadata_allows_runtime_spread(&json!({
            "runtime_routing": {
                "allow_runtime_spread": true
            }
        })));
        assert!(!metadata_allows_runtime_spread(&json!({
            "runtimeRouting": {
                "strategy": "reuse"
            }
        })));
    }

    #[test]
    fn platform_jobs_for_a_runtime_the_dispatch_unpins_are_queued_unpinned() {
        let stopped_desktop = Uuid::new_v4();
        let other_runtime = Uuid::new_v4();
        let credential = Uuid::new_v4();

        // A platform job for the runtime this dispatch unpins from.
        assert_eq!(
            queued_job_runtime_id(Some(stopped_desktop), None, Some(stopped_desktop)),
            None
        );
        // An own-key job keeps its pin; the alert unpins it after commit.
        assert_eq!(
            queued_job_runtime_id(
                Some(stopped_desktop),
                Some(credential),
                Some(stopped_desktop)
            ),
            Some(stopped_desktop)
        );
        // A pin to another runtime, or a dispatch that unpins nothing.
        assert_eq!(
            queued_job_runtime_id(Some(other_runtime), None, Some(stopped_desktop)),
            Some(other_runtime)
        );
        assert_eq!(
            queued_job_runtime_id(Some(stopped_desktop), None, None),
            Some(stopped_desktop)
        );
        assert_eq!(
            queued_job_runtime_id(None, None, Some(stopped_desktop)),
            None
        );
    }

    #[test]
    fn runtime_spread_jobs_do_not_preserve_stale_runtime_targets() {
        let stale_target = Uuid::new_v4();
        let preferred_runtime = Uuid::new_v4();

        assert_eq!(
            target_runtime_for_agent_job(
                &json!({
                    "runtimeRouting": {
                        "strategy": "spread"
                    }
                }),
                Some(stale_target),
                Some(preferred_runtime),
            ),
            None
        );

        assert_eq!(
            target_runtime_for_agent_job(
                &json!({
                    "runtimeRouting": {
                        "strategy": "reuse"
                    }
                }),
                Some(stale_target),
                Some(preferred_runtime),
            ),
            Some(stale_target)
        );
        assert_eq!(
            target_runtime_for_agent_job(
                &json!({
                    "runtimeRouting": {
                        "strategy": "reuse"
                    }
                }),
                None,
                Some(preferred_runtime),
            ),
            Some(preferred_runtime)
        );
    }

    #[test]
    fn recoverable_runtime_start_does_not_persist_a_conversation_alert() {
        assert!(!should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            Some("status=requested, lastSeen=unknown"),
            None,
        ));

        let reconnect = json!({ "status": "requested" });
        assert!(!should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            Some("status=ready, lastSeen=2026-07-16T10:00:00Z"),
            Some(&reconnect),
        ));
    }

    #[test]
    fn terminal_runtime_alerts_remain_actionable_conversation_messages() {
        let reconnect_failed = json!({ "status": "failed", "error": "allocator offline" });
        assert!(should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            Some("status=offline, lastSeen=2026-07-16T10:00:00Z"),
            Some(&reconnect_failed),
        ));
        assert!(should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            Some("status=stopped, lastSeen=unknown"),
            None,
        ));
        assert!(should_persist_runtime_alert_conversation_message(
            "runtime_unavailable",
            None,
            None,
        ));
        assert!(should_persist_runtime_alert_conversation_message(
            "runtime_inspection_failed",
            Some("status=503"),
            None,
        ));
    }

    /// A lease another start holds, requested `age_seconds` ago, on a runtime
    /// that has not registered yet.
    fn unregistered_lease(status: &str, age_seconds: i64, now: DateTime<Utc>) -> LiveRuntimeLease {
        LiveRuntimeLease {
            lease_id: Uuid::new_v4(),
            status: status.to_string(),
            requested_at: now - ChronoDuration::seconds(age_seconds),
            runtime_status: "requested".to_string(),
            runtime_last_seen_at: None,
            runtime_capabilities: json!({}),
        }
    }

    /// An active lease whose runtime registered and last reported
    /// `heartbeat_age_seconds` ago.
    fn registered_lease(heartbeat_age_seconds: i64, now: DateTime<Utc>) -> LiveRuntimeLease {
        LiveRuntimeLease {
            runtime_status: "ready".to_string(),
            runtime_last_seen_at: Some(now - ChronoDuration::seconds(heartbeat_age_seconds)),
            runtime_capabilities: json!({ "agent": true, "origin": true }),
            ..unregistered_lease("active", 20 * 60, now)
        }
    }

    /// An error the ensure returned after it committed `lease_id`.
    fn error_after_commit(message: &str, code: Option<&str>, lease_id: Uuid) -> ApiError {
        ApiError {
            message: message.to_string(),
            code: code.map(str::to_string),
            details: Some(json!({ "leaseId": lease_id.to_string() })),
        }
    }

    const NOT_READY_DETAIL: Option<&str> = Some("status=requested, lastSeen=unknown");

    fn assert_start_in_progress(
        reconnect: &JsonValue,
        runtime_id: &Uuid,
        lease: &LiveRuntimeLease,
    ) {
        assert_eq!(reconnect["status"], json!("starting"), "{reconnect}");
        assert_eq!(reconnect["runtimeId"], json!(runtime_id.to_string()));
        assert_eq!(reconnect["leaseId"], json!(lease.lease_id.to_string()));
        assert!(!should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            NOT_READY_DETAIL,
            Some(reconnect),
        ));
    }

    fn assert_terminal(reconnect: &JsonValue) {
        assert_eq!(reconnect["status"], json!("failed"), "{reconnect}");
        assert!(reconnect.get("leaseId").is_none(), "{reconnect}");
        assert!(should_persist_runtime_alert_conversation_message(
            "runtime_not_ready",
            NOT_READY_DETAIL,
            Some(reconnect),
        ));
    }

    #[test]
    fn a_reconnect_that_loses_to_a_live_start_is_not_a_terminal_alert() {
        let runtime_id = Uuid::new_v4();
        let now = Utc::now();
        let contention = ApiError::new(
            "runtime is locked to a shared lease; release it before requesting exclusive access",
        );

        let launching = unregistered_lease("launching", 30, now);
        let reconnect =
            dispatch_reconnect_failure_metadata(&runtime_id, &contention, Some(&launching), now);
        assert_start_in_progress(&reconnect, &runtime_id, &launching);
        assert_eq!(reconnect["error"], json!(contention.message));
        assert_eq!(reconnect["code"], JsonValue::Null);

        // The other start registered while the reconnect was failing.
        let registered = registered_lease(10, now);
        let reconnect =
            dispatch_reconnect_failure_metadata(&runtime_id, &contention, Some(&registered), now);
        assert_start_in_progress(&reconnect, &runtime_id, &registered);

        // The status and code of the error do not decide it: a 503 with no
        // code, a coded provider failure, or a failure after the reconnect's
        // own lease was replaced all lose to a fresh foreign start.
        for error in [
            ApiError::new("Runtime lease is temporarily unavailable. Please retry."),
            ApiError::with_details(
                "provider failed to ensure runtime",
                "provider_launch_failed",
                json!({ "runtimeId": runtime_id.to_string() }),
            ),
            // The launch guard's 409 once another start replaced this
            // reconnect's committed lease.
            error_after_commit("runtime launch is no longer current", None, Uuid::new_v4()),
        ] {
            let reconnect =
                dispatch_reconnect_failure_metadata(&runtime_id, &error, Some(&launching), now);
            assert_start_in_progress(&reconnect, &runtime_id, &launching);
            assert_eq!(reconnect["error"], json!(error.message));
            assert_eq!(reconnect["code"], json!(error.code));
        }
    }

    #[test]
    fn a_reconnect_with_no_live_start_writes_the_terminal_alert() {
        let runtime_id = Uuid::new_v4();
        let now = Utc::now();
        let error = ApiError::new(
            "runtime is locked to a shared lease; release it before requesting exclusive access",
        );
        let timeout = runtime::REQUESTED_RUNTIME_LAUNCH_TIMEOUT_SECONDS;

        let mut not_starting = vec![
            // Waiting on provider cleanup, or discarded by a reuse check.
            unregistered_lease("cleanup_pending", 30, now),
            unregistered_lease("failed", 30, now),
            // A launch older than the launch-timeout sweep's window, for
            // example one a replaced controller abandoned mid-launch.
            unregistered_lease("launching", timeout + 1, now),
            // Active, but its runtime never came up or has stopped reporting.
            unregistered_lease("active", 30, now),
            registered_lease(DISPATCHABLE_RUNTIME_HEARTBEAT_MAX_AGE_SECONDS + 1, now),
        ];
        let mut not_ready = registered_lease(10, now);
        not_ready.runtime_status = "offline".to_string();
        not_starting.push(not_ready);
        let mut no_agent = registered_lease(10, now);
        no_agent.runtime_capabilities = json!({ "origin": true });
        not_starting.push(no_agent);

        let reconnect = dispatch_reconnect_failure_metadata(&runtime_id, &error, None, now);
        assert_terminal(&reconnect);
        for lease in &not_starting {
            let reconnect =
                dispatch_reconnect_failure_metadata(&runtime_id, &error, Some(lease), now);
            assert_terminal(&reconnect);
            assert_eq!(reconnect["error"], json!(error.message));
            assert_eq!(reconnect["runtimeId"], json!(runtime_id.to_string()));
        }

        // Just inside the window the launch still counts.
        let launching = unregistered_lease("launching", timeout, now);
        let reconnect =
            dispatch_reconnect_failure_metadata(&runtime_id, &error, Some(&launching), now);
        assert_start_in_progress(&reconnect, &runtime_id, &launching);
    }

    #[test]
    fn a_reconnect_never_counts_its_own_launch_as_another_start() {
        let runtime_id = Uuid::new_v4();
        let now = Utc::now();
        let own = unregistered_lease("launching", 5, now);

        // Whatever the error, the lease this reconnect committed is its own
        // dead launch, not a start that will run the queued job. The first is
        // the launch guard's 409.
        for (message, code) in [
            ("runtime launch is no longer current", None),
            ("origin token signing key not configured", None),
            (
                "provider failed to ensure runtime",
                Some("provider_launch_failed"),
            ),
        ] {
            let error = error_after_commit(message, code, own.lease_id);
            let reconnect =
                dispatch_reconnect_failure_metadata(&runtime_id, &error, Some(&own), now);
            assert_terminal(&reconnect);
            assert_eq!(reconnect["error"], json!(message));
            assert_eq!(reconnect["code"], json!(code));
        }
    }

    #[test]
    fn a_limit_refusal_stays_a_wait_beside_a_live_start() {
        // The studio shows a limit refusal as a wait for a free runtime, and
        // it only reads it that way from a failed reconnect.
        let runtime_id = Uuid::new_v4();
        let now = Utc::now();
        let limit = ApiError::with_details(
            "Your team's hosted runtime is in use in another space.",
            runtime::RUNTIME_LIMIT_REACHED_CODE,
            json!({}),
        );
        for lease in [
            unregistered_lease("launching", 5, now),
            registered_lease(5, now),
        ] {
            let reconnect =
                dispatch_reconnect_failure_metadata(&runtime_id, &limit, Some(&lease), now);
            assert_eq!(reconnect["status"], json!("failed"));
            assert_eq!(reconnect["code"], json!("runtime_limit_reached"));
        }
    }

    #[test]
    fn raw_runtime_alert_copy_is_neutral_while_custom_agent_identity_is_preserved() {
        let custom_agent = json!({
            "handle": "reviewer",
            "displayName": "Reviewer",
            "avatarSeed": "reviewer-avatar",
        });

        for (reason, terminal_alert) in [
            ("runtime_not_ready", false),
            ("runtime_not_ready", true),
            ("runtime_unavailable", true),
            ("runtime_inspection_failed", true),
            ("unexpected_runtime_error", true),
        ] {
            let raw_message = runtime_alert_fallback_message(reason, terminal_alert);
            let metadata = build_runtime_alert_conversation_metadata(
                json!({
                    "reason": reason,
                    "message": raw_message,
                }),
                Some(custom_agent.clone()),
            );

            assert!(
                !raw_message.to_ascii_lowercase().contains("octo"),
                "raw controller content must not relabel a custom agent: {raw_message}"
            );
            assert_eq!(metadata["agent"], custom_agent);
            assert_eq!(metadata["details"]["message"], raw_message);
            assert_eq!(metadata["source"], "controller");
            assert_eq!(metadata["kind"], "runtime_alert");
        }
    }

    #[test]
    fn a_stamped_face_rides_on_the_ais_rows_and_notices() {
        let helper = AgentTarget {
            handle: "reading_list".to_string(),
            agent_id: None,
            credential_id: None,
            runtime_id: None,
            display_name: None,
            description: None,
            avatar_seed: Some("hatchling:3".to_string()),
            claude_code: false,
            claude_code_login_ids: Vec::new(),
            claude_code_login: None,
            sign_in: None,
            persistent_credential: None,
        };
        // The controller's stamp replaces whatever `agent` the request carried.
        let mut metadata =
            json!({"agent": {"handle": "reading_list", "avatarSeed": "hatchling:8"}});
        inject_agent_target_metadata(&mut metadata, &helper);
        assert_eq!(
            metadata["agent"],
            json!({"handle": "reading_list", "avatarSeed": "hatchling:3"})
        );
        let alert = build_runtime_alert_conversation_metadata(
            json!({"reason": "runtime_unavailable"}),
            Some(notice_agent_identity(&helper)),
        );
        assert_eq!(
            alert["agent"],
            json!({"handle": "reading_list", "displayName": null, "avatarSeed": "hatchling:3"})
        );

        // Octo's alias gets no face and keeps its handle as its seed, on its rows and notices.
        let alias = AgentTarget {
            handle: "ai".to_string(),
            avatar_seed: None,
            ..helper.clone()
        };
        inject_agent_target_metadata(&mut metadata, &alias);
        assert_eq!(metadata["agent"]["avatarSeed"], "ai");
        assert_eq!(notice_agent_identity(&alias)["avatarSeed"], "ai");
        // A saved agent's notices name it by id, and one with no seed of its own is seeded with
        // its id.
        let agent_id = Uuid::new_v4();
        let saved = AgentTarget {
            handle: "pia".to_string(),
            agent_id: Some(agent_id),
            display_name: Some("Pia".to_string()),
            avatar_seed: Some("  ".to_string()),
            ..helper
        };
        assert_eq!(
            notice_agent_identity(&saved),
            json!({
                "handle": "pia",
                "id": agent_id.to_string(),
                "displayName": "Pia",
                "avatarSeed": agent_id.to_string(),
            })
        );
    }

    #[test]
    fn a_runtime_limit_reconnect_is_stored_as_a_wait_not_a_failed_startup() {
        let limit = json!({
            "status": "failed",
            "code": "runtime_limit_reached",
            "error": "Instafy Cloud runtime limit reached for this organization (1 active; max 1).",
        });
        let message = runtime_alert_message("runtime_not_ready", true, Some(&limit), None);
        // Word for word what the Studio shows for it, apostrophe included.
        assert_eq!(
            message,
            "Waiting for a free hosted machine. All of this team\u{2019}s hosted machines are in use; stop one in Machines and this request will send."
        );
        // A plan with more than one hosted machine reads the same text, so it
        // must not claim the team has exactly one.
        for one in ["one machine", "one hosted machine", "one runtime"] {
            assert!(!message.contains(one), "{message}");
        }
        // The machine holding the slot can be in this same space, so the text
        // must not place it in another one.
        assert!(!message.contains("space"), "{message}");

        // Any other failed reconnect is still a failed startup.
        let other = json!({ "status": "failed", "code": "provider_launch_failed" });
        assert_eq!(
            runtime_alert_message("runtime_not_ready", true, Some(&other), None),
            "Workspace startup failed. Open Machines to reconnect this space's machine."
        );
        assert_eq!(
            runtime_alert_message("runtime_not_ready", true, None, None),
            "Workspace startup failed. Open Machines to reconnect this space's machine."
        );
        // The limit code only rewords a not-ready runtime.
        assert_eq!(
            runtime_alert_message("runtime_unavailable", true, Some(&limit), None),
            runtime_alert_fallback_message("runtime_unavailable", true)
        );
    }

    const ON_THEIR_COMPUTER: runtime::RunsInstead = runtime::RunsInstead::OnTheirComputer {
        owner_user_id: Uuid::nil(),
    };

    /// Whatever kept the hosted machine from starting, the request waits for
    /// nothing once another machine runs it.
    #[test]
    fn a_request_that_another_machine_runs_is_not_stored_as_waiting_or_failed() {
        for code in [
            "runtime_limit_reached",
            "insufficient_credits",
            "provider_launch_failed",
        ] {
            let reconnect = json!({ "status": "failed", "code": code });
            for (runs_instead, message, runs_on) in [
                (
                    ON_THEIR_COMPUTER,
                    "The hosted machine couldn't start, so the sender's computer runs this while it's on.",
                    json!({ "kind": "computer", "ownerUserId": Uuid::nil() }),
                ),
                (
                    runtime::RunsInstead::OnAnotherRuntime,
                    "The hosted machine couldn't start, so this runs on another machine.",
                    json!({ "kind": "machine" }),
                ),
            ] {
                assert_eq!(
                    runtime_alert_message(
                        "runtime_not_ready",
                        true,
                        Some(&reconnect),
                        Some(runs_instead)
                    ),
                    message,
                    "{code}"
                );
                assert_eq!(runs_instead.metadata(), runs_on);
            }
        }
    }

    /// The CLI and the conversation history show the stored text, so it says
    /// what the Studio says: a machine (docs/Runtime-Machines.md, "The model"),
    /// never a runtime or Instafy Cloud. The Studio reads the stored text of a
    /// notice without a status for a start in progress, so a terminal notice
    /// must not use the words it looks for (`isRecoverableRuntimeStartAlert`).
    #[test]
    fn stored_runtime_alerts_say_machine_and_terminal_ones_never_read_as_starting() {
        let limit = json!({ "status": "failed", "code": "runtime_limit_reached" });
        let terminal = [
            runtime_alert_message("runtime_not_ready", true, Some(&limit), None),
            runtime_alert_fallback_message("runtime_not_ready", true),
            runtime_alert_fallback_message("runtime_unavailable", true),
            runtime_alert_fallback_message("runtime_inspection_failed", true),
            runtime_alert_fallback_message("unexpected_runtime_error", true),
            ON_THEIR_COMPUTER.notice(),
            runtime::RunsInstead::OnAnotherRuntime.notice(),
        ];
        for message in terminal {
            let lower = message.to_lowercase();
            for word in [
                "connecting",
                "is starting",
                "still starting",
                "has not connected yet",
            ] {
                assert!(!lower.contains(word), "{message} reads as starting");
            }
        }
        for message in terminal
            .into_iter()
            .chain([runtime_alert_fallback_message("runtime_not_ready", false)])
        {
            let lower = message.to_lowercase();
            assert!(!lower.contains("runtime"), "{message}");
            assert!(!lower.contains("instafy cloud"), "{message}");
        }
    }

    #[test]
    fn personal_browser_jobs_require_and_preserve_the_explicit_desktop_runtime() {
        let stale_agent_target = Uuid::new_v4();
        let desktop_runtime = Uuid::new_v4();
        let metadata = json!({
            "browserTransport": "desktop-personal",
            "runtimeRouting": {
                "strategy": "spread"
            }
        });

        assert_eq!(
            personal_browser_runtime_id(&metadata, Some(desktop_runtime)).expect("valid routing"),
            Some(desktop_runtime)
        );
        assert_eq!(
            target_runtime_for_agent_job(
                &metadata,
                Some(stale_agent_target),
                Some(desktop_runtime),
            ),
            Some(desktop_runtime)
        );
        assert_eq!(
            target_runtime_for_agent_job(&metadata, Some(stale_agent_target), None),
            None
        );
        assert!(personal_browser_runtime_id(&metadata, None).is_err());
        assert!(!should_retarget_unavailable_runtime(
            "runtime_not_ready",
            Some(desktop_runtime),
        ));
        assert!(!should_retarget_unavailable_runtime(
            "runtime_unavailable",
            Some(desktop_runtime),
        ));
        assert!(should_retarget_unavailable_runtime(
            "runtime_not_ready",
            None,
        ));
    }

    #[test]
    fn personal_browser_metadata_accepts_snake_case_alias() {
        assert!(metadata_uses_personal_browser(&json!({
            "browser_transport": "desktop_personal"
        })));
    }

    #[test]
    fn shared_browser_jobs_require_and_preserve_the_explicit_runtime() {
        let stale_agent_target = Uuid::new_v4();
        let shared_runtime = Uuid::new_v4();
        let metadata = json!({
            "browserTransport": "shared",
            "browserRuntimeId": shared_runtime.to_string(),
            "runtimeRouting": {
                "strategy": "spread"
            }
        });

        assert_eq!(
            shared_browser_runtime_id(&metadata, Some(shared_runtime)).expect("valid routing"),
            Some(shared_runtime)
        );
        assert_eq!(
            target_runtime_for_agent_job(&metadata, Some(stale_agent_target), Some(shared_runtime)),
            Some(shared_runtime)
        );
        assert_eq!(
            target_runtime_for_agent_job(&metadata, Some(stale_agent_target), None),
            None
        );

        let (status, Json(error)) =
            shared_browser_runtime_id(&metadata, None).expect_err("runtimeId is required");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("explicit runtimeId"));
        assert!(!should_retarget_unavailable_runtime(
            "runtime_not_ready",
            Some(shared_runtime),
        ));
        assert!(!should_retarget_unavailable_runtime(
            "runtime_unavailable",
            Some(shared_runtime),
        ));
    }

    #[test]
    fn shared_browser_runtime_attestation_must_match_the_explicit_runtime() {
        let explicit_runtime = Uuid::new_v4();
        let other_runtime = Uuid::new_v4();

        assert_eq!(
            shared_browser_runtime_id(
                &json!({ "browserTransport": "shared" }),
                Some(explicit_runtime),
            )
            .expect("browserRuntimeId is optional"),
            Some(explicit_runtime)
        );

        let (status, Json(error)) = shared_browser_runtime_id(
            &json!({
                "browserTransport": "shared",
                "browserRuntimeId": other_runtime.to_string(),
            }),
            Some(explicit_runtime),
        )
        .expect_err("mismatched browser runtime must fail closed");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("must match runtimeId"));

        let (status, Json(error)) = shared_browser_runtime_id(
            &json!({
                "browser_transport": "shared",
                "browser_runtime_id": "not-a-runtime-id",
            }),
            Some(explicit_runtime),
        )
        .expect_err("invalid browser runtime must fail closed");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("valid UUID"));
    }

    fn normalized_shared_browser_request(metadata: JsonValue) -> DispatchPromptNormalized {
        let mut metadata = metadata;
        if let Some(metadata) = metadata.as_object_mut() {
            metadata
                .entry("browserConsentVersion".to_string())
                .or_insert_with(|| json!(SHARED_BROWSER_CONSENT_VERSION));
            if !metadata.contains_key("browser_page_id") {
                metadata
                    .entry("browserPageId".to_string())
                    .or_insert_with(|| json!("page-1"));
            }
        }
        normalize_dispatch_request(DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Click the visible button.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: Some(metadata),
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: Some(Uuid::new_v4().to_string()),
            runtime_display_name: None,
            prefer_runtime: Some(true),
        })
        .expect("normalize Shared Browser request")
    }

    #[test]
    fn shared_browser_dispatch_canonicalizes_browser_only_read_only_metadata() {
        let mut request = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "agentCollaboration": {
                "requested": false,
                "mode": "thread"
            },
            "runtimeExpectations": {
                "workspaceFileChanges": false,
                "commandExecution": false,
                "browserExecution": true
            }
        }));

        canonicalize_shared_browser_request(&mut request).expect("valid Shared Browser metadata");

        assert_eq!(request.workspace_mode, WORKSPACE_MODE_SHARED_READ);
        assert_eq!(
            request.metadata["browserRuntimeId"],
            request
                .runtime_id
                .expect("normalized request has a runtime")
                .to_string()
        );
        assert_eq!(request.metadata["writeIntent"], false);
        assert_eq!(
            request.metadata["browserConsentVersion"],
            SHARED_BROWSER_CONSENT_VERSION
        );
        assert_eq!(request.metadata["browserPageId"], "page-1");
        assert_eq!(request.metadata["writeScope"]["mode"], "read_only");
        assert_eq!(
            request.metadata["runtimeExpectations"],
            json!({
                "workspaceFileChanges": false,
                "commandExecution": false,
                "genericMcpToolExecution": false,
                "browserExecution": true,
            })
        );
        assert_eq!(request.metadata["runtimeRouting"]["strategy"], "exact");
        assert_eq!(
            request.metadata["runtimeRouting"]["allowUntargetedAcrossPreferredRuntimes"],
            false
        );
        assert_eq!(
            request.metadata["workspaceMode"],
            WORKSPACE_MODE_SHARED_READ
        );
        assert!(request.metadata.get("agentCollaboration").is_none());
        assert!(request.metadata.get("agent_collaboration").is_none());
    }

    /// Studio records a continuation it sends for a request_browser card as a
    /// notice and names the card in the prompt's metadata, which is how the
    /// card reads Browser opened and the notice shows after a reload. The Shared
    /// Browser canonicalization must keep those keys.
    #[test]
    fn shared_browser_dispatch_keeps_the_card_a_continuation_answers() {
        let mut request = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browserRequestOf": "job:00000000-0000-4000-8000-000000000001",
            "browserAutoStarted": true,
            "displayContent": "Octo opened Instafy's browser at dashboard.stripe.com",
            "dispatchContent": "Continue this browser task.",
        }));
        canonicalize_shared_browser_request(&mut request).expect("valid Shared Browser metadata");
        assert_eq!(
            request.metadata["browserRequestOf"],
            "job:00000000-0000-4000-8000-000000000001"
        );
        assert_eq!(request.metadata["browserAutoStarted"], true);
        assert_eq!(
            request.metadata["displayContent"],
            "Octo opened Instafy's browser at dashboard.stripe.com"
        );
        assert_eq!(
            request.metadata["dispatchContent"],
            "Continue this browser task."
        );
    }

    #[test]
    fn shared_browser_dispatch_requires_exact_client_consent_version() {
        for invalid in [None, Some(json!(true)), Some(json!(0)), Some(json!(2))] {
            let mut request = normalized_shared_browser_request(json!({
                "browserTransport": "shared",
            }));
            let metadata = request
                .metadata
                .as_object_mut()
                .expect("Shared Browser metadata object");
            metadata.remove("browserConsentVersion");
            if let Some(invalid) = invalid {
                metadata.insert("browserConsentVersion".to_string(), invalid);
            }

            let (status, Json(error)) = canonicalize_shared_browser_request(&mut request)
                .expect_err("old or malformed Shared Browser clients must fail closed");
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(error.message.contains("current Studio client"));
        }

        let mut conflicting = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browser_consent_version": 2,
        }));
        let (status, Json(error)) = canonicalize_shared_browser_request(&mut conflicting)
            .expect_err("conflicting consent versions must fail closed");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("current Studio client"));
    }

    #[test]
    fn shared_browser_dispatch_requires_a_ui_selected_page() {
        let too_long = "x".repeat(SHARED_BROWSER_MAX_PAGE_ID_BYTES + 1);
        for invalid in [
            None,
            Some(json!("")),
            Some(json!("   ")),
            Some(json!(too_long)),
            Some(json!("page/other")),
            Some(json!("https://example.com/")),
            Some(json!(7)),
            Some(JsonValue::Null),
        ] {
            let mut request = normalized_shared_browser_request(json!({
                "browserTransport": "shared",
            }));
            let metadata = request
                .metadata
                .as_object_mut()
                .expect("Shared Browser metadata object");
            metadata.remove("browserPageId");
            if let Some(invalid) = invalid.clone() {
                metadata.insert("browserPageId".to_string(), invalid);
            }

            let (status, Json(error)) = canonicalize_shared_browser_request(&mut request)
                .expect_err("a browser task without one usable page must fail closed");
            assert_eq!(status, StatusCode::BAD_REQUEST, "page id {invalid:?}");
            assert_eq!(
                error.code.as_deref(),
                Some(SHARED_BROWSER_PAGE_REQUIRED_CODE),
                "page id {invalid:?}"
            );
            assert!(error.message.contains("no open page selected"));
            // A failed send-queue row shows this next to "Send now", which
            // resends the same stored request, so it must not say "send it again".
            assert!(error.message.contains("write the message again"));
            assert!(!error.message.contains("browserPageId"));
        }

        let mut conflicting = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browserPageId": "page-1",
            "browser_page_id": "page-2",
        }));
        let (status, Json(error)) = canonicalize_shared_browser_request(&mut conflicting)
            .expect_err("conflicting page ids must fail closed");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            error.code.as_deref(),
            Some(SHARED_BROWSER_PAGE_REQUIRED_CODE)
        );

        let mut longest = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browserPageId": "A".repeat(SHARED_BROWSER_MAX_PAGE_ID_BYTES),
        }));
        canonicalize_shared_browser_request(&mut longest)
            .expect("a page id at the runtime bound is accepted");
    }

    #[test]
    fn shared_browser_dispatch_normalizes_the_page_id_alias() {
        let mut request = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browser_page_id": " PAGE_target-1 ",
        }));

        canonicalize_shared_browser_request(&mut request).expect("valid Shared Browser page");

        assert_eq!(request.metadata["browserPageId"], "PAGE_target-1");
        assert!(request.metadata.get("browser_page_id").is_none());

        let mut agreeing = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
            "browserPageId": "PAGE_target-1",
            "browser_page_id": " PAGE_target-1",
        }));
        canonicalize_shared_browser_request(&mut agreeing)
            .expect("matching page id aliases are accepted");
        assert_eq!(agreeing.metadata["browserPageId"], "PAGE_target-1");
        assert!(agreeing.metadata.get("browser_page_id").is_none());
    }

    #[test]
    fn shared_browser_dispatch_reports_an_old_client_before_a_missing_page() {
        let mut request = normalized_shared_browser_request(json!({
            "browserTransport": "shared",
        }));
        let metadata = request
            .metadata
            .as_object_mut()
            .expect("Shared Browser metadata object");
        metadata.remove("browserConsentVersion");
        metadata.remove("browserPageId");

        let (status, Json(error)) = canonicalize_shared_browser_request(&mut request)
            .expect_err("an old client must fail closed");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("current Studio client"));
        assert!(error.code.is_none());
    }

    #[test]
    fn shared_browser_dispatch_rejects_workspace_spread_and_multi_agent_authority() {
        for (metadata, expected_message) in [
            (
                json!({
                    "browserTransport": "shared",
                    "writeIntent": true,
                }),
                "cannot modify workspace files",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "writeScope": { "mode": "owned", "ownedPaths": ["src/App.tsx"] },
                }),
                "read-only write scope",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "runtimeRouting": { "strategy": "spread" },
                }),
                "cannot use runtime spread",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "runtime_routing": { "allow_runtime_spread": "true" },
                }),
                "cannot use runtime spread",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "multiAgentPlan": { "groupId": Uuid::new_v4(), "role": "worker" },
                }),
                "cannot use multi-agent plans",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "agentCollaboration": { "requested": true },
                }),
                "cannot use multi-agent planning or fanout",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "agentCollaboration": { "mode": "team-plan" },
                }),
                "cannot use multi-agent planning or fanout",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "agent_collaboration": { "kind": "multi_agent" },
                }),
                "cannot use multi-agent planning or fanout",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "runtimeExpectations": { "commandExecution": true },
                }),
                "cannot execute shell commands",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "runtimeExpectations": { "browserExecution": false },
                }),
                "require browser execution",
            ),
            (
                json!({
                    "browserTransport": "shared",
                    "agentSelection": {
                        "active": ["octo", "ben"],
                        "mentions": ["octo", "ben"]
                    },
                }),
                "exactly one agent",
            ),
        ] {
            let mut request = normalized_shared_browser_request(metadata);
            let (status, Json(error)) = canonicalize_shared_browser_request(&mut request)
                .expect_err("conflicting Shared Browser authority must fail closed");
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(
                error.message.contains(expected_message),
                "unexpected Shared Browser rejection: {}",
                error.message
            );
        }
    }

    #[test]
    fn shared_browser_runtime_requires_a_recent_agent_and_origin() {
        let capabilities = json!({
            "agent": true,
            "origin": true,
            "_instafySharedBrowserAgentConsent": { "version": 1 },
        });
        assert!(shared_browser_runtime_is_dispatchable(
            "ready",
            Some(Utc::now()),
            &capabilities,
        ));
        assert!(shared_browser_runtime_is_dispatchable(
            "running",
            Some(Utc::now()),
            &capabilities,
        ));
        assert!(!shared_browser_runtime_is_dispatchable(
            "requested",
            Some(Utc::now()),
            &capabilities,
        ));
        assert!(!shared_browser_runtime_is_dispatchable(
            "ready",
            Some(Utc::now() - ChronoDuration::seconds(91)),
            &capabilities,
        ));
        assert!(!shared_browser_runtime_is_dispatchable(
            "ready",
            Some(Utc::now()),
            &json!({ "agent": true }),
        ));
        assert!(!shared_browser_runtime_is_dispatchable(
            "ready",
            Some(Utc::now()),
            &json!({ "agent": true, "origin": true }),
        ));
        assert!(!shared_browser_runtime_is_dispatchable(
            "ready",
            Some(Utc::now()),
            &json!({
                "agent": true,
                "origin": true,
                "_instafySharedBrowserAgentConsent": { "version": 2 },
            }),
        ));
    }

    #[test]
    fn personal_browser_runtime_owner_requires_controller_attestation() {
        let owner_user_id = Uuid::new_v4();
        assert_eq!(
            personal_browser_owner_user_id(&json!({
                "personalBrowser": {
                    "enabled": true,
                    "ownerUserId": owner_user_id.to_string(),
                }
            })),
            Some(owner_user_id)
        );
        assert_eq!(
            personal_browser_owner_user_id(&json!({
                "personalBrowser": {
                    "enabled": false,
                    "ownerUserId": owner_user_id.to_string(),
                }
            })),
            None
        );
        assert_eq!(
            personal_browser_owner_user_id(&json!({
                "personalBrowser": {
                    "enabled": true,
                    "ownerUserId": "not-a-user-id",
                }
            })),
            None
        );
    }

    #[test]
    fn personal_browser_runtime_target_is_private_even_without_transport_metadata() {
        let owner = Uuid::new_v4();
        let teammate = Uuid::new_v4();
        let capabilities = json!({
            "personalBrowser": {
                "enabled": true,
                "ownerUserId": owner.to_string(),
            }
        });

        assert!(personal_browser_target_owner_is_authorized(
            &capabilities,
            Some(owner),
            true
        ));
        assert!(!personal_browser_target_owner_is_authorized(
            &capabilities,
            Some(teammate),
            true
        ));
        assert!(!personal_browser_target_owner_is_authorized(
            &capabilities,
            None,
            true
        ));
        assert!(!personal_browser_target_owner_is_authorized(
            &capabilities,
            Some(owner),
            false
        ));
        assert!(personal_browser_target_owner_is_authorized(
            &json!({ "agent": true }),
            Some(teammate),
            false
        ));
    }

    #[test]
    fn normalize_dispatch_request_preserves_explicit_isolated_workspace_mode() {
        let request = DispatchPromptRequest {
            project_id: Some(Uuid::new_v4().to_string()),
            session_id: None,
            prompt_text: Some("Refactor the billing controller.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: Some(json!({
                "workspaceMode": "isolated_write"
            })),
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let normalized = normalize_dispatch_request(request).expect("normalize");

        assert_eq!(normalized.workspace_mode, WORKSPACE_MODE_ISOLATED_WRITE);
    }

    #[test]
    fn normalize_dispatch_request_rejects_invalid_project() {
        let request = DispatchPromptRequest {
            project_id: Some("not-a-uuid".to_string()),
            session_id: None,
            prompt_text: Some("text".to_string()),
            intent: None,
            plan_seed: None,
            metadata: None,
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };

        let error = normalize_dispatch_request(request).unwrap_err();
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn bootstrap_project_type_names_only_a_storable_type() {
        let with_user = RequestContext {
            user_id: Some(Uuid::new_v4()),
            is_service_role: true,
            scoped_claims: None,
        };
        let userless = RequestContext {
            user_id: None,
            is_service_role: true,
            scoped_claims: None,
        };
        assert_eq!(bootstrap_project_type(&json!({}), &with_user), "customer");
        assert_eq!(bootstrap_project_type(&json!({}), &userless), "sandbox");
        assert_eq!(
            bootstrap_project_type(&json!({"project_type": " Customer "}), &userless),
            "customer"
        );
        assert_eq!(
            bootstrap_project_type(&json!({"project_type": "sandbox"}), &with_user),
            "sandbox"
        );
        assert_eq!(
            bootstrap_project_type(&json!({"project_type": "demo"}), &userless),
            "sandbox"
        );
        assert_eq!(
            bootstrap_project_type(&json!({"project_type": "demo"}), &with_user),
            "customer"
        );
    }

    #[test]
    fn learn_runs_on_one_effective_target_with_the_original_command() {
        let check = |text: &str, selection: JsonValue| {
            let request = normalize_dispatch_request(
                serde_json::from_value(json!({
                    "projectId": Uuid::new_v4(),
                    "promptText": text,
                    "metadata": {"agentSelection": selection},
                }))
                .unwrap(),
            )
            .unwrap();
            let handles = extract_agent_selection_handles(&request.metadata);
            let segments = extract_agent_selection_prompt_segments(&request.metadata, &handles);
            check_learn_dispatch(&request, &handles, &segments)
        };
        let both = json!({"active": ["octo", "sloth"], "mentions": []});
        for text in [
            "/learn",
            "/learn apply 3",
            "/LEARN:collect 5",
            "/learn help",
        ] {
            let (status, Json(error)) = check(text, both.clone()).unwrap_err();
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(error.message, "Choose one agent for /learn.");
        }
        assert!(check("/learning", both.clone()).is_ok());
        assert!(check("Update the project memory skill.", both).is_ok());
        assert!(check("/learn", json!({})).is_ok());
        let one = json!({"active": ["octo", "sloth"], "mentions": ["Sloth", "sloth"]});
        assert!(check("/learn collect 6", one).is_ok());

        let override_text = json!({"active": ["octo"], "promptSegments": {"octo": "/learn apply"}});
        assert!(check("/learn collect", override_text.clone()).is_err());
        assert!(check("Show recent messages", override_text.clone()).is_err());
        assert!(check("/learn apply", override_text).is_ok());
    }

    #[test]
    fn extract_agent_selection_handles_prefers_mentions_and_dedupes() {
        let metadata = serde_json::json!({
            "agentSelection": {
                "active": ["octo", "sloth"],
                "mentions": ["sloth", "octo", "sloth", "bad handle"]
            }
        });

        let handles = extract_agent_selection_handles(&metadata);
        assert_eq!(handles, vec!["sloth".to_string(), "octo".to_string()]);
    }

    #[test]
    fn extract_agent_selection_handles_uses_active_when_mentions_empty() {
        let metadata = serde_json::json!({
            "agentSelection": {
                "active": ["Octo", "sloth", "sloth"],
                "mentions": []
            }
        });

        let handles = extract_agent_selection_handles(&metadata);
        assert_eq!(handles, vec!["octo".to_string(), "sloth".to_string()]);
    }

    #[test]
    fn extract_agent_selection_handles_falls_back_to_octo() {
        let metadata = serde_json::json!({
            "agentSelection": {
                "active": ["***"],
                "mentions": ["!"]
            }
        });

        let handles = extract_agent_selection_handles(&metadata);
        assert_eq!(handles, vec!["octo".to_string()]);
    }

    #[test]
    fn has_explicit_agent_mentions_ignores_active_only_selection() {
        let metadata = serde_json::json!({
            "agentSelection": {
                "active": ["octo"],
                "mentions": []
            }
        });

        assert!(!has_explicit_agent_mentions(&metadata));
    }

    #[test]
    fn extract_agent_selection_prompt_segments_uses_active_fanout_metadata() {
        let metadata = serde_json::json!({
            "agentSelection": {
                "active": ["sec-front", "sec-api"],
                "mentions": [],
                "promptSegments": {
                    "sec-front": "Read-only frontend security audit.",
                    "@sec-api": {
                        "prompt": "Read-only controller API security audit."
                    },
                    "unknown": "ignored"
                }
            }
        });
        let handles = vec!["sec-front".to_string(), "sec-api".to_string()];

        let segments = extract_agent_selection_prompt_segments(&metadata, &handles);

        assert_eq!(
            segments.get("sec-front").map(String::as_str),
            Some("Read-only frontend security audit.")
        );
        assert_eq!(
            segments.get("sec-api").map(String::as_str),
            Some("Read-only controller API security audit.")
        );
        assert!(!segments.contains_key("unknown"));
    }

    #[test]
    fn build_prompt_segments_by_handle_splits_explicit_multi_agent_prompt() {
        let handles = vec!["ben".to_string(), "octo".to_string()];
        let segments = build_prompt_segments_by_handle(
            "@ben what is 2+2? @octo write a one-line ocean poem.",
            &handles,
        );

        assert_eq!(
            segments.get("ben").map(String::as_str),
            Some("@ben what is 2+2?")
        );
        assert_eq!(
            segments.get("octo").map(String::as_str),
            Some("@octo write a one-line ocean poem.")
        );
    }

    #[test]
    fn build_prompt_segments_by_handle_ignores_unselected_mentions() {
        let handles = vec!["octo".to_string()];
        let segments = build_prompt_segments_by_handle(
            "@ben what is 2+2? @octo write a one-line ocean poem.",
            &handles,
        );

        assert_eq!(
            segments.get("octo").map(String::as_str),
            Some("@octo write a one-line ocean poem.")
        );
        assert!(!segments.contains_key("ben"));
    }

    #[test]
    fn build_prompt_segments_by_handle_ignores_email_like_at_text() {
        let handles = vec!["octo".to_string()];
        let segments = build_prompt_segments_by_handle("Email ops@octo.dev today.", &handles);

        assert!(segments.is_empty());
    }

    #[test]
    fn build_prompt_segments_by_handle_keeps_cli_agent_argument_as_full_prompt() {
        let handles = vec!["octo".to_string()];
        let prompt =
            "Run `instafy agents context list --agent @octo --query \"device-provider serial\" --json`.";
        let segments = build_prompt_segments_by_handle(prompt, &handles);

        assert!(segments.is_empty());
    }

    #[test]
    fn build_prompt_segments_by_handle_does_not_scope_mid_sentence_mentions() {
        let handles = vec!["octo".to_string()];
        let segments =
            build_prompt_segments_by_handle("Please ask @octo to inspect this later.", &handles);

        assert!(segments.is_empty());
    }

    #[test]
    fn a_claude_code_turn_gets_its_words_after_the_mentions_they_open_with() {
        let ours = ["alpha".to_string(), "beta".to_string()];
        for (text, words) in [
            (
                "@alpha create notes.txt containing only alpha,",
                "create notes.txt containing only alpha,",
            ),
            ("  @alpha, fix the build", "fix the build"),
            ("@alpha: fix the build", "fix the build"),
            ("@ALPHA fix the build", "fix the build"),
            ("@alpha @beta, review the docs", "review the docs"),
            ("@alpha,@beta fix it", "fix it"),
            // Only the message's own agents: a person's name, an annotation
            // or any other @word stays, with everything after it.
            (
                "@alpha @sam asked for dark mode, add it",
                "@sam asked for dark mode, add it",
            ),
            (
                "@Override annotations are missing in Foo.java",
                "@Override annotations are missing in Foo.java",
            ),
            ("@types/node is out of date", "@types/node is out of date"),
            // Nothing to cut: no leading mention.
            (
                "Fix the build, then ask @alpha",
                "Fix the build, then ask @alpha",
            ),
            (
                "me@example.com is my address",
                "me@example.com is my address",
            ),
            // Kept whole: nothing would remain, a command would remain, or the
            // first mention runs into other text.
            ("@alpha", "@alpha"),
            ("@alpha, @beta", "@alpha, @beta"),
            ("@alpha /review", "@alpha /review"),
            ("@alpha's notes need a fix", "@alpha's notes need a fix"),
            ("@alpha.fix the build", "@alpha.fix the build"),
        ] {
            assert_eq!(claude_code_words(text, &ours), words, "{text:?}");
        }
        assert_eq!(claude_code_words("@alpha fix it", &[]), "@alpha fix it");
    }

    #[test]
    fn build_prompt_segments_by_handle_falls_back_when_segment_has_only_mentions() {
        let handles = vec!["ben".to_string(), "octo".to_string()];
        let prompt = "@ben @octo";
        let segments = build_prompt_segments_by_handle(prompt, &handles);

        assert_eq!(segments.get("ben").map(String::as_str), Some(prompt));
        assert_eq!(segments.get("octo").map(String::as_str), Some(prompt));
    }

    #[test]
    fn literal_mentions_never_split_an_ordered_request() {
        let handles = vec!["alpha".to_string(), "beta".to_string()];
        for task in [
            "replace `@beta` in README",
            "inspect\n```\n@beta\n```",
            "edit the quoted text\n  > @beta review the `draft\nwhen ready",
            "write this: @beta send a report",
            "in that thread ask @beta to reply.",
        ] {
            let prompt = format!("@alpha {task}, then @beta review");
            let parts = agent_parts(&prompt, &handles, true).unwrap();
            assert_eq!(parts.segments["alpha"], format!("@alpha {task}"));
            assert_eq!(parts.segments["beta"], "@beta review");
            assert_eq!(parts.follow_on["beta"], HashSet::from(["alpha".into()]));
        }
        assert!(!prompt_contains_explicit_octo_mention(
            "read:\n> @octo\n`@octo`"
        ));
        assert!(prompt_contains_explicit_octo_mention(
            "> `\n@octo read this"
        ));
        assert!(prompt_contains_explicit_octo_mention(
            "> tell Zoe:\n@octo read this"
        ));
    }

    #[test]
    fn ordered_shared_tasks_require_only_earlier_groups() {
        let handles = vec!["alpha".to_string(), "beta".to_string(), "gamma".to_string()];
        for prompt in [
            "@alpha draft, then @beta and @gamma review",
            "@alpha draft, @beta + @gamma then review",
        ] {
            let parts = agent_parts(prompt, &handles, true).unwrap();
            assert_eq!(parts.segments["beta"], parts.segments["gamma"]);
            for reviewer in ["beta", "gamma"] {
                assert_eq!(parts.follow_on[reviewer], HashSet::from(["alpha".into()]));
            }
        }
    }

    #[test]
    fn one_recipient_gets_all_its_steps_in_a_single_turn() {
        let handles = extract_agent_selection_handles(&serde_json::json!({
            "agentSelection": {"active": ["alpha", "beta"], "mentions": ["Alpha", "alpha"]}
        }));
        assert_eq!(handles, vec!["alpha"]);
        for prompt in [
            "@alpha fix, then @alpha test",
            "@alpha fix, @ALPHA next test",
            "@alpha fix `@beta`, then @alpha test\n> @beta quoted",
        ] {
            let parts = agent_parts(prompt, &handles, true).unwrap();
            assert_eq!(parts.segments.len(), 1);
            assert_eq!(parts.segments["alpha"], prompt);
            assert!(parts.follow_on.is_empty());
        }
        // Even when the selection omits beta, the prompt still addresses it.
        for prompt in [
            "@alpha fix, then @beta review, then @alpha revise",
            "@alpha fix, then @alpha and @beta test",
        ] {
            assert_eq!(agent_parts(prompt, &handles, true).unwrap_err(), "alpha");
        }
    }

    #[test]
    fn an_ordered_repeat_is_a_new_assignment_only_when_it_has_a_task() {
        let handles = vec!["alpha".to_string(), "beta".to_string(), "gamma".to_string()];
        for prompt in [
            "@alpha draft, then @beta review, then @alpha revise",
            "@alpha draft, @beta review, @alpha next revise",
            "@alpha draft, then @beta review, then @alpha and @gamma revise",
            "@alpha draft, then @alpha test, then @beta review",
            "@alpha draft, then @alpha and @beta test",
        ] {
            assert_eq!(agent_parts(prompt, &handles, true).unwrap_err(), "alpha");
            assert!(agent_parts(prompt, &handles, false).is_ok());
        }
        for prompt in [
            "@alpha draft, then @beta review @alpha's work",
            "@alpha draft, then @beta review, then @alpha",
            "@alpha draft, then @beta review, @alpha then.",
            "@alpha inspect `@alpha`",
            "Please @alpha draft, then @beta review, then @alpha revise",
        ] {
            assert!(agent_parts(prompt, &handles, true).is_ok(), "{prompt}");
        }
    }

    #[test]
    fn agents_joined_by_and_share_one_part() {
        let handles = vec!["alpha".to_string(), "beta".to_string(), "gamma".to_string()];
        let part = |prompt: &str, handle: &str| {
            build_prompt_segments_by_handle(prompt, &handles)
                .get(handle)
                .cloned()
        };
        // Before, @alpha got "@alpha and", which reached its Claude Code as "and".
        let prompt = "@alpha and @beta each add your own name to names.txt";
        assert_eq!(part(prompt, "alpha").as_deref(), Some(prompt));
        assert_eq!(part(prompt, "beta").as_deref(), Some(prompt));
        for prompt in [
            "@alpha & @beta fix it",
            "@alpha, @beta fix it",
            "@alpha + @beta fix it",
        ] {
            assert_eq!(part(prompt, "alpha").as_deref(), Some(prompt), "{prompt:?}");
            assert_eq!(part(prompt, "beta").as_deref(), Some(prompt), "{prompt:?}");
        }
        // A shared part ends where the next agent's starts, "then" and all.
        let prompt = "@alpha and @beta write a poem each, then @gamma pick the best";
        assert_eq!(
            part(prompt, "alpha").as_deref(),
            Some("@alpha and @beta write a poem each")
        );
        assert_eq!(
            part(prompt, "beta").as_deref(),
            Some("@alpha and @beta write a poem each")
        );
        assert_eq!(
            part(prompt, "gamma").as_deref(),
            Some("@gamma pick the best")
        );
        assert_eq!(
            agent_parts(prompt, &handles, true).unwrap().follow_on,
            HashMap::from([(
                "gamma".to_string(),
                HashSet::from(["alpha".to_string(), "beta".to_string()])
            )])
        );
        // "and" between two parts is neither's.
        let prompt = "@alpha create a.txt and @beta create b.txt";
        assert_eq!(
            part(prompt, "alpha").as_deref(),
            Some("@alpha create a.txt")
        );
        assert_eq!(part(prompt, "beta").as_deref(), Some("@beta create b.txt"));
        assert!(agent_parts(prompt, &handles, true)
            .unwrap()
            .follow_on
            .is_empty());
        let prompt = "@alpha create a.txt, and then @beta check it";
        assert_eq!(
            part(prompt, "alpha").as_deref(),
            Some("@alpha create a.txt")
        );
        assert_eq!(
            agent_parts(prompt, &handles, true).unwrap().follow_on,
            HashMap::from([("beta".to_string(), HashSet::from(["alpha".to_string()]))])
        );
    }

    #[test]
    fn a_claude_code_turn_of_agents_joined_by_and_gets_the_task() {
        let ours = ["alpha".to_string(), "beta".to_string()];
        for (text, words) in [
            ("@alpha and @beta add your names", "add your names"),
            ("@alpha AND @beta, add your names", "add your names"),
            ("@alpha & @beta add your names", "add your names"),
            ("@alpha &@beta add your names", "add your names"),
            ("@alpha plus @beta add your names", "add your names"),
            // "and" before anything but one of the message's agents stays.
            ("@alpha and @sam add it", "and @sam add it"),
            ("@alpha and then fix it", "and then fix it"),
            ("@alpha android tests fail", "android tests fail"),
        ] {
            assert_eq!(claude_code_words(text, &ours), words, "{text:?}");
        }
    }

    #[test]
    fn apply_agent_prompt_segment_scopes_request_to_target_agent() {
        let project_id = Uuid::new_v4();
        let request = DispatchPromptRequest {
            project_id: Some(project_id.to_string()),
            session_id: None,
            prompt_text: Some("@ben what is 3+3? @octo write a one-line forest poem.".to_string()),
            intent: None,
            plan_seed: None,
            metadata: None,
            conversation_metadata: None,
            parent_conversation_id: None,
            thread_kind: None,
            tool_limits: None,
            repo: None,
            ui: None,
            priority: None,
            runtime_type: None,
            idle_ttl_seconds: None,
            conversation_id: None,
            runtime_id: None,
            runtime_display_name: None,
            prefer_runtime: None,
        };
        let mut normalized = normalize_dispatch_request(request).expect("normalize");
        let handles = vec!["ben".to_string(), "octo".to_string()];
        let segments = build_prompt_segments_by_handle(&normalized.prompt_text, &handles);
        let target = AgentTarget {
            handle: "octo".to_string(),
            agent_id: None,
            credential_id: None,
            runtime_id: None,
            display_name: None,
            description: None,
            avatar_seed: None,
            claude_code: false,
            claude_code_login_ids: Vec::new(),
            claude_code_login: None,
            sign_in: None,
            persistent_credential: None,
        };

        apply_agent_prompt_segment(&mut normalized, &segments, &target, &handles);

        assert_eq!(
            normalized.prompt_text,
            "@octo write a one-line forest poem."
        );
    }

    #[test]
    fn run_ai_access_metadata_records_byoc_authoritatively() {
        let existing = json!({
            "custom": true,
            "aiAccessMode": "managed",
            "managedAiUsed": true,
        });

        let merged = merge_ai_access_metadata(Some(&existing), ai_access_mode(false), false);

        assert_eq!(merged["custom"], json!(true));
        assert_eq!(merged["aiAccessMode"], json!("byoc"));
        assert_eq!(merged["managedAiUsed"], json!(false));
    }

    #[test]
    fn own_credential_job_keeps_none_of_the_managed_targets_markers() {
        let shared = json!({
            "agent": { "handle": "helper" },
            "aiAccessMode": "managed",
            "managedAiUsed": true,
            "managedAiLabel": "Instafy AI",
            "managedAiProvider": "openai",
            "managedAiModelLabel": "GPT-6 Luna",
            "managedAiCreditBurnAmount": 1,
            "managedAiDailyPromptLimit": 20,
            "managedAiDailyPromptsUsedBeforeBurn": 3,
            "managedAiBillingDeferred": true,
            "managedAiCredit": { "promptId": "prompt" },
        });

        let mut direct = shared.clone();
        stamp_own_credential_job_metadata(&mut direct, false);
        assert_eq!(
            direct,
            json!({
                "agent": { "handle": "helper" },
                "aiAccessMode": "byoc",
                "managedAiUsed": false,
            })
        );

        // An ambient evaluation's job keeps the deferral flag, cleared.
        let mut ambient = shared;
        stamp_own_credential_job_metadata(&mut ambient, true);
        assert_eq!(
            ambient,
            json!({
                "agent": { "handle": "helper" },
                "aiAccessMode": "byoc",
                "managedAiUsed": false,
                "managedAiBillingDeferred": false,
            })
        );
    }

    #[test]
    fn mixed_runs_split_by_whether_their_target_has_a_credential() {
        let target = |credential_id: Option<Uuid>| AgentTarget {
            handle: "agent".to_string(),
            agent_id: None,
            credential_id,
            runtime_id: None,
            display_name: None,
            description: None,
            avatar_seed: None,
            claude_code: false,
            claude_code_login_ids: Vec::new(),
            claude_code_login: None,
            sign_in: None,
            persistent_credential: None,
        };
        let (managed, own_key, other_managed) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let runs = vec![
            (managed, target(None)),
            (own_key, target(Some(Uuid::new_v4()))),
            (other_managed, target(None)),
        ];

        assert_eq!(
            split_run_ids_by_credential(&runs),
            (vec![managed, other_managed], vec![own_key])
        );
    }

    #[test]
    fn run_ai_access_metadata_records_deferred_managed_access_without_usage() {
        let merged = merge_ai_access_metadata(None, ai_access_mode(true), false);

        assert_eq!(merged["aiAccessMode"], json!("managed"));
        assert_eq!(merged["managedAiUsed"], json!(false));
    }

    #[test]
    fn run_ai_access_metadata_records_managed_authoritatively() {
        let existing = json!({
            "aiAccessMode": "byoc",
            "managedAiUsed": false,
        });

        let merged = merge_ai_access_metadata(Some(&existing), ai_access_mode(true), true);

        assert_eq!(merged["aiAccessMode"], json!("managed"));
        assert_eq!(merged["managedAiUsed"], json!(true));
    }

    #[test]
    fn run_ai_access_metadata_records_a_lane_turn_as_claude_code() {
        let existing = json!({
            "claudeCode": { "version": 1 },
            "aiAccessMode": "byoc",
            "managedAiUsed": true,
        });

        let merged = merge_ai_access_metadata(
            Some(&existing),
            crate::claude_code_lane::AI_ACCESS_MODE,
            false,
        );

        assert_eq!(merged["claudeCode"], json!({ "version": 1 }));
        assert_eq!(merged["aiAccessMode"], json!("claude-code"));
        assert_eq!(merged["managedAiUsed"], json!(false));
    }

    #[test]
    fn silent_decline_opt_in_is_restricted_to_automation_threads() {
        assert!(should_mark_silent_automation_decline(
            true,
            Some("automation"),
            Some("automation"),
        ));
        assert!(!should_mark_silent_automation_decline(
            false,
            Some("automation"),
            Some("automation"),
        ));
        assert!(!should_mark_silent_automation_decline(
            true,
            None,
            Some("automation"),
        ));
        assert!(!should_mark_silent_automation_decline(
            true,
            Some("automation"),
            Some("standard"),
        ));
    }
}
