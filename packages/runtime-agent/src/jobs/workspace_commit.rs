use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use chrono::{SecondsFormat, Utc};
use origin_http_server::apply::{normalize_relative_path, portable_key};
use origin_http_server::paths::is_reserved_path;
use reqwest::StatusCode;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tokio::fs;
use tracing::{info, warn};
use uuid::Uuid;
use zip::CompressionMethod;
use zip::write::{FileOptions, ZipWriter};

use super::isolated_workspace::is_executable;
use super::save_report::{OriginSaveResponse, SaveReport};
use super::{CodexFileDescriptor, FileChangeKind, JobMessage, JobMessageSender};
use crate::controller::LeaseJob;
use crate::origin::LocalOriginSync;

#[derive(Debug, Clone)]
pub(crate) struct CommitToOriginResult {
    pub(crate) origin_id: Uuid,
    pub(crate) origin_endpoint: String,
    pub(crate) origin_mode: String,
    pub(crate) lease_id: Uuid,
    pub(crate) apply_rev: Option<String>,
    // Origin HEAD before the apply/sync committed this run's changes — the base
    // for rendering the run's change as a tree-to-tree diff in the chat rail.
    pub(crate) apply_base_rev: Option<String>,
    pub(crate) git_rev: Option<String>,
    pub(crate) git_base_rev: Option<String>,
    pub(crate) git_sync_attempted: bool,
    pub(crate) git_sync_error: Option<String>,
    /// What did not reach canonical `main`, and where it is kept.
    pub(crate) save: SaveReport,
    pub(crate) paths: Vec<String>,
    /// The save's `/git/sync` gave no answer in time, and the origin, asked
    /// again ([`settle_git_sync`]), neither said the work reached the saved
    /// history nor that it refused it for good: the reply says so in one
    /// plain line ([`super::save_report::unfinished_save_line`]), with no
    /// paths.
    pub(crate) unfinished: bool,
}

impl CommitToOriginResult {
    /// The "Not saved: ..." sentences for this checkpoint: paths the origin
    /// left out, and every path when the save failed as a whole. A save that
    /// did not finish in time has its one plain line instead.
    pub(crate) fn not_saved_sentences(&self) -> Vec<String> {
        if !self.git_sync_attempted {
            return Vec::new();
        }
        if self.unfinished {
            return vec![super::save_report::unfinished_save_line(&self.paths).to_string()];
        }
        let failed_whole = self
            .git_sync_error
            .as_deref()
            .is_some_and(|error| !super::git_sync_error_is_history_exclusion(error));
        let unsaved = if failed_whole {
            self.paths.as_slice()
        } else {
            &[]
        };
        self.save
            .not_saved_sentences(unsaved, self.git_sync_error.as_deref())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LeaseAcquireRequest {
    project_id: String,
    runtime_id: Option<String>,
    lease_seconds: Option<i64>,
    metadata: Option<JsonValue>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LeaseReleaseRequest {
    lease_id: String,
    project_id: String,
    runtime_id: Option<String>,
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeaseResponse {
    lease_id: Uuid,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OriginAccessTokenRequest {
    project_id: String,
    protocol: String,
    scopes: Vec<String>,
    lease_id: String,
    prefer_runtime: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OriginAccessTokenResponse {
    origin_id: Uuid,
    endpoint: String,
    mode: String,
    token: String,
    #[serde(default)]
    lease_id: Option<String>,
}

#[derive(Debug)]
struct UploadEntry {
    path: String,
    bytes: Vec<u8>,
    encoding: String,
    /// Whether the archive marks it as a script that can run or as a plain
    /// file. `None` says nothing: what the folder has there keeps its mark.
    executable: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyManifestFile {
    path: String,
    size: u64,
    encoding: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyManifest {
    project_id: String,
    lease_id: Option<String>,
    files: Vec<ApplyManifestFile>,
    deletes: Vec<String>,
    generated_at: String,
    /// What each path must hold before the apply (its blob id, or `None` for
    /// nothing): the origin refuses the whole apply with 409 on any mismatch.
    /// A turn folder's save sends it, and every save to the origin this
    /// process hosts (docs/Local-Engine-Turns.md 11.23).
    #[serde(skip_serializing_if = "Option::is_none")]
    expected: Option<BTreeMap<String, Option<String>>>,
    /// On a mismatch, leave that path as it is and apply the others.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    keep_changed: bool,
}

/// The origin's refusal of an apply, with its status: a 409 says a path no
/// longer holds what the save expected there.
#[derive(Debug)]
pub(crate) struct OriginApplyRefused {
    pub(crate) status: StatusCode,
    body: String,
}

impl std::fmt::Display for OriginApplyRefused {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "origin apply failed ({}): {}",
            self.status, self.body
        )
    }
}

impl std::error::Error for OriginApplyRefused {}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OriginApplyResponse {
    #[serde(default)]
    rev: Option<String>,
    #[serde(default)]
    base_rev: Option<String>,
    /// The paths a `keep_changed` apply left as they were.
    #[serde(default)]
    kept_paths: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct OriginGitSyncRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paths: Option<Vec<String>>,
    /// `"refresh"`: publish nothing new, push parked work, publish commits
    /// already on the local branch and move the checkout to `main`.
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    /// This save's own id, to ask the origin for its answer again
    /// ([`git_sync_answer`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    save_id: Option<String>,
}

const ORIGIN_APPLY_MAX_ATTEMPTS: usize = 3;
const ORIGIN_APPLY_RETRY_DELAY: Duration = Duration::from_millis(250);
/// Another writer (a parallel worker's checkpoint, a person saving in Files)
/// may hold the workspace lease for a moment; wait this long between tries.
const LEASE_CONFLICT_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(750),
    Duration::from_millis(1500),
];
/// How long the refresh before a turn may take before the turn goes ahead
/// without it.
const PRE_TURN_REFRESH_TIMEOUT: Duration = Duration::from_secs(45);
/// How long a save's `/git/sync` may take before the runtime stops waiting
/// for its answer and asks the origin for it again ([`git_sync_answer`]).
#[cfg(not(test))]
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the runtime waits for that answer: the origin holds the question
/// while the save still runs, for at most 45 s (its `SYNC_STATUS_WAIT`).
const GIT_SYNC_ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
/// The most characters a version's title holds: one short line, as a git
/// subject is. History cuts it to its row and shows all of it when the row
/// opens.
const VERSION_TITLE_MAX_CHARS: usize = 72;
/// The title of a save no request of the person's names: the plain words an
/// origin gives a save that comes without one.
pub(crate) const DEFAULT_VERSION_TITLE: &str = "Save workspace changes";
/// Where a job's metadata says who can read the chat it runs in: `"public"`
/// when everyone in the space can, the chats it is a thread of included,
/// else `"private"` (runtime-controller `dispatch.rs`).
const CONVERSATION_VISIBILITY_KEY: &str = "conversationVisibility";

/// The title of the version a turn's save makes, as History lists it: the
/// request the turn carried out, in the person's words as the chat showed
/// them, cut to one short line ([`one_short_line`]). It was "instafy: agent
/// sync (project <id> )", which named the space and nothing the version did.
///
/// - History is the whole space's and is never rewritten, so only a chat
///   everyone in the space can read gives its words: a private chat's save,
///   and one whose job does not say (from an older controller), gets the
///   plain title, as Studio names a space only from a shared chat.
/// - A hand-back's own words are the controller's line to Octo: it takes the
///   person's message its browser turn carried on (`personRequest`), which
///   only a message the routing step sent to the browser first has.
/// - A team plan's helper, and its lead's next step, work from the plan's
///   words (its first line says "Skill-authored multi-agent plan"), never
///   the person's.
/// - The controller's note to Octo in front of an evaluated turn's request
///   is left out ([`after_note`]).
///
/// Without the person's words the save gets [`DEFAULT_VERSION_TITLE`]. The
/// title goes only into the space's own history, beside the chat that holds
/// the words already: no log or record takes it.
pub(crate) fn version_title(job: &LeaseJob) -> String {
    request_words(job)
        .and_then(one_short_line)
        .unwrap_or_else(|| DEFAULT_VERSION_TITLE.to_string())
}

/// The person's words a turn carries out ([`version_title`]).
fn request_words(job: &LeaseJob) -> Option<&str> {
    let payload = &job.payload;
    let metadata = payload.get("metadata");
    let read_by_the_whole_space = metadata
        .and_then(|metadata| metadata.get(CONVERSATION_VISIBILITY_KEY))
        .and_then(JsonValue::as_str)
        == Some("public");
    if !read_by_the_whole_space {
        return None;
    }
    if super::browser_hand_back::is_hand_back_job(job) {
        return super::browser_hand_back::person_request(metadata).map(after_note);
    }
    if super::is_multi_agent_worker_payload(payload)
        || super::is_multi_agent_lead_continuation_payload(payload)
    {
        return None;
    }
    // What the chat showed, when Studio sent other words to run (an
    // attachment's note, a goal's command).
    let shown = metadata
        .and_then(|metadata| metadata.get("displayContent"))
        .and_then(JsonValue::as_str)
        .filter(|words| !words.trim().is_empty());
    if shown.is_some() {
        return shown;
    }
    payload
        .get("prompt_text")
        .and_then(JsonValue::as_str)
        .map(after_note)
}

/// `words` without the note to Octo in brackets that the controller puts in
/// front of an evaluated turn's request (a scheduled run, a group chat's turn
/// nobody addressed: runtime-controller `agent.rs`, "[{note}]\n\n{request}").
/// A hand-back carries its message's words as that message's turn got them,
/// and its job does not say whether that turn was evaluated, so a leading
/// paragraph in brackets goes wherever it comes from.
fn after_note(words: &str) -> &str {
    match words.split_once("]\n\n") {
        Some((note, request)) if note.starts_with('[') => request,
        _ => words,
    }
}

/// `words` as one short line: the first line that says anything, its spaces
/// collapsed, cut at a word to [`VERSION_TITLE_MAX_CHARS`] with "…". A link
/// becomes its site's name, so no path, query or sign-in of it is kept, and
/// a word with `@` (an address, a mention) is left out ([`title_word`]).
/// None when nothing is left.
pub(super) fn one_short_line(words: &str) -> Option<String> {
    let line = words
        .lines()
        .map(|line| {
            line.split_whitespace()
                .filter_map(title_word)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .find(|line| line.chars().any(char::is_alphanumeric))?;
    if line.chars().count() <= VERSION_TITLE_MAX_CHARS {
        return Some(line);
    }
    let cut: String = line.chars().take(VERSION_TITLE_MAX_CHARS - 1).collect();
    let at_word = cut
        .rfind(' ')
        .filter(|&space| cut[..space].chars().count() >= VERSION_TITLE_MAX_CHARS / 2)
        .map_or(cut.as_str(), |space| &cut[..space]);
    let at_word = at_word.trim_end_matches(|ch: char| ch.is_whitespace() || ",;:".contains(ch));
    Some(format!("{at_word}…"))
}

/// One word of a title: a link ([`link_address`]) as its site's name,
/// lower-case and without `www.`, or nothing when it names no site
/// (`localhost:3000/admin`), so no path, query, port or sign-in of a link is
/// kept; nothing for a word with `@`; else the word without control
/// characters.
fn title_word(word: &str) -> Option<String> {
    let lower = word.to_lowercase();
    let head = lower.trim_start_matches(|ch: char| !ch.is_alphanumeric());
    if let Some(address) = link_address(head) {
        let host = address.split(['/', '?', '#']).next().unwrap_or_default();
        let host = host.rsplit('@').next().unwrap_or_default();
        let host = host.split(':').next().unwrap_or_default();
        let host = host.trim_matches(|ch: char| !ch.is_alphanumeric());
        let host = host.strip_prefix("www.").unwrap_or(host);
        return is_site_name(host).then(|| host.to_string());
    }
    if word.contains(['@', '\u{FF20}', '\u{FE6B}']) {
        return None;
    }
    let word: String = word.chars().filter(|ch| !ch.is_control()).collect();
    (!word.is_empty()).then_some(word)
}

/// What a word that is a link points at, from its host on; None for any
/// other word. A link has a scheme (`https://`, or `https:/` typed with one
/// slash), starts `www.`, or is a host with a path, query or fragment after
/// it (`example.com/a`, `example.com?invite=…`, `localhost:3000/admin`): a
/// site's name with nothing after its `?` ends a question.
fn link_address(word: &str) -> Option<&str> {
    for (at, _) in word.match_indices(":/") {
        let scheme = word[..at]
            .rsplit(|ch: char| !ch.is_ascii_alphabetic())
            .next()
            .unwrap_or_default();
        // Two letters at least: `c:/Users` is a folder, not a scheme.
        if scheme.len() >= 2 {
            return Some(word[at + 1..].trim_start_matches('/'));
        }
    }
    if word.starts_with("www.") {
        return Some(word);
    }
    let (host, rest) = word.split_once(['/', '?', '#'])?;
    let host = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.chars().all(|ch| ch.is_ascii_digit()) => {
            name
        }
        _ => host,
    };
    (is_host(host) && rest.chars().any(char::is_alphanumeric)).then_some(word)
}

/// A host a link can name: a site's name ([`is_site_name`]), `localhost`, or
/// an IPv4 address.
fn is_host(host: &str) -> bool {
    is_site_name(host)
        || host == "localhost"
        || (host.split('.').count() == 4
            && host.split('.').all(|part| {
                (1..=3).contains(&part.len()) && part.chars().all(|ch| ch.is_ascii_digit())
            }))
}

/// A site's name: dotted labels of letters, digits and hyphens, ending in
/// letters (`visitporto.travel`, never `4.5`).
fn is_site_name(host: &str) -> bool {
    host.contains('.')
        && host.split('.').all(|label| {
            !label.is_empty() && label.chars().all(|ch| ch.is_alphanumeric() || ch == '-')
        })
        && host.rsplit('.').next().is_some_and(|ending| {
            ending.chars().count() >= 2 && ending.chars().all(char::is_alphabetic)
        })
}

#[derive(Debug, Clone)]
pub(crate) enum GitSyncOutcome {
    NotConfigured,
    Synced {
        rev: Option<String>,
        report: SaveReport,
    },
    /// Nothing reached canonical `main`; the report says where it is kept.
    NotSaved {
        message: String,
        report: SaveReport,
    },
    /// A 409 from an origin that does not report where the work is kept.
    Conflict {
        message: String,
    },
    /// The workspace is stopping: a stop already kept its work on recovery
    /// refs, and saves wait for the next start. Nothing needs resolving.
    Stopping {
        message: String,
    },
    Failed {
        message: String,
    },
}

fn parse_env_bool(key: &str) -> Option<bool> {
    std::env::var(key)
        .ok()
        .map(|raw| raw.trim().to_ascii_lowercase())
        .and_then(|raw| match raw.as_str() {
            "1" | "true" | "yes" | "on" => Some(true),
            "0" | "false" | "no" | "off" => Some(false),
            _ => None,
        })
}

fn should_rewrite_host_docker_internal() -> bool {
    parse_env_bool("RUNTIME_REWRITE_DOCKER_HOST_INTERNAL")
        .unwrap_or_else(|| !Path::new("/.dockerenv").exists())
}

fn normalize_origin_endpoint_for_runtime_with_flag(
    endpoint: &str,
    rewrite_docker_host: bool,
) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }

    // Hosted dev stacks often expose the Origin gateway on the host loopback. Docker runtimes
    // cannot reach the host via 127.0.0.1/localhost, so rewrite to the Docker host gateway
    // hostname when we're running inside a container.
    let runtime_running_in_docker = Path::new("/.dockerenv").exists();

    match Url::parse(trimmed) {
        Ok(mut url) => {
            if rewrite_docker_host && url.host_str() == Some("host.docker.internal") {
                let _ = url.set_host(Some("127.0.0.1"));
            }
            if runtime_running_in_docker
                && !rewrite_docker_host
                && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
            {
                let _ = url.set_host(Some("host.docker.internal"));
            }
            url.to_string().trim_end_matches('/').to_string()
        }
        Err(_) => {
            let mut out = trimmed.to_string();
            if rewrite_docker_host && out.contains("host.docker.internal") {
                out = out.replace("host.docker.internal", "127.0.0.1");
            }
            if runtime_running_in_docker && !rewrite_docker_host {
                // Best-effort rewrite for non-URL strings.
                if out.contains("127.0.0.1") {
                    out = out.replace("127.0.0.1", "host.docker.internal");
                }
                if out.contains("localhost") {
                    out = out.replace("localhost", "host.docker.internal");
                }
            }
            out.trim_end_matches('/').to_string()
        }
    }
}

pub(super) fn normalize_origin_endpoint_for_runtime(endpoint: &str) -> String {
    normalize_origin_endpoint_for_runtime_with_flag(endpoint, should_rewrite_host_docker_internal())
}

/// Pick the endpoint for origin byte transfers (`/apply`, `/git/sync`).
///
/// When the controller-selected origin (`token_origin_id`, from the
/// controller's `/access_token` response) is the origin hosted inside this
/// runtime process, use the local listener directly: routing the transfer
/// through the controller proxy and the public tunnel back into this same
/// process only adds two network hops and every tunnel failure mode (#153).
/// The local endpoint is used verbatim — it points at this process, so the
/// Docker host rewrites for controller-provided endpoints must not apply.
///
/// Authorization is unchanged either way: the caller still acquires the
/// workspace lease and mints the fs.write token from the controller, and the
/// origin server validates that token identically on the loopback listener
/// (same axum middleware, same JWKS, audience = origin id).
///
/// Any other origin keeps the controller-provided endpoint, normalized
/// exactly as before. Returns the endpoint and whether it is local.
fn resolve_origin_sync_endpoint(
    token_origin_id: Uuid,
    token_endpoint: &str,
    local_origin: Option<&LocalOriginSync>,
) -> (String, bool) {
    if let Some(local) = local_origin {
        if local.origin_id == token_origin_id {
            let endpoint = local.endpoint.trim().trim_end_matches('/').to_string();
            if !endpoint.is_empty() {
                return (endpoint, true);
            }
        }
    }
    (normalize_origin_endpoint_for_runtime(token_endpoint), false)
}

pub(crate) fn git_sync_enabled() -> bool {
    parse_env_bool("RUNTIME_GIT_SYNC_AFTER_APPLY").unwrap_or(true)
}

fn should_retry_origin_apply(status: StatusCode, response_body: &str) -> bool {
    status == StatusCode::BAD_GATEWAY
        && response_body.contains("origin proxy request failed")
        && response_body
            .to_ascii_lowercase()
            .contains("connection refused")
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn git_sync_only(
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
    message: &str,
    local_origin: Option<&LocalOriginSync>,
) -> Result<GitSyncOutcome> {
    let has_remote = std::env::var("ORIGIN_GIT_REMOTE_URL")
        .ok()
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);

    if !has_remote {
        return Ok(GitSyncOutcome::NotConfigured);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .context("failed to build git sync http client")?;

    let lease_id = acquire_workspace_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        job_id,
        run_id,
    )
    .await?;

    let outcome = git_sync_with_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        message,
        local_origin,
    )
    .await;

    if let Err(error) = release_workspace_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
    )
    .await
    {
        warn!(?error, lease_id = %lease_id, "failed to release workspace lease after git sync");
    }

    outcome
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_to_hosted_origin(
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
    workspace_dir: &std::path::Path,
    files: &[CodexFileDescriptor],
    auto_sync_after_apply_override: Option<bool>,
    progress_sender: Option<JobMessageSender>,
    local_origin: Option<LocalOriginSync>,
    title: &str,
) -> Result<Option<CommitToOriginResult>> {
    let mut uploads = BTreeMap::<String, UploadEntry>::new();
    let mut deletes = BTreeSet::<String>::new();
    let mut changed_paths = BTreeSet::<String>::new();
    let mut local_removals = Vec::new();

    for file in files {
        if file.is_read_reference() {
            continue;
        }
        let normalized = normalize_relative_path(&file.workspace_path)
            .or_else(|| normalize_relative_path(&file.path));
        let Some(normalized) = normalized else {
            continue;
        };
        if is_reserved_path(&normalized) {
            continue;
        }

        let change_kind = file.change.as_ref().map(|change| &change.kind);
        if matches!(change_kind, Some(FileChangeKind::LocalRemoval)) {
            local_removals.push(normalized);
            continue;
        }
        if matches!(change_kind, Some(FileChangeKind::Deleted)) {
            uploads.remove(&normalized);
            deletes.insert(normalized.clone());
            changed_paths.insert(normalized);
            continue;
        }

        let absolute = workspace_dir.join(&normalized);
        // What the disk finds below a link is in the link's target, elsewhere on the machine.
        if super::is_below_a_link(workspace_dir, Path::new(&normalized)) {
            warn!(
                path = %normalized,
                absolute = %absolute.display(),
                "workspace sync skipped a path below a link"
            );
            continue;
        }
        let metadata = match fs::symlink_metadata(&absolute).await {
            Ok(value) => value,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                warn!(
                    path = %normalized,
                    absolute = %absolute.display(),
                    "workspace sync skipped missing path"
                );
                continue;
            }
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("failed to stat workspace path {}", absolute.display())
                });
            }
        };
        if metadata.is_dir() {
            warn!(
                path = %normalized,
                absolute = %absolute.display(),
                "workspace sync skipped directory path"
            );
            continue;
        }
        if !metadata.is_file() {
            warn!(
                path = %normalized,
                absolute = %absolute.display(),
                "workspace sync skipped non-file path"
            );
            continue;
        }
        // Read through the folder with no link followed, so that a link put in the file's place
        // since is not read either, and whether it can run is told by the file that was read.
        let (bytes, metadata) = read_workspace_file(workspace_dir, &normalized)
            .await
            .with_context(|| format!("failed to read workspace file {}", absolute.display()))?;
        let encoding = if std::str::from_utf8(&bytes).is_ok() {
            "utf8"
        } else {
            "binary"
        };
        deletes.remove(&normalized);
        uploads.insert(
            normalized.clone(),
            UploadEntry {
                path: normalized.clone(),
                bytes,
                encoding: encoding.to_string(),
                executable: Some(is_executable(&metadata)),
            },
        );
        changed_paths.insert(normalized);
    }

    let uploads: Vec<UploadEntry> = uploads.into_values().collect();
    let deletes: Vec<String> = deletes.into_iter().collect();
    let changed_paths: Vec<String> = changed_paths.into_iter().collect();

    if uploads.is_empty() && deletes.is_empty() {
        return Ok(None);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .context("failed to build workspace commit http client")?;

    let lease_id = acquire_workspace_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        job_id,
        run_id,
    )
    .await?;

    let mut lease_released = false;
    let auto_sync_after_apply = auto_sync_after_apply_override.unwrap_or_else(git_sync_enabled);
    let result = commit_with_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        workspace_dir,
        uploads,
        &deletes,
        changed_paths,
        &local_removals,
        auto_sync_after_apply,
        progress_sender,
        local_origin.as_ref(),
        title,
    )
    .await;

    if let Err(error) = release_workspace_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
    )
    .await
    {
        warn!(?error, lease_id = %lease_id, "failed to release workspace lease after commit");
    } else {
        lease_released = true;
    }

    let mut commit_result = result?;
    commit_result.lease_id = lease_id;

    if !lease_released {
        warn!(lease_id = %lease_id, "workspace lease was not released cleanly");
    }

    Ok(Some(commit_result))
}

/// A regular file of the space's folder and its metadata, read with no link followed at its path
/// or above it ([`origin_http_server::workspace_fs::WorkspaceDir::open_file`]).
async fn read_workspace_file(
    workspace_dir: &Path,
    relative: &str,
) -> Result<(Vec<u8>, std::fs::Metadata)> {
    let workspace_dir = workspace_dir.to_path_buf();
    let relative = relative.to_string();
    let read = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
        let mut file = super::open_space_folder(&workspace_dir)?.open_file(&relative)?;
        let metadata = file.metadata()?;
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut bytes)?;
        Ok((bytes, metadata))
    })
    .await
    .context("workspace file read task failed")?;
    Ok(read?)
}

/// Where a command lane's checkpoint goes and the gates it must pass: the same job-level
/// inputs a model turn hands to `commit_to_hosted_origin`.
pub(crate) struct LaneCheckpoint<'a> {
    /// The command lane that wrote the files, such as `skills/import`. Recorded on the
    /// `origin/apply` artifact so a reader can tell the lane's checkpoint from a model turn's.
    pub(crate) lane: &'static str,
    pub(crate) commit_to_workspace: bool,
    /// The job's write scope is read-only (`read_only`, `readonly` or
    /// `coordination_required`). A model turn keeps only coordination files then, and a
    /// lane's files are never coordination files, so the lane skips its checkpoint.
    pub(crate) read_only_workspace: bool,
    pub(crate) controller_base_url: &'a Url,
    /// The verified workspace token, bound to this job's run. It does not prove the run may
    /// write: a job without the separate workspace token falls back to its controller token.
    /// The controller checks write permission again when the checkpoint asks for a lease.
    pub(crate) workspace_token: Option<&'a str>,
    pub(crate) project_id: Uuid,
    pub(crate) runtime_id: Uuid,
    pub(crate) job_id: Uuid,
    pub(crate) run_id: Option<Uuid>,
    pub(crate) workspace_dir: &'a Path,
    pub(crate) auto_sync_after_apply_override: Option<bool>,
    pub(crate) progress_sender: Option<JobMessageSender>,
    pub(crate) local_origin: Option<LocalOriginSync>,
    /// The title of the version the checkpoint saves ([`version_title`]).
    pub(crate) title: String,
}

/// A scoped local commit, captured before releasing the workspace mutation lock.
pub(crate) struct IsolatedScopeCommit {
    pub(crate) rev: Option<String>,
    pub(crate) base_rev: Option<String>,
}

/// Authorize the local origin before mutating source, then publish committed
/// work through the normal policy/recovery path without staging any live files.
/// A person may already have saved newer bytes after releasing the workspace lock.
pub(crate) async fn checkpoint_isolated_scope<F>(
    checkpoint: LaneCheckpoint<'_>,
    paths: Vec<String>,
    apply_and_commit: F,
) -> Result<CommitToOriginResult>
where
    F: FnOnce() -> Result<IsolatedScopeCommit> + Send + 'static,
{
    let token = checkpoint
        .workspace_token
        .context("isolated worker workspace token missing")?;
    let local = checkpoint
        .local_origin
        .as_ref()
        .context("isolated workers require a local origin")?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()?;
    let lease_id = acquire_workspace_lease(
        &client,
        checkpoint.controller_base_url,
        token,
        checkpoint.project_id,
        checkpoint.runtime_id,
        checkpoint.job_id,
        checkpoint.run_id,
    )
    .await?;
    let result = async {
        let access = origin_write_access(
            &client,
            checkpoint.controller_base_url,
            token,
            checkpoint.project_id,
            checkpoint.runtime_id,
            lease_id,
            Some(local),
            "isolated worker checkpoint",
        )
        .await?;
        anyhow::ensure!(
            access.token.origin_id == local.origin_id,
            "isolated worker publication requires this runtime's local origin"
        );
        // The callback acquires and owns the cross-process workspace guard.
        // Detaching a canceled request cannot release it before mutation ends.
        let commit = tokio::task::spawn_blocking(apply_and_commit)
            .await
            .context("isolated worker apply task failed")??;
        let attempted = checkpoint
            .auto_sync_after_apply_override
            .unwrap_or_else(git_sync_enabled);
        let mut result = CommitToOriginResult {
            origin_id: access.token.origin_id,
            origin_endpoint: access.endpoint.clone(),
            origin_mode: access.token.mode,
            lease_id,
            apply_rev: commit.rev.clone(),
            apply_base_rev: commit.base_rev,
            git_rev: None,
            git_base_rev: None,
            git_sync_attempted: attempted,
            git_sync_error: None,
            save: SaveReport::default(),
            paths,
            unfinished: false,
        };
        if attempted {
            match commit.rev {
                // An explicit empty selection publishes existing commits without
                // staging later edits, and retains the origin's stopping fence.
                Some(_) => {
                    settle_git_sync(
                        &mut result,
                        &client,
                        &access.endpoint,
                        &access.token.token,
                        &checkpoint.title,
                        &[],
                    )
                    .await
                }
                None => settle_git_sync_answer(
                    &mut result,
                    Err(anyhow!(
                        "workspace is not a Git checkout; files remain local"
                    )),
                ),
            }
        }
        Ok::<_, anyhow::Error>(result)
    }
    .await;
    if let Err(error) = release_workspace_lease(
        &client,
        checkpoint.controller_base_url,
        token,
        checkpoint.project_id,
        checkpoint.runtime_id,
        lease_id,
    )
    .await
    {
        warn!(?error, %lease_id, "isolated worker workspace lease was not released cleanly");
    }
    result
}

/// Hand files a command lane wrote itself, such as a skill folder from `/skills import`, to
/// the protected checkpoint a model turn's files go through, behind the same gates: the job
/// commits to the workspace, its write scope is not read-only and it has a verified
/// workspace token for its run. The controller then decides whether the run may write.
/// Returns the artifacts that record the outcome, in the shape a model turn records, with
/// the lane named on the `origin/apply` artifact.
///
/// Unlike a model turn, a checkpoint error does not fail the job: the lane's files are
/// already in place, so the error is recorded as an `origin/apply-error` artifact. A space
/// without a git remote is not an error here either: the origin applies the files and the
/// failed save is recorded as `gitSyncStatus: "failed"`, as it is for a model turn.
pub(crate) async fn checkpoint_lane_files(
    checkpoint: LaneCheckpoint<'_>,
    files: &[CodexFileDescriptor],
) -> Vec<JsonValue> {
    checkpoint_lane_files_with_report(checkpoint, files).await.0
}

/// [`checkpoint_lane_files`], also returning the "Not saved: ..." sentences
/// for the paths that did not reach canonical `main`.
pub(crate) async fn checkpoint_lane_files_with_report(
    checkpoint: LaneCheckpoint<'_>,
    files: &[CodexFileDescriptor],
) -> (Vec<JsonValue>, Vec<String>) {
    if !checkpoint.commit_to_workspace || files.is_empty() {
        return (Vec::new(), Vec::new());
    }
    if checkpoint.read_only_workspace {
        return (
            vec![json!({
                "kind": "origin/apply-skipped",
                "metadata": { "reason": "read_only_workspace" }
            })],
            Vec::new(),
        );
    }
    let Some(token) = checkpoint.workspace_token else {
        return (
            vec![json!({
                "kind": "origin/apply-skipped",
                "metadata": { "reason": "missing_controller_token" }
            })],
            Vec::new(),
        );
    };

    if let Some(sender) = checkpoint.progress_sender.as_ref() {
        let _ = sender.send(JobMessage {
            content: "Syncing workspace changes…".to_string(),
            message_type: Some("status".to_string()),
            metadata: Some(json!({
                "kind": "workspace_commit",
                "status": "started",
                "activity": super::activity_labels::runtime_status_activity("workspace_commit"),
            })),
        });
    }

    match commit_to_hosted_origin(
        checkpoint.controller_base_url,
        token,
        checkpoint.project_id,
        checkpoint.runtime_id,
        checkpoint.job_id,
        checkpoint.run_id,
        checkpoint.workspace_dir,
        files,
        checkpoint.auto_sync_after_apply_override,
        checkpoint.progress_sender.clone(),
        checkpoint.local_origin,
        &checkpoint.title,
    )
    .await
    {
        Ok(Some(result)) => {
            if let Some(sender) = checkpoint.progress_sender.as_ref() {
                let _ = sender.send(super::workspace_commit_progress_message(&result));
            }
            (
                vec![super::origin_apply_artifact(&result, Some(checkpoint.lane))],
                result.not_saved_sentences(),
            )
        }
        Ok(None) => (Vec::new(), Vec::new()),
        Err(error) => {
            warn!(
                ?error,
                project_id = %checkpoint.project_id,
                job_id = %checkpoint.job_id,
                "command lane workspace checkpoint failed; the files stay on this machine"
            );
            let paths = files
                .iter()
                .filter(|file| !file.is_read_reference())
                .map(|file| file.workspace_path.clone())
                .collect::<Vec<_>>();
            (
                vec![json!({
                    "kind": "origin/apply-error",
                    "metadata": { "error": error.to_string() }
                })],
                SaveReport::default().not_saved_sentences(&paths, Some(&error.to_string())),
            )
        }
    }
}

/// Acquire the workspace lease for a checkpoint, waiting briefly while
/// another writer holds it.
async fn acquire_workspace_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
) -> Result<Uuid> {
    let mut delays = LEASE_CONFLICT_RETRY_DELAYS.iter();
    loop {
        match acquire_workspace_lease_once(
            client,
            controller_base_url,
            controller_token,
            project_id,
            runtime_id,
            job_id,
            run_id,
        )
        .await
        {
            Ok(lease_id) => return Ok(lease_id),
            Err(error @ LeaseAcquireError::Conflict(_)) => match delays.next() {
                Some(delay) => tokio::time::sleep(*delay).await,
                None => return Err(error.into()),
            },
            Err(error) => return Err(error.into()),
        }
    }
}

/// How long a turn folder's save waits for the workspace lease
/// (docs/Local-Engine-Turns.md 11.23): another Claude Code turn of this
/// computer is often saving at the same moment, and a save that publishes
/// holds the lease for seconds, longer than [`LEASE_CONFLICT_RETRY_DELAYS`]
/// wait.
const TURN_FOLDER_LEASE_WAIT: Duration = Duration::from_secs(120);

/// [`acquire_workspace_lease`], trying again while another writer holds the
/// lease, for at most `wait`, every 250 ms at first and every 2 s at most.
#[allow(clippy::too_many_arguments)]
async fn acquire_workspace_lease_within(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
    wait: Duration,
) -> Result<Uuid> {
    let deadline = tokio::time::Instant::now() + wait;
    let mut delay = Duration::from_millis(250);
    loop {
        match acquire_workspace_lease_once(
            client,
            controller_base_url,
            controller_token,
            project_id,
            runtime_id,
            job_id,
            run_id,
        )
        .await
        {
            Ok(lease_id) => return Ok(lease_id),
            Err(error @ LeaseAcquireError::Conflict(_)) => {
                if tokio::time::Instant::now() + delay > deadline {
                    return Err(error.into());
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(2));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

#[derive(Debug, thiserror::Error)]
enum LeaseAcquireError {
    #[error("workspace lease conflict: {0}")]
    Conflict(String),
    /// The controller does not let this job write the space (403): no later
    /// try of the same job gets the lease either.
    #[error("workspace lease acquire failed (403 Forbidden): {0}")]
    Refused(String),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

async fn acquire_workspace_lease_once(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
) -> std::result::Result<Uuid, LeaseAcquireError> {
    let url = controller_base_url
        .join("/lease/acquire")
        .context("controller base URL invalid for lease acquire")?;

    let metadata = json!({
        "source": "runtime-agent",
        "jobId": job_id.to_string(),
        "runId": run_id.map(|value| value.to_string()),
        "runtimeId": runtime_id.to_string(),
    });

    let body = LeaseAcquireRequest {
        project_id: project_id.to_string(),
        runtime_id: Some(runtime_id.to_string()),
        lease_seconds: Some(120),
        metadata: Some(metadata),
    };

    let response = client
        .post(url)
        .bearer_auth(controller_token)
        .json(&body)
        .send()
        .await
        .context("workspace lease acquire request failed")?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();

    if status == StatusCode::CONFLICT {
        return Err(LeaseAcquireError::Conflict(text));
    }
    if status == StatusCode::FORBIDDEN {
        return Err(LeaseAcquireError::Refused(text));
    }
    if !status.is_success() {
        return Err(anyhow!("workspace lease acquire failed ({}): {}", status, text).into());
    }

    let parsed: LeaseResponse =
        serde_json::from_str(&text).context("failed to parse lease acquire response")?;
    Ok(parsed.lease_id)
}

async fn release_workspace_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
) -> Result<()> {
    let url = controller_base_url
        .join("/lease/release")
        .context("controller base URL invalid for lease release")?;

    let body = LeaseReleaseRequest {
        lease_id: lease_id.to_string(),
        project_id: project_id.to_string(),
        runtime_id: Some(runtime_id.to_string()),
        status: Some("released".to_string()),
    };

    let response = client
        .post(url)
        .bearer_auth(controller_token)
        .json(&body)
        .send()
        .await
        .context("workspace lease release request failed")?;

    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        bail!("workspace lease release failed ({}): {}", status, text);
    }

    Ok(())
}

/// An `fs.write` origin token for the leased workspace and the endpoint to
/// use it on.
struct OriginWriteAccess {
    token: OriginAccessTokenResponse,
    endpoint: String,
    /// This process hosts the origin, which serves the space's folder here.
    endpoint_is_local: bool,
    /// The origin is the one this process hosts, whichever endpoint reaches it (the token's too,
    /// when this process names none): what its `/apply` writes or deletes lands in the folder the
    /// runtime works in.
    serves_this_folder: bool,
}

/// Mint an `fs.write` origin token under `lease_id` and pick the endpoint:
/// this process's own listener when the controller selected the origin it
/// hosts, otherwise the controller-provided endpoint.
#[allow(clippy::too_many_arguments)]
async fn origin_write_access(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
    local_origin: Option<&LocalOriginSync>,
    purpose: &'static str,
) -> Result<OriginWriteAccess> {
    let access_token_url = controller_base_url
        .join("/access_token")
        .context("controller base URL invalid for origin access token")?;
    let access_body = OriginAccessTokenRequest {
        project_id: project_id.to_string(),
        protocol: "http".to_string(),
        scopes: vec!["fs.write".to_string()],
        lease_id: lease_id.to_string(),
        prefer_runtime: runtime_id.to_string(),
    };

    let response = client
        .post(access_token_url)
        .bearer_auth(controller_token)
        .json(&access_body)
        .send()
        .await
        .context("origin access token request failed")?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!("origin access token failed ({}): {}", status, text);
    }

    let token: OriginAccessTokenResponse =
        serde_json::from_str(&text).context("failed to parse origin access token response")?;

    let (endpoint, endpoint_is_local) =
        resolve_origin_sync_endpoint(token.origin_id, token.endpoint.as_str(), local_origin);
    if endpoint.is_empty() {
        bail!("origin access token response missing endpoint");
    }
    if endpoint_is_local {
        info!(
            origin_id = %token.origin_id,
            endpoint = %endpoint,
            purpose,
            "targeting the origin hosted by this runtime; using the local listener instead of the tunnel"
        );
    }
    let serves_this_folder = local_origin.is_some_and(|local| local.origin_id == token.origin_id);
    Ok(OriginWriteAccess {
        token,
        endpoint,
        endpoint_is_local,
        serves_this_folder,
    })
}

#[allow(clippy::too_many_arguments)]
async fn git_sync_with_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
    message: &str,
    local_origin: Option<&LocalOriginSync>,
) -> Result<GitSyncOutcome> {
    let access = origin_write_access(
        client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        local_origin,
        "git sync",
    )
    .await?;

    let url = format!("{}/git/sync", access.endpoint);
    let body = OriginGitSyncRequest {
        message: Some(message.to_string()),
        ..OriginGitSyncRequest::default()
    };

    let response = client
        .post(url)
        .bearer_auth(&access.token.token)
        .json(&body)
        .send()
        .await
        .context("origin git sync request failed")?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let parsed = OriginSaveResponse::parse(&text);

    if parsed.is_not_saved() {
        let message = parsed
            .error
            .clone()
            .unwrap_or_else(|| format!("{}: {}", status, text.trim()));
        return Ok(GitSyncOutcome::NotSaved {
            message,
            report: parsed.save_report(),
        });
    }

    if parsed.is_workspace_stopping() {
        return Ok(GitSyncOutcome::Stopping {
            message: parsed
                .error
                .clone()
                .unwrap_or_else(|| "the workspace is stopping".to_string()),
        });
    }

    if parsed.is_dismissal_not_applied() {
        // Not a merge conflict: nothing for the agent to resolve here.
        return Ok(GitSyncOutcome::Failed {
            message: parsed.error.clone().unwrap_or_else(|| {
                "dismissed recovery work could not be taken off this workspace's branch, so nothing was saved".to_string()
            }),
        });
    }

    if status == StatusCode::CONFLICT {
        return Ok(GitSyncOutcome::Conflict { message: text });
    }

    if !status.is_success() {
        return Ok(GitSyncOutcome::Failed {
            message: format!("{}: {}", status, text.trim()),
        });
    }

    Ok(GitSyncOutcome::Synced {
        rev: parsed.rev.clone(),
        report: parsed.save_report(),
    })
}

#[allow(clippy::too_many_arguments)]
async fn commit_with_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
    workspace_dir: &Path,
    mut uploads: Vec<UploadEntry>,
    deletes: &[String],
    mut paths: Vec<String>,
    local_removals: &[String],
    auto_sync_after_apply: bool,
    progress_sender: Option<JobMessageSender>,
    local_origin: Option<&LocalOriginSync>,
    title: &str,
) -> Result<CommitToOriginResult> {
    let OriginWriteAccess {
        token,
        endpoint,
        endpoint_is_local,
        serves_this_folder,
    } = origin_write_access(
        client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        local_origin,
        "workspace apply",
    )
    .await?;
    let deletes = if serves_this_folder {
        deletes_the_folder_lacks(workspace_dir, deletes)
    } else {
        deletes.to_vec()
    };

    if let Some(sender) = progress_sender.as_ref() {
        let _ = sender.send(JobMessage {
            content: "Applying changes to workspace…".to_string(),
            message_type: Some("status".to_string()),
            metadata: Some(json!({
              "kind": "workspace_commit",
              "status": "applying",
              "endpoint": endpoint,
            })),
        });
    }

    // The turn worked in the very folder this process's own origin writes to.
    // Its files have their marks there, and what that holds by now and these
    // bytes are not is a newer edit, which stays, and `/git/sync` then saves
    // it.
    if endpoint_is_local {
        uploads.iter_mut().for_each(|entry| entry.executable = None);
    }
    let archive_bytes = build_zip_archive(&uploads)?;
    let expected = endpoint_is_local.then(|| {
        let written = uploads.iter().map(|entry| {
            let oid = origin_http_server::workspace_git::blob_oid(&entry.bytes);
            (entry.path.clone(), Some(oid))
        });
        let deleted = deletes.iter().map(|path| (path.clone(), None));
        written.chain(deleted).collect()
    });
    let manifest = ApplyManifest {
        project_id: project_id.to_string(),
        lease_id: token
            .lease_id
            .clone()
            .or_else(|| Some(lease_id.to_string())),
        files: uploads
            .iter()
            .map(|entry| ApplyManifestFile {
                path: entry.path.clone(),
                size: entry.bytes.len() as u64,
                encoding: entry.encoding.clone(),
            })
            .collect(),
        deletes,
        generated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        expected,
        keep_changed: endpoint_is_local,
    };

    let apply_url = format!("{}/apply", endpoint);
    let manifest_json = serde_json::to_vec(&manifest).context("failed to encode apply manifest")?;

    let text = send_origin_apply_with_retry(
        client,
        &apply_url,
        &token.token,
        &manifest_json,
        &archive_bytes,
    )
    .await?;

    let apply_response: OriginApplyResponse = serde_json::from_str(&text).unwrap_or_default();

    if !apply_response.kept_paths.is_empty() {
        info!(
            paths = ?apply_response.kept_paths,
            "files changed after this save read them; the folder keeps its newer versions"
        );
    }

    let mut result = CommitToOriginResult {
        origin_id: token.origin_id,
        origin_endpoint: endpoint.clone(),
        origin_mode: token.mode.clone(),
        lease_id,
        apply_rev: apply_response.rev,
        apply_base_rev: apply_response.base_rev,
        git_rev: None,
        git_base_rev: None,
        git_sync_attempted: auto_sync_after_apply,
        git_sync_error: None,
        save: SaveReport::default(),
        paths: Vec::new(),
        unfinished: false,
    };
    if auto_sync_after_apply {
        // The import already moved these files out of the checkout. Never
        // ask /apply to delete them, or send them to a different machine.
        if serves_this_folder && !local_removals.is_empty() {
            paths.extend(deletes_the_folder_lacks(workspace_dir, local_removals));
            paths.sort();
            paths.dedup();
        }
        settle_git_sync(&mut result, client, &endpoint, &token.token, title, &paths).await;
        if result.git_sync_error.is_some() {
            warn!(project_id = %project_id, "the save after the apply did not reach the saved history");
        }
    }
    result.paths = paths;
    Ok(result)
}

/// How many times a turn folder's save reads the space's folder again after
/// the origin refused its apply because a path changed meanwhile (409).
const TURN_FOLDER_SAVE_ATTEMPTS: usize = 3;

/// A Claude Code turn's folder of its own and the space's folder it saves to
/// (`turn_folder`, docs/Local-Engine-Turns.md 11.23).
pub(crate) struct TurnFolderSave<'a> {
    pub(crate) turn_folder: &'a super::turn_folder::TurnFolder,
    pub(crate) space_folder: &'a Path,
    /// What the turn found at each path it changed, from its first tree.
    pub(crate) found: &'a BTreeMap<String, super::turn_folder::BaseEntry>,
    /// The turn's agent, which a merge names.
    pub(crate) agent: &'a str,
}

/// What a turn folder's save did.
#[derive(Debug, Default)]
pub(crate) struct TurnFolderSaved {
    /// The save's result, when it applied anything.
    pub(crate) result: Option<CommitToOriginResult>,
    /// The paths it saved (written or removed), merged ones included.
    pub(crate) saved: Vec<String>,
    /// The paths whose content is the turn's change merged with the space's.
    pub(crate) merged: Vec<String>,
    /// The paths the space changed too, which it keeps: the turn's version is
    /// kept aside.
    pub(crate) kept: Vec<String>,
}

/// The save of a turn that worked in a folder of its own (11.23): under the
/// workspace lease, as every save, it sends what `turn_folder::plan_merge`
/// plans, each path with the blob id the space's folder holds there as
/// `expected`. When the space's folder changes between the read and the
/// apply, the origin refuses with 409 and the save plans again, up to
/// [`TURN_FOLDER_SAVE_ATTEMPTS`] times. `/git/sync` then publishes what was
/// applied, as for every save.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn save_turn_folder(
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    run_id: Option<Uuid>,
    folders: TurnFolderSave<'_>,
    files: &[CodexFileDescriptor],
    progress_sender: Option<JobMessageSender>,
    local_origin: Option<LocalOriginSync>,
    title: &str,
) -> Result<TurnFolderSaved> {
    if files.is_empty() {
        return Ok(TurnFolderSaved::default());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .context("failed to build workspace commit http client")?;
    let lease_id = acquire_workspace_lease_within(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        job_id,
        run_id,
        TURN_FOLDER_LEASE_WAIT,
    )
    .await?;
    let saved = save_turn_folder_with_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        &folders,
        files,
        progress_sender,
        local_origin.as_ref(),
        title,
    )
    .await;
    if let Err(error) = release_workspace_lease(
        &client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
    )
    .await
    {
        warn!(?error, lease_id = %lease_id, "failed to release workspace lease after a turn folder's save");
    }
    let mut saved = saved?;
    if let Some(result) = saved.result.as_mut() {
        result.lease_id = lease_id;
    }
    Ok(saved)
}

#[allow(clippy::too_many_arguments)]
async fn save_turn_folder_with_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
    folders: &TurnFolderSave<'_>,
    files: &[CodexFileDescriptor],
    progress_sender: Option<JobMessageSender>,
    local_origin: Option<&LocalOriginSync>,
    title: &str,
) -> Result<TurnFolderSaved> {
    let OriginWriteAccess {
        token, endpoint, ..
    } = origin_write_access(
        client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        local_origin,
        "a turn folder's save",
    )
    .await?;
    if let Some(sender) = progress_sender.as_ref() {
        let _ = sender.send(JobMessage {
            content: "Applying changes to workspace…".to_string(),
            message_type: Some("status".to_string()),
            metadata: Some(json!({
              "kind": "workspace_commit",
              "status": "applying",
              "endpoint": endpoint,
            })),
        });
    }
    let apply_url = format!("{}/apply", endpoint);
    let mut attempt = 0;
    let (plan, apply_response) = loop {
        attempt += 1;
        let plan = super::turn_folder::plan_merge(
            folders.turn_folder,
            folders.space_folder,
            files,
            folders.found,
            folders.agent,
        )
        .await?;
        if plan.writes.is_empty() && plan.deletes.is_empty() {
            break (plan, None);
        }
        let uploads: Vec<UploadEntry> = plan
            .writes
            .iter()
            .map(|(path, bytes)| {
                let executable = std::fs::symlink_metadata(folders.turn_folder.path().join(path))
                    .is_ok_and(|metadata| is_executable(&metadata));
                let found = folders.found.get(path);
                UploadEntry {
                    path: path.clone(),
                    encoding: if std::str::from_utf8(bytes).is_ok() {
                        "utf8"
                    } else {
                        "binary"
                    }
                    .to_string(),
                    bytes: bytes.clone(),
                    // Only as the turn changed it: the space's may be newer.
                    executable: found
                        .is_none_or(|found| found.runnable != executable)
                        .then_some(executable),
                }
            })
            .collect();
        let archive_bytes = build_zip_archive(&uploads)?;
        let manifest = ApplyManifest {
            project_id: project_id.to_string(),
            lease_id: token
                .lease_id
                .clone()
                .or_else(|| Some(lease_id.to_string())),
            files: uploads
                .iter()
                .map(|entry| ApplyManifestFile {
                    path: entry.path.clone(),
                    size: entry.bytes.len() as u64,
                    encoding: entry.encoding.clone(),
                })
                .collect(),
            deletes: plan.deletes.clone(),
            generated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            expected: Some(plan.expected.clone()),
            keep_changed: false,
        };
        let manifest_json =
            serde_json::to_vec(&manifest).context("failed to encode apply manifest")?;
        match send_origin_apply_with_retry(
            client,
            &apply_url,
            &token.token,
            &manifest_json,
            &archive_bytes,
        )
        .await
        {
            Ok(text) => break (plan, Some(text)),
            Err(error)
                if attempt < TURN_FOLDER_SAVE_ATTEMPTS
                    && error
                        .downcast_ref::<OriginApplyRefused>()
                        .is_some_and(|refused| refused.status == StatusCode::CONFLICT) =>
            {
                info!(
                    attempt,
                    "the space's folder changed while a turn folder's save was planned; it reads again"
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(error) => return Err(error),
        }
    };
    let mut saved: Vec<String> = plan
        .writes
        .iter()
        .map(|(path, _)| path.clone())
        .chain(plan.deletes.iter().cloned())
        .collect();
    saved.sort();
    let mut outcome = TurnFolderSaved {
        result: None,
        saved: saved.clone(),
        merged: plan.merged,
        kept: plan.kept,
    };
    let Some(text) = apply_response else {
        return Ok(outcome);
    };
    let apply_response: OriginApplyResponse = serde_json::from_str(&text).unwrap_or_default();
    let mut result = CommitToOriginResult {
        origin_id: token.origin_id,
        origin_endpoint: endpoint.clone(),
        origin_mode: token.mode.clone(),
        lease_id,
        apply_rev: apply_response.rev,
        apply_base_rev: apply_response.base_rev,
        git_rev: None,
        git_base_rev: None,
        git_sync_attempted: false,
        git_sync_error: None,
        save: SaveReport::default(),
        paths: saved.clone(),
        unfinished: false,
    };
    if git_sync_enabled() {
        result.git_sync_attempted = true;
        settle_git_sync(&mut result, client, &endpoint, &token.token, title, &saved).await;
        if result.git_sync_error.is_some() {
            warn!(project_id = %project_id, "the save after a turn folder's apply did not reach the saved history");
        }
    }
    outcome.result = Some(result);
    Ok(outcome)
}

/// The pre-turn refresh and rolling saves use the same request budget.
/// Build within the job so the transport never outlives that job's environment.
pub(super) fn workspace_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(PRE_TURN_REFRESH_TIMEOUT)
        .build()
}

/// Where the refresh before a turn goes and with what credential.
#[derive(Clone)]
pub(crate) struct PreTurnRefresh<'a> {
    /// This job's rolling-save pool, if available. Authorization is per request.
    pub(crate) refresh_client: Option<&'a reqwest::Client>,
    pub(crate) controller_base_url: &'a Url,
    /// The job's verified workspace token. Without it (or without a lease)
    /// only the read-only refresh can run.
    pub(crate) workspace_token: Option<&'a str>,
    pub(crate) project_id: Uuid,
    pub(crate) runtime_id: Uuid,
    pub(crate) job_id: Uuid,
    pub(crate) run_id: Option<Uuid>,
    /// The origin this process hosts. The refresh only ever moves this
    /// runtime's own checkout.
    pub(crate) local_origin: Option<LocalOriginSync>,
    /// The workspace has a canonical remote to refresh from.
    pub(crate) has_git_remote: bool,
}

/// What the refresh before a turn did. It never fails the turn.
#[derive(Debug, Clone, Default)]
pub(crate) struct PreTurnRefreshOutcome {
    /// `refresh` (under a workspace lease), `read_only` (no lease: fetch and
    /// follow `main` only when nothing local is unpublished), `skipped` or
    /// `failed`.
    pub(crate) mode: &'static str,
    pub(crate) response: Option<OriginSaveResponse>,
    pub(crate) error: Option<String>,
    /// Why no workspace lease was used, when the read-only refresh ran.
    pub(crate) lease_error: Option<String>,
    pub(crate) skipped_reason: Option<&'static str>,
    /// The controller refused this job the workspace lease (403): it may not
    /// write the space, so its save at the end of the turn is refused too.
    pub(crate) saves_refused: bool,
}

impl PreTurnRefreshOutcome {
    fn skipped(reason: &'static str, lease_error: Option<String>) -> Self {
        Self {
            mode: "skipped",
            skipped_reason: Some(reason),
            lease_error,
            ..Self::default()
        }
    }

    fn failed(error: String, lease_error: Option<String>) -> Self {
        Self {
            mode: "failed",
            error: Some(error),
            lease_error,
            ..Self::default()
        }
    }

    /// The commit of `main` an unsaved change in the folder kept it from
    /// moving to. Everything the folder saved is in `main`.
    pub(crate) fn held_back_from(&self) -> Option<&str> {
        self.response
            .as_ref()
            .filter(|response| response.checkout_moved == Some(false) && response.failure.is_none())
            .and_then(|response| response.rev.as_deref())
    }

    /// Where `again`, a second refresh, moved the folder. The rest of this
    /// report stands: it says what the first one could not save.
    pub(crate) fn moved_by(&mut self, again: Self) {
        if let (Some(response), Some(again)) = (self.response.as_mut(), again.response)
            && again.checkout_moved == Some(true)
        {
            response.rev = again.rev;
            response.checkout_moved = again.checkout_moved;
        }
    }

    /// The `origin/refresh` artifact recorded on the turn.
    pub(crate) fn artifact(&self) -> JsonValue {
        let response = self.response.clone().unwrap_or_default();
        json!({
            "kind": "origin/refresh",
            "metadata": {
                "mode": self.mode,
                "skippedReason": self.skipped_reason,
                "rev": response.rev,
                "baseRev": response.base_rev,
                "gitSyncStatus": response.git_sync_status,
                "checkoutMoved": response.checkout_moved,
                "recoveryRef": response.recovery_ref,
                "conflictedPaths": response.conflicted_paths,
                "rejectedPaths": response.rejected_paths,
                "unpushedRefs": response.unpushed_refs,
                "failure": response.failure,
                "error": self.error,
                "leaseError": self.lease_error,
            }
        })
    }

    /// Work from an earlier turn the refresh could not bring onto `main`.
    pub(crate) fn not_saved_sentences(&self) -> Vec<String> {
        self.response
            .as_ref()
            .map(|response| response.save_report().not_saved_sentences(&[], None))
            .unwrap_or_default()
    }
}

/// Before a turn, bring this runtime's checkout up to date with canonical
/// `main`: under a workspace lease, `POST /git/sync {mode: "refresh"}` pushes
/// parked work, publishes commits left on the local branch and moves the
/// checkout to `main`. When no lease can be had (a read-only run, or someone
/// else holds it), the origin hosted by this process fetches with its own
/// read credential and moves the checkout only when nothing local is
/// unpublished. Failures are recorded, never fatal. A lease the controller
/// refuses this job outright is recorded as `saves_refused`: its save would
/// be refused too, so a turn that must write files ends before its model
/// runs (`jobs::turn_that_cannot_save`).
pub(crate) async fn refresh_before_turn(params: PreTurnRefresh<'_>) -> PreTurnRefreshOutcome {
    if !params.has_git_remote {
        return PreTurnRefreshOutcome::skipped("no_git_remote", None);
    }
    let Some(local_origin) = params.local_origin.as_ref() else {
        return PreTurnRefreshOutcome::skipped("no_local_origin", None);
    };

    let mut saves_refused = false;
    let lease_error = match params.workspace_token {
        None => Some("missing workspace token".to_string()),
        Some(token) => {
            let client = match params
                .refresh_client
                .cloned()
                .map_or_else(workspace_client, Ok)
            {
                Ok(client) => client,
                Err(error) => {
                    return PreTurnRefreshOutcome::failed(error.to_string(), None);
                }
            };
            match acquire_workspace_lease_once(
                &client,
                params.controller_base_url,
                token,
                params.project_id,
                params.runtime_id,
                params.job_id,
                params.run_id,
            )
            .await
            {
                Ok(lease_id) => {
                    let result = refresh_with_lease(
                        &client,
                        params.controller_base_url,
                        token,
                        params.project_id,
                        params.runtime_id,
                        lease_id,
                        local_origin,
                    )
                    .await;
                    if let Err(error) = release_workspace_lease(
                        &client,
                        params.controller_base_url,
                        token,
                        params.project_id,
                        params.runtime_id,
                        lease_id,
                    )
                    .await
                    {
                        warn!(?error, lease_id = %lease_id, "failed to release workspace lease after the pre-turn refresh");
                    }
                    return match result {
                        Ok(Some(response)) => PreTurnRefreshOutcome {
                            mode: "refresh",
                            response: Some(response),
                            ..PreTurnRefreshOutcome::default()
                        },
                        Ok(None) => PreTurnRefreshOutcome::skipped("origin_not_local", None),
                        Err(error) => PreTurnRefreshOutcome::failed(format!("{error:#}"), None),
                    };
                }
                Err(error) => {
                    saves_refused = matches!(error, LeaseAcquireError::Refused(_));
                    Some(error.to_string())
                }
            }
        }
    };

    let outcome = match local_origin.read_only_refresh.as_ref() {
        None => PreTurnRefreshOutcome::skipped("no_read_only_refresh", lease_error),
        Some(refresh) => {
            match tokio::time::timeout(PRE_TURN_REFRESH_TIMEOUT, refresh.run()).await {
                Ok(Ok(report)) => PreTurnRefreshOutcome {
                    mode: "read_only",
                    response: Some(OriginSaveResponse::from_value(report)),
                    lease_error,
                    ..PreTurnRefreshOutcome::default()
                },
                Ok(Err(error)) => PreTurnRefreshOutcome::failed(format!("{error:#}"), lease_error),
                Err(_) => PreTurnRefreshOutcome::failed(
                    "the read-only refresh timed out".to_string(),
                    lease_error,
                ),
            }
        }
    };
    PreTurnRefreshOutcome {
        saves_refused,
        ..outcome
    }
}

/// `POST /git/sync {mode: "refresh"}` on this runtime's own origin. `None`
/// when the controller selected another origin: the refresh never moves a
/// checkout this runtime does not host.
async fn refresh_with_lease(
    client: &reqwest::Client,
    controller_base_url: &Url,
    controller_token: &str,
    project_id: Uuid,
    runtime_id: Uuid,
    lease_id: Uuid,
    local_origin: &LocalOriginSync,
) -> Result<Option<OriginSaveResponse>> {
    let access = origin_write_access(
        client,
        controller_base_url,
        controller_token,
        project_id,
        runtime_id,
        lease_id,
        Some(local_origin),
        "pre-turn refresh",
    )
    .await?;
    if access.token.origin_id != local_origin.origin_id {
        return Ok(None);
    }
    let response = client
        .post(format!("{}/git/sync", access.endpoint))
        .bearer_auth(&access.token.token)
        .json(&OriginGitSyncRequest {
            mode: Some("refresh".to_string()),
            ..OriginGitSyncRequest::default()
        })
        .send()
        .await
        .context("origin refresh request failed")?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let details = text.trim();
        if details.is_empty() {
            bail!("origin refresh failed ({status})");
        }
        bail!("origin refresh failed ({status}): {details}");
    }
    Ok(Some(OriginSaveResponse::parse(&text)))
}

async fn send_origin_apply_with_retry(
    client: &reqwest::Client,
    apply_url: &str,
    token: &str,
    manifest_json: &[u8],
    archive_bytes: &[u8],
) -> Result<String> {
    for attempt in 1..=ORIGIN_APPLY_MAX_ATTEMPTS {
        let form = reqwest::multipart::Form::new()
            .part(
                "manifest",
                reqwest::multipart::Part::bytes(manifest_json.to_vec())
                    .file_name("manifest.json")
                    .mime_str("application/json")
                    .context("failed to build manifest multipart part")?,
            )
            .part(
                "archive",
                reqwest::multipart::Part::bytes(archive_bytes.to_vec())
                    .file_name("workspace.zip")
                    .mime_str("application/zip")
                    .context("failed to build archive multipart part")?,
            );

        let response = client
            .post(apply_url)
            .bearer_auth(token)
            .multipart(form)
            .send()
            .await
            .context("origin apply request failed")?;

        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if status.is_success() {
            return Ok(text);
        }
        if attempt == ORIGIN_APPLY_MAX_ATTEMPTS || !should_retry_origin_apply(status, &text) {
            return Err(anyhow::Error::new(OriginApplyRefused {
                status,
                body: text,
            }));
        }

        warn!(
            attempt,
            max_attempts = ORIGIN_APPLY_MAX_ATTEMPTS,
            "origin apply proxy was temporarily unavailable; retrying"
        );
        tokio::time::sleep(ORIGIN_APPLY_RETRY_DELAY).await;
    }

    unreachable!("bounded origin apply retry loop always returns")
}

/// The deletions the origin this runtime hosts may carry out: those the folder holds nothing
/// for, in any spelling. That origin serves the folder the turn ran in, where the turn already
/// deleted what it deleted, so a deletion the folder still holds is one `git status` reports
/// for a name the turn kept or reused: a file the turn replaced with a folder (`a`, now the
/// folder's name), the old name of a case-only rename on a disk that tells case apart
/// (`Foo.txt` beside the new `foo.txt`, one name to the origin), or a path inside a folder the
/// turn replaced with a file (`b/x` below the file `b`, which the origin will not reach
/// through). Carried out, it would delete the turn's new work or fail the save. Left out, it
/// stays among the save's paths, and the git sync that follows the apply records each as the
/// folder holds it.
fn deletes_the_folder_lacks(workspace_dir: &Path, deletes: &[String]) -> Vec<String> {
    let mut folder = FolderNames::default();
    let (held, lacked): (Vec<&String>, Vec<&String>) = deletes
        .iter()
        .partition(|path| folder.holds(workspace_dir, path));
    if let Some(first) = held.first() {
        info!(
            held = held.len(),
            first = %first,
            "the folder still holds deleted paths; leaving them to the git sync"
        );
    }
    lacked.into_iter().cloned().collect()
}

/// The entries of a folder's directories by their [`portable_key`], each directory read once.
#[derive(Default)]
pub(super) struct FolderNames {
    /// Each entry as its path and whether it is a directory (a symbolic link is not one).
    /// `None` for a directory that could not be read.
    listings: HashMap<PathBuf, Option<HashMap<String, Vec<(PathBuf, bool)>>>>,
}

impl FolderNames {
    /// Whether the folder at `root` holds `relative` (a normalized path) in some spelling, or
    /// something other than a directory where one of its parents would be. A directory that
    /// cannot be read counts as holding it.
    pub(super) fn holds(&mut self, root: &Path, relative: &str) -> bool {
        let mut parents = vec![root.to_path_buf()];
        let mut names = relative.split('/').peekable();
        while let Some(name) = names.next() {
            let key = portable_key(name);
            let mut found = Vec::new();
            for parent in &parents {
                let Some(entries) = self.entries(parent) else {
                    return true;
                };
                found.extend(entries.get(&key).into_iter().flatten().cloned());
            }
            if found.is_empty() {
                return false;
            }
            if names.peek().is_none() || found.iter().any(|(_, is_dir)| !is_dir) {
                return true;
            }
            parents = found.into_iter().map(|(path, _)| path).collect();
        }
        false
    }

    fn entries(&mut self, dir: &Path) -> Option<&HashMap<String, Vec<(PathBuf, bool)>>> {
        self.listings
            .entry(dir.to_path_buf())
            .or_insert_with(|| {
                let mut entries = HashMap::<String, Vec<(PathBuf, bool)>>::new();
                for entry in std::fs::read_dir(dir).ok()? {
                    let entry = entry.ok()?;
                    let is_dir = entry.file_type().ok()?.is_dir();
                    entries
                        .entry(portable_key(&entry.file_name().to_string_lossy()))
                        .or_default()
                        .push((entry.path(), is_dir));
                }
                Some(entries)
            })
            .as_ref()
    }
}

fn build_zip_archive(files: &[UploadEntry]) -> Result<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let options = FileOptions::<()>::default().compression_method(CompressionMethod::Deflated);
        let mut unique_files = BTreeMap::<String, &UploadEntry>::new();
        for entry in files {
            let archive_path = normalize_upload_archive_path(&entry.path)
                .with_context(|| format!("failed to package workspace file {}", entry.path))?;
            unique_files.insert(archive_path, entry);
        }
        for (archive_path, entry) in unique_files {
            let options = match entry.executable {
                Some(true) => options.unix_permissions(0o755),
                Some(false) => options.unix_permissions(0o644),
                None => options.external_attributes(0),
            };
            zip.start_file(archive_path.as_str(), options)
                .with_context(|| format!("failed to package workspace file {}", archive_path))?;
            zip.write_all(&entry.bytes)
                .with_context(|| format!("failed to package workspace file {}", archive_path))?;
        }
        zip.finish()
            .context("failed to package workspace changes")?;
    }
    Ok(cursor.into_inner())
}

fn normalize_upload_archive_path(path: &str) -> Result<String> {
    let Some(normalized) = normalize_relative_path(path) else {
        bail!("invalid workspace file path");
    };
    if is_reserved_path(&normalized) {
        bail!("reserved workspace file path");
    }
    Ok(normalized)
}

/// `POST /git/sync {paths}`, titling the version `title` ([`version_title`]).
/// The title always goes: an origin older than the plain titles names the
/// person in a save that comes without one. A `not_saved` answer (409 or 503
/// with the report) is returned as a response, not an error, so the caller
/// can say where the work is kept.
async fn try_git_sync(
    client: &reqwest::Client,
    endpoint: &str,
    origin_token: &str,
    title: &str,
    paths: &[String],
    save_id: &str,
) -> Result<OriginSaveResponse> {
    let body = OriginGitSyncRequest {
        message: Some(title.to_string()),
        paths: Some(paths.to_vec()),
        save_id: Some(save_id.to_string()),
        ..Default::default()
    };
    let url = format!("{}/git/sync", endpoint.trim_end_matches('/'));
    let response = client
        .post(url)
        .bearer_auth(origin_token)
        .json(&body)
        .timeout(GIT_SYNC_TIMEOUT)
        .send()
        .await
        .context("origin git sync request failed")?;

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let parsed = OriginSaveResponse::parse(&text);
    if !status.is_success() {
        if parsed.is_not_saved() {
            return Ok(parsed);
        }
        if parsed.is_workspace_stopping() {
            // Not a conflict: a stop has already kept this work on recovery
            // refs, and the save waits for the next start.
            bail!(
                "not saved now: the workspace is stopping and its work is kept on recovery refs until it restarts"
            );
        }
        if parsed.is_dismissal_not_applied() {
            bail!(
                "not saved: dismissed recovery work could not be taken off this workspace's branch"
            );
        }
        let details = text.trim();
        if details.is_empty() {
            bail!("origin git sync failed ({status})");
        }
        bail!("origin git sync failed ({status}): {details}");
    }
    Ok(parsed)
}

/// A save's `/git/sync`, settled into `result`. The origin runs a save whose
/// publish has begun to its end whether or not anyone still waits, and keeps
/// its answer under the save's own id: under load a turn's save reached
/// `main` after the runtime gave up waiting, and its reply said "Not saved: …
/// send /sync to try again" of a map History held. So a sync that gives no
/// answer in time ([`GIT_SYNC_TIMEOUT`]) says nothing until the origin is
/// asked for that save's answer again ([`git_sync_answer`]): a save that
/// reached `main`, or that the saved history refused for good, reads as if it
/// had answered in time; one that did not finish, or that the origin can't
/// tell of, is [`CommitToOriginResult::unfinished`].
async fn settle_git_sync(
    result: &mut CommitToOriginResult,
    client: &reqwest::Client,
    endpoint: &str,
    origin_token: &str,
    title: &str,
    paths: &[String],
) {
    let save_id = Uuid::new_v4().to_string();
    let mut sync = try_git_sync(client, endpoint, origin_token, title, paths, &save_id).await;
    if sync.as_ref().is_err_and(gave_no_answer_in_time) {
        match git_sync_answer(client, endpoint, origin_token, &save_id).await {
            Some(answer) => {
                // A refusal a later try may get past (the saved history could
                // not be reached, say) did not finish; one for good (the
                // saved history refused this work) reads as it does in time,
                // since the next change would be refused the same way.
                result.unfinished = answer.is_not_saved() && answer.is_retryable();
                sync = Ok(answer);
            }
            None => result.unfinished = true,
        }
    }
    settle_git_sync_answer(result, sync);
}

/// What a save's `/git/sync` answered, in `result`.
fn settle_git_sync_answer(result: &mut CommitToOriginResult, sync: Result<OriginSaveResponse>) {
    match sync {
        Ok(synced) if synced.is_not_saved() => {
            // Nothing reached `main`; the report says where it is kept.
            result.git_base_rev = synced.base_rev.clone();
            result.save = synced.save_report();
            let error = synced
                .error
                .or(synced.failure)
                .unwrap_or_else(|| "Not saved".to_string());
            warn!(error = %error, "git sync saved nothing");
            result.git_sync_error = Some(error);
        }
        Ok(synced) => {
            result.save = synced.save_report();
            result.git_rev = synced.rev;
            result.git_base_rev = synced.base_rev;
        }
        Err(error) => {
            warn!(?error, "git sync failed");
            result.git_sync_error = Some(error.to_string());
        }
    }
}

/// The request gave up waiting for its answer: the save may still run.
fn gave_no_answer_in_time(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<reqwest::Error>()
            .is_some_and(reqwest::Error::is_timeout)
    })
}

/// What the origin answered the save `save_id`, asked for again after its
/// `/git/sync` gave no answer in time (the origin's `/git/sync/status`, which
/// waits while that save still runs). `None` when it has none to give: the
/// save never reached it, was dropped before its publish began or failed
/// there, it still runs past the origin's wait, its lease has ended, or the
/// origin predates the route.
async fn git_sync_answer(
    client: &reqwest::Client,
    endpoint: &str,
    origin_token: &str,
    save_id: &str,
) -> Option<OriginSaveResponse> {
    let url = format!("{}/git/sync/status", endpoint.trim_end_matches('/'));
    let response = match client
        .post(url)
        .bearer_auth(origin_token)
        .json(&json!({ "saveId": save_id }))
        .timeout(GIT_SYNC_ANSWER_TIMEOUT)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            warn!(?error, "asking the origin for a save's answer failed");
            return None;
        }
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let answer = OriginSaveResponse::parse(&text);
    // A save's own answer always says how it went.
    let answered =
        answer.git_sync_status.is_some() && (status.is_success() || answer.is_not_saved());
    if !answered {
        info!(%status, "the origin has no answer for the save");
    }
    answered.then_some(answer)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Router;
    use axum::extract::State;
    use axum::http::StatusCode as AxumStatusCode;
    use axum::routing::post;
    use std::io::{Cursor, Read};

    use zip::ZipArchive;

    use super::normalize_origin_endpoint_for_runtime_with_flag;
    use super::{
        UploadEntry, build_zip_archive, send_origin_apply_with_retry, should_retry_origin_apply,
    };
    use reqwest::StatusCode;

    use std::net::SocketAddr;

    use anyhow::{Context, Result, ensure};
    use uuid::Uuid;

    use super::super::skills::{
        SkillImportRequest, SkillsLaneOutcome, SkillsRequest, resolve_skills_lane,
    };
    use super::super::{
        CodexFileDescriptor, FileChangeDescriptor, FileChangeKind, SkillsLaneStep,
        settle_skills_lane_outcome,
    };
    use super::{
        LaneCheckpoint, PreTurnRefresh, checkpoint_lane_files, checkpoint_lane_files_with_report,
        commit_to_hosted_origin, refresh_before_turn, resolve_origin_sync_endpoint,
    };
    use crate::origin::{LocalOriginSync, ReadOnlyRefresh};
    use std::time::Duration;

    fn changed_file_descriptor(path: &str) -> CodexFileDescriptor {
        CodexFileDescriptor {
            path: path.to_string(),
            workspace_path: path.to_string(),
            label: None,
            description: None,
            mime_type: None,
            content: None,
            content_base64: None,
            change: Some(FileChangeDescriptor {
                kind: FileChangeKind::Changed,
                lines: Vec::new(),
                raw: serde_json::json!({ "type": "changed" }),
            }),
        }
    }

    fn read_file_descriptor(path: &str) -> CodexFileDescriptor {
        let mut file = changed_file_descriptor(path);
        file.change = Some(FileChangeDescriptor {
            kind: FileChangeKind::Read,
            lines: Vec::new(),
            raw: serde_json::json!({ "type": "read" }),
        });
        file
    }

    fn removed_file_descriptor(path: &str) -> CodexFileDescriptor {
        let mut file = changed_file_descriptor(path);
        file.change = Some(FileChangeDescriptor {
            kind: FileChangeKind::Deleted,
            lines: Vec::new(),
            raw: serde_json::json!({ "type": "deleted" }),
        });
        file
    }

    /// A save whose folder still holds two of its deletions: `Foo.txt` as `foo.txt`, and `b/x`
    /// below what is now the file `b`. The origin this runtime hosts serves that folder, through
    /// its own listener or the token's endpoint when it names none, so it is asked to delete only
    /// `gone.md`; an origin elsewhere serves another folder, which still holds all three, so it
    /// is asked to delete each. Every save names all four paths.
    #[tokio::test]
    async fn only_the_origin_serving_this_folder_is_spared_deletions_the_folder_still_holds()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("foo.txt"), "renamed\n")?;
        std::fs::write(workspace.join("b"), "b is a file\n")?;
        let files = [
            removed_file_descriptor("Foo.txt"),
            removed_file_descriptor("b/x"),
            removed_file_descriptor("gone.md"),
            changed_file_descriptor("b"),
        ];

        let apply_bodies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let bodies_for_handler = Arc::clone(&apply_bodies);
        let app = Router::new().route(
            "/apply",
            post(move |body: axum::body::Bytes| {
                let bodies = Arc::clone(&bodies_for_handler);
                async move {
                    bodies.lock().unwrap().push(body.to_vec());
                    (AxumStatusCode::OK, r#"{"rev":"rev","baseRev":"base"}"#)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin_address = listener.local_addr()?;
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let origin_id = Uuid::new_v4();
        let (controller_address, _) =
            spawn_stub_controller(origin_id, format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let mut saved_paths = Vec::new();
        for (local_origin_id, local_endpoint) in [
            (origin_id, format!("http://{origin_address}")),
            (origin_id, String::new()),
            (Uuid::new_v4(), format!("http://{origin_address}")),
        ] {
            let saved = commit_to_hosted_origin(
                &controller,
                "controller-token",
                Uuid::new_v4(),
                Uuid::new_v4(),
                Uuid::new_v4(),
                None,
                &workspace,
                &files,
                Some(false),
                None,
                Some(LocalOriginSync {
                    origin_id: local_origin_id,
                    endpoint: local_endpoint,
                    read_only_refresh: None,
                    working_state: None,
                }),
                super::DEFAULT_VERSION_TITLE,
            )
            .await?
            .context("expected a commit result")?;
            saved_paths.push(saved.paths);
        }
        server.abort();

        ensure!(
            saved_paths == [["Foo.txt", "b", "b/x", "gone.md"]; 3],
            "{saved_paths:?}"
        );
        let bodies = apply_bodies.lock().unwrap();
        ensure!(bodies.len() == 3, "{} applies", bodies.len());
        let has =
            |body: &[u8], text: &str| body.windows(text.len()).any(|part| part == text.as_bytes());
        ensure!(has(&bodies[0], r#""deletes":["gone.md"]"#));
        ensure!(has(&bodies[1], r#""deletes":["gone.md"]"#));
        ensure!(has(&bodies[2], r#""deletes":["Foo.txt","b/x","gone.md"]"#));
        Ok(())
    }

    /// Origin stand-in serving /apply and /git/sync, counting apply hits.
    async fn spawn_origin_server(rev: &'static str) -> (SocketAddr, Arc<AtomicUsize>) {
        async fn git_sync() -> (AxumStatusCode, &'static str) {
            (
                AxumStatusCode::OK,
                r#"{"rev":"gitrev","baseRev":"gitbase"}"#,
            )
        }

        let apply_hits = Arc::new(AtomicUsize::new(0));
        let hits_for_apply = apply_hits.clone();
        let app = Router::new()
            .route(
                "/apply",
                post(move || {
                    let hits = hits_for_apply.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        (
                            AxumStatusCode::OK,
                            format!(r#"{{"rev":"{rev}","baseRev":"base"}}"#),
                        )
                    }
                }),
            )
            .route("/git/sync", post(git_sync));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (address, apply_hits)
    }

    /// Controller stand-in: grants the workspace lease and mints the origin
    /// access token (naming `origin_id` and pointing at `origin_endpoint`),
    /// counting token mints.
    async fn spawn_stub_controller(
        origin_id: Uuid,
        origin_endpoint: String,
    ) -> (SocketAddr, Arc<AtomicUsize>) {
        #[derive(Clone)]
        struct ControllerState {
            origin_id: Uuid,
            origin_endpoint: String,
            token_mints: Arc<AtomicUsize>,
        }

        async fn lease_acquire() -> (AxumStatusCode, String) {
            (
                AxumStatusCode::OK,
                format!(r#"{{"leaseId":"{}"}}"#, Uuid::new_v4()),
            )
        }

        async fn lease_release() -> (AxumStatusCode, &'static str) {
            (AxumStatusCode::OK, "{}")
        }

        async fn access_token(State(state): State<ControllerState>) -> (AxumStatusCode, String) {
            state.token_mints.fetch_add(1, Ordering::SeqCst);
            (
                AxumStatusCode::OK,
                format!(
                    r#"{{"originId":"{}","endpoint":"{}","mode":"hosted","token":"origin-token"}}"#,
                    state.origin_id, state.origin_endpoint
                ),
            )
        }

        let token_mints = Arc::new(AtomicUsize::new(0));
        let state = ControllerState {
            origin_id,
            origin_endpoint,
            token_mints: token_mints.clone(),
        };
        let app = Router::new()
            .route("/lease/acquire", post(lease_acquire))
            .route("/lease/release", post(lease_release))
            .route("/access_token", post(access_token))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (address, token_mints)
    }

    #[test]
    fn resolve_origin_sync_endpoint_prefers_the_local_listener_for_the_hosted_origin() {
        let origin_id = Uuid::new_v4();
        let local = LocalOriginSync {
            origin_id,
            endpoint: "http://127.0.0.1:54332/".to_string(),
            read_only_refresh: None,
            working_state: None,
        };

        let (endpoint, is_local) =
            resolve_origin_sync_endpoint(origin_id, "https://abc123.rt.instafy.dev", Some(&local));
        assert!(is_local);
        assert_eq!(endpoint, "http://127.0.0.1:54332");
    }

    #[test]
    fn resolve_origin_sync_endpoint_keeps_the_controller_endpoint_for_other_origins() {
        let local = LocalOriginSync {
            origin_id: Uuid::new_v4(),
            endpoint: "http://127.0.0.1:54332".to_string(),
            read_only_refresh: None,
            working_state: None,
        };

        let (endpoint, is_local) = resolve_origin_sync_endpoint(
            Uuid::new_v4(),
            "https://abc123.rt.instafy.dev/",
            Some(&local),
        );
        assert!(!is_local);
        assert_eq!(endpoint, "https://abc123.rt.instafy.dev");

        let (endpoint, is_local) =
            resolve_origin_sync_endpoint(Uuid::new_v4(), "https://abc123.rt.instafy.dev", None);
        assert!(!is_local);
        assert_eq!(endpoint, "https://abc123.rt.instafy.dev");
    }

    #[test]
    fn resolve_origin_sync_endpoint_ignores_an_empty_local_endpoint() {
        let origin_id = Uuid::new_v4();
        let local = LocalOriginSync {
            origin_id,
            endpoint: "   ".to_string(),
            read_only_refresh: None,
            working_state: None,
        };

        let (endpoint, is_local) =
            resolve_origin_sync_endpoint(origin_id, "https://abc123.rt.instafy.dev", Some(&local));
        assert!(!is_local);
        assert_eq!(endpoint, "https://abc123.rt.instafy.dev");
    }

    #[tokio::test]
    async fn read_references_do_not_acquire_a_workspace_lease() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("reference.txt"), "read-only evidence\n")?;

        let requests = Arc::new(AtomicUsize::new(0));
        let requests_for_handler = Arc::clone(&requests);
        let app = Router::new().fallback(move || {
            let requests = Arc::clone(&requests_for_handler);
            async move {
                requests.fetch_add(1, Ordering::SeqCst);
                AxumStatusCode::BAD_REQUEST
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let result = commit_to_hosted_origin(
            &reqwest::Url::parse(&format!("http://{address}/"))?,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &workspace,
            &[read_file_descriptor("reference.txt")],
            Some(true),
            None,
            None,
            super::DEFAULT_VERSION_TITLE,
        )
        .await;
        server.abort();

        assert!(result?.is_none());
        assert_eq!(requests.load(Ordering::SeqCst), 0);
        assert_eq!(
            std::fs::read(workspace.join("reference.txt"))?,
            b"read-only evidence\n"
        );
        Ok(())
    }

    #[tokio::test]
    async fn mixed_changes_upload_only_mutations_not_read_references() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("changed.txt"), "requested change\n")?;
        std::fs::write(workspace.join("reference.txt"), "read-only evidence\n")?;

        let apply_bodies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let bodies_for_handler = Arc::clone(&apply_bodies);
        let app = Router::new().route(
            "/apply",
            post(move |body: axum::body::Bytes| {
                let bodies = Arc::clone(&bodies_for_handler);
                async move {
                    bodies.lock().unwrap().push(body.to_vec());
                    (AxumStatusCode::OK, r#"{"rev":"mixedrev","baseRev":"base"}"#)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let (controller_address, token_mints) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{address}")).await;
        let result = commit_to_hosted_origin(
            &reqwest::Url::parse(&format!("http://{controller_address}/"))?,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &workspace,
            &[
                read_file_descriptor("reference.txt"),
                changed_file_descriptor("changed.txt"),
            ],
            Some(false),
            None,
            None,
            super::DEFAULT_VERSION_TITLE,
        )
        .await;
        server.abort();

        let result = result?.context("expected the changed file to be committed")?;
        assert_eq!(result.paths, vec!["changed.txt"]);
        assert_eq!(token_mints.load(Ordering::SeqCst), 1);
        let bodies = apply_bodies.lock().unwrap();
        assert_eq!(bodies.len(), 1);
        let body = &bodies[0];
        // Filenames are present in both the JSON manifest and ZIP directory entries.
        assert!(
            body.windows(b"changed.txt".len())
                .any(|part| part == b"changed.txt")
        );
        assert!(
            !body
                .windows(b"reference.txt".len())
                .any(|part| part == b"reference.txt")
        );
        Ok(())
    }

    /// A reported path below a link names a file in the link's target, elsewhere on the machine,
    /// and a link at the path itself leads elsewhere too. The save reads neither, so no file of
    /// theirs leaves the machine: `link/secret` was read through the link and uploaded.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_save_reads_nothing_through_a_link() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("changed.txt"), "requested change\n")?;
        let outside = tempfile::tempdir()?;
        std::fs::write(outside.path().join("secret"), "outside secret\n")?;
        std::os::unix::fs::symlink(outside.path(), workspace.join("link"))?;
        std::os::unix::fs::symlink(outside.path().join("secret"), workspace.join("leaf-link"))?;

        let apply_bodies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let bodies_for_handler = Arc::clone(&apply_bodies);
        let app = Router::new().route(
            "/apply",
            post(move |body: axum::body::Bytes| {
                let bodies = Arc::clone(&bodies_for_handler);
                async move {
                    bodies.lock().unwrap().push(body.to_vec());
                    (AxumStatusCode::OK, r#"{"rev":"linkrev","baseRev":"base"}"#)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{address}")).await;
        let result = commit_to_hosted_origin(
            &reqwest::Url::parse(&format!("http://{controller_address}/"))?,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &workspace,
            &[
                changed_file_descriptor("link/secret"),
                changed_file_descriptor("leaf-link"),
                changed_file_descriptor("changed.txt"),
            ],
            Some(false),
            None,
            None,
            super::DEFAULT_VERSION_TITLE,
        )
        .await;
        server.abort();

        let result = result?.context("expected the changed file to be committed")?;
        ensure!(result.paths == ["changed.txt"], "{:?}", result.paths);
        let bodies = apply_bodies.lock().unwrap();
        ensure!(bodies.len() == 1, "{} saves", bodies.len());
        let start = bodies[0]
            .windows(4)
            .position(|part| part == b"PK\x03\x04")
            .context("the save carries an archive")?;
        let archive = ZipArchive::new(Cursor::new(&bodies[0][start..]))?;
        let names = archive.file_names().collect::<Result<Vec<_>, _>>()?;
        ensure!(names == ["changed.txt"], "{names:?}");
        Ok(())
    }

    /// The save's read itself follows no link, at the path or above it: it is all that stands
    /// between the save and a link put in a file's place after the checks before it. Only the
    /// space's folder may itself be behind one, as a person may open it through a link.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_saves_read_follows_no_link() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("changed.txt"), "requested change\n")?;
        let outside = tempfile::tempdir()?;
        std::fs::write(outside.path().join("secret"), "outside secret\n")?;
        std::os::unix::fs::symlink(outside.path(), workspace.join("link"))?;
        std::os::unix::fs::symlink(outside.path().join("secret"), workspace.join("leaf-link"))?;

        let behind_a_link = temp.path().join("site");
        std::os::unix::fs::symlink(&workspace, &behind_a_link)?;

        for space in [&workspace, &behind_a_link] {
            for linked in ["link/secret", "leaf-link"] {
                let read = super::read_workspace_file(space, linked).await;
                ensure!(
                    read.is_err(),
                    "{linked} was read: {:?}",
                    read.map(|(bytes, _)| String::from_utf8_lossy(&bytes).into_owned())
                );
            }
            let (bytes, metadata) = super::read_workspace_file(space, "changed.txt").await?;
            ensure!(bytes == b"requested change\n" && metadata.is_file());
        }
        Ok(())
    }

    #[tokio::test]
    async fn local_origin_apply_bypasses_the_tunnel_but_keeps_the_controller_token_mint()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(workspace.join("notes"))?;
        std::fs::write(workspace.join("notes/status.md"), "fresh contents\n")?;

        let origin_id = Uuid::new_v4();
        let (local_origin_address, local_apply_hits) = spawn_origin_server("localrev").await;
        let (tunnel_address, tunnel_apply_hits) = spawn_origin_server("tunnelrev").await;
        let (controller_address, token_mints) =
            spawn_stub_controller(origin_id, format!("http://{tunnel_address}")).await;
        let controller_base_url = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let result = commit_to_hosted_origin(
            &controller_base_url,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &workspace,
            &[changed_file_descriptor("notes/status.md")],
            Some(true),
            None,
            Some(LocalOriginSync {
                origin_id,
                endpoint: format!("http://{local_origin_address}"),
                read_only_refresh: None,
                working_state: None,
            }),
            super::DEFAULT_VERSION_TITLE,
        )
        .await?
        .context("expected a commit result")?;

        ensure!(result.apply_rev.as_deref() == Some("localrev"));
        ensure!(result.origin_id == origin_id);
        ensure!(result.git_sync_attempted);
        ensure!(result.git_rev.as_deref() == Some("gitrev"));
        ensure!(
            local_apply_hits.load(Ordering::SeqCst) == 1,
            "apply must hit the local origin listener"
        );
        ensure!(
            tunnel_apply_hits.load(Ordering::SeqCst) == 0,
            "apply must not travel through the controller-provided tunnel endpoint"
        );
        ensure!(
            token_mints.load(Ordering::SeqCst) == 1,
            "the controller token mint is the authorization gate and must be kept"
        );
        Ok(())
    }

    /// A save to the origin this process hosts, which writes to the folder the save was read
    /// from, says what it read at each path and asks for a path that changed since to be left
    /// alone (docs/Local-Engine-Turns.md 11.23). A save to any other origin says neither, and
    /// only there the archive says whether a file can run: the folder here shows that itself.
    #[tokio::test]
    async fn a_save_says_what_it_read_only_to_the_origin_this_process_hosts() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("changed.txt"), "requested change\n")?;
        let files = [
            changed_file_descriptor("changed.txt"),
            removed_file_descriptor("removed.txt"),
        ];

        let manifests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&manifests);
        let app = Router::new().route(
            "/apply",
            post(move |body: axum::body::Bytes| {
                let seen = Arc::clone(&seen);
                async move {
                    // The manifest is the first part, after the empty line that ends its headers.
                    let start = body
                        .windows(4)
                        .position(|part| part == b"\r\n\r\n")
                        .unwrap()
                        + 4;
                    let manifest = serde_json::Deserializer::from_slice(&body[start..])
                        .into_iter::<serde_json::Value>()
                        .next();
                    let start = body
                        .windows(4)
                        .position(|part| part == b"PK\x03\x04")
                        .unwrap();
                    let mode = ZipArchive::new(Cursor::new(&body[start..]))
                        .unwrap()
                        .by_name("changed.txt")
                        .unwrap()
                        .unix_mode();
                    let mut seen = seen.lock().unwrap();
                    seen.push((manifest.unwrap().unwrap(), mode));
                    (AxumStatusCode::OK, r#"{"rev":"rev"}"#)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let origin_id = Uuid::new_v4();
        let (controller_address, _) = spawn_stub_controller(origin_id, endpoint.clone()).await;
        for hosted_here in [origin_id, Uuid::new_v4()] {
            commit_to_hosted_origin(
                &reqwest::Url::parse(&format!("http://{controller_address}/"))?,
                "controller-token",
                Uuid::new_v4(),
                Uuid::new_v4(),
                Uuid::new_v4(),
                None,
                &workspace,
                &files,
                Some(false),
                None,
                Some(LocalOriginSync {
                    origin_id: hosted_here,
                    endpoint: endpoint.clone(),
                    read_only_refresh: None,
                    working_state: None,
                }),
                super::DEFAULT_VERSION_TITLE,
            )
            .await?
            .context("expected a commit result")?;
        }
        server.abort();

        let manifests = manifests.lock().unwrap();
        let [(here, mode_here), (elsewhere, mode_elsewhere)] = manifests.as_slice() else {
            anyhow::bail!("two saves, but {manifests:?}");
        };
        ensure!(mode_here.is_none(), "{mode_here:?}");
        ensure!(mode_elsewhere.is_some());
        let read = origin_http_server::workspace_git::blob_oid(b"requested change\n");
        ensure!(
            here["expected"] == serde_json::json!({ "changed.txt": read, "removed.txt": null }),
            "{here}"
        );
        ensure!(here["keepChanged"] == true, "{here}");
        ensure!(
            elsewhere.get("expected").is_none() && elsewhere.get("keepChanged").is_none(),
            "{elsewhere}"
        );
        ensure!(elsewhere["files"] == here["files"] && elsewhere["deletes"] == here["deletes"]);
        Ok(())
    }

    #[tokio::test]
    async fn remote_origin_apply_still_uses_the_controller_provided_endpoint() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(workspace.join("notes"))?;
        std::fs::write(workspace.join("notes/status.md"), "fresh contents\n")?;

        let (local_origin_address, local_apply_hits) = spawn_origin_server("localrev").await;
        let (tunnel_address, tunnel_apply_hits) = spawn_origin_server("tunnelrev").await;
        let (controller_address, token_mints) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{tunnel_address}")).await;
        let controller_base_url = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let result = commit_to_hosted_origin(
            &controller_base_url,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &workspace,
            &[changed_file_descriptor("notes/status.md")],
            Some(false),
            None,
            Some(LocalOriginSync {
                origin_id: Uuid::new_v4(),
                endpoint: format!("http://{local_origin_address}"),
                read_only_refresh: None,
                working_state: None,
            }),
            super::DEFAULT_VERSION_TITLE,
        )
        .await?
        .context("expected a commit result")?;

        ensure!(result.apply_rev.as_deref() == Some("tunnelrev"));
        ensure!(
            tunnel_apply_hits.load(Ordering::SeqCst) == 1,
            "an origin hosted elsewhere must keep the controller-provided endpoint"
        );
        ensure!(local_apply_hits.load(Ordering::SeqCst) == 0);
        ensure!(token_mints.load(Ordering::SeqCst) == 1);
        Ok(())
    }

    /// Write a one-file skill folder inside `workspace` and return the `/skills import`
    /// request that installs it, with or without `--start`.
    fn solo_skill_import(workspace: &std::path::Path, start: bool) -> SkillsRequest {
        let source = workspace.join("incoming/solo-skill");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("SKILL.md"), "# Solo\n\nOne skill.\n").unwrap();
        SkillsRequest::Import(SkillImportRequest {
            source: "incoming/solo-skill".to_string(),
            skill_name: None,
            overwrite: false,
            start,
        })
    }

    /// Install a one-file skill from a folder inside `workspace` with `/skills import` and
    /// return the checkpoint descriptors the lane hands back.
    async fn import_solo_skill(workspace: &std::path::Path) -> Vec<CodexFileDescriptor> {
        match resolve_skills_lane(solo_skill_import(workspace, false), workspace).await {
            SkillsLaneOutcome::Installed { files, .. } => files,
            other => panic!("expected an installed import, got {other:?}"),
        }
    }

    fn lane_checkpoint<'a>(
        controller_base_url: &'a reqwest::Url,
        workspace_token: Option<&'a str>,
        workspace: &'a std::path::Path,
    ) -> LaneCheckpoint<'a> {
        LaneCheckpoint {
            lane: "skills/import",
            commit_to_workspace: true,
            read_only_workspace: false,
            controller_base_url,
            workspace_token,
            project_id: Uuid::new_v4(),
            runtime_id: Uuid::new_v4(),
            job_id: Uuid::new_v4(),
            run_id: Some(Uuid::new_v4()),
            workspace_dir: workspace,
            auto_sync_after_apply_override: Some(true),
            progress_sender: None,
            local_origin: None,
            title: super::DEFAULT_VERSION_TITLE.to_string(),
        }
    }

    /// Controller stand-in that refuses everything, counting requests.
    async fn spawn_refusing_controller() -> (reqwest::Url, Arc<AtomicUsize>) {
        let requests = Arc::new(AtomicUsize::new(0));
        let requests_for_handler = Arc::clone(&requests);
        let app = Router::new().fallback(move || {
            let requests = Arc::clone(&requests_for_handler);
            async move {
                requests.fetch_add(1, Ordering::SeqCst);
                AxumStatusCode::BAD_REQUEST
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (
            reqwest::Url::parse(&format!("http://{address}/")).unwrap(),
            requests,
        )
    }

    #[tokio::test]
    async fn lane_checkpoint_respects_the_model_turn_gates() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let files = import_solo_skill(temp.path()).await;
        ensure!(!files.is_empty());
        let (controller, requests) = spawn_refusing_controller().await;

        // A job that does not commit to the workspace records nothing.
        let mut no_commit = lane_checkpoint(&controller, Some("workspace-token"), temp.path());
        no_commit.commit_to_workspace = false;
        ensure!(checkpoint_lane_files(no_commit, &files).await.is_empty());

        // Nothing written, nothing to record.
        let empty = lane_checkpoint(&controller, Some("workspace-token"), temp.path());
        ensure!(checkpoint_lane_files(empty, &[]).await.is_empty());

        // No verified workspace token (no run): the files stay local and the skip is
        // recorded exactly as a model turn records it.
        let artifacts =
            checkpoint_lane_files(lane_checkpoint(&controller, None, temp.path()), &files).await;
        ensure!(
            artifacts
                == vec![serde_json::json!({
                    "kind": "origin/apply-skipped",
                    "metadata": { "reason": "missing_controller_token" }
                })],
            "unexpected artifacts: {artifacts:?}"
        );

        // A read-only job keeps its files local even with a token: its controller token
        // still verifies, so the write-scope check is the runtime's gate, as it is for a
        // model turn, which keeps only coordination files then.
        let mut read_only = lane_checkpoint(&controller, Some("workspace-token"), temp.path());
        read_only.read_only_workspace = true;
        let artifacts = checkpoint_lane_files(read_only, &files).await;
        ensure!(
            artifacts
                == vec![serde_json::json!({
                    "kind": "origin/apply-skipped",
                    "metadata": { "reason": "read_only_workspace" }
                })],
            "unexpected artifacts: {artifacts:?}"
        );
        ensure!(
            requests.load(Ordering::SeqCst) == 0,
            "a gated checkpoint must not reach the controller"
        );
        Ok(())
    }

    #[tokio::test]
    async fn lane_checkpoint_uploads_an_imported_skill_and_records_a_space_without_a_remote()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let files = import_solo_skill(temp.path()).await;

        // An origin with no git remote applies the files and refuses the save, as
        // origin-http-server answers `/git/sync` when ORIGIN_GIT_REMOTE_URL is unset.
        let apply_bodies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let bodies_for_handler = Arc::clone(&apply_bodies);
        let app = Router::new()
            .route(
                "/apply",
                post(move |body: axum::body::Bytes| {
                    let bodies = Arc::clone(&bodies_for_handler);
                    async move {
                        bodies.lock().unwrap().push(body.to_vec());
                        (AxumStatusCode::OK, r#"{"rev":"applyrev","baseRev":"base"}"#)
                    }
                }),
            )
            .route(
                "/git/sync",
                post(|| async {
                    (
                        AxumStatusCode::BAD_REQUEST,
                        r#"{"error":"git remote is not configured for this project"}"#,
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin_address = listener.local_addr()?;
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let (controller_address, token_mints) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let artifacts = checkpoint_lane_files(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &files,
        )
        .await;
        server.abort();

        ensure!(token_mints.load(Ordering::SeqCst) == 1);
        let bodies = apply_bodies.lock().unwrap();
        ensure!(bodies.len() == 1, "the skill must be applied exactly once");
        let skill_path = b".agents/skills/solo-skill/SKILL.md";
        ensure!(
            bodies[0]
                .windows(skill_path.len())
                .any(|part| part == skill_path),
            "the apply upload must carry the installed SKILL.md"
        );
        ensure!(artifacts.len() == 1, "unexpected artifacts: {artifacts:?}");
        let metadata = &artifacts[0]["metadata"];
        ensure!(artifacts[0]["kind"] == "origin/apply");
        ensure!(metadata["paths"] == serde_json::json!([".agents/skills/solo-skill/SKILL.md"]));
        ensure!(metadata["lane"] == "skills/import", "{metadata}");
        ensure!(metadata["rev"] == "applyrev");
        ensure!(metadata["gitSyncAttempted"] == true);
        ensure!(metadata["gitSyncStatus"] == "failed");
        ensure!(
            metadata["gitSyncError"]
                .as_str()
                .is_some_and(|error| error.contains("git remote is not configured")),
            "the failed save must be recorded: {metadata}"
        );
        ensure!(
            temp.path()
                .join(".agents/skills/solo-skill/SKILL.md")
                .is_file()
        );
        Ok(())
    }

    #[tokio::test]
    async fn lane_checkpoint_saves_an_imported_skill_when_the_space_has_a_remote() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let files = import_solo_skill(temp.path()).await;
        let (origin_address, apply_hits) = spawn_origin_server("applyrev").await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let artifacts = checkpoint_lane_files(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &files,
        )
        .await;

        ensure!(apply_hits.load(Ordering::SeqCst) == 1);
        ensure!(artifacts.len() == 1, "unexpected artifacts: {artifacts:?}");
        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "synced", "{metadata}");
        ensure!(metadata["gitRev"] == "gitrev");
        ensure!(metadata["gitBaseRev"] == "gitbase");
        Ok(())
    }

    #[tokio::test]
    async fn lane_checkpoint_errors_are_recorded_without_failing_the_import() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let files = import_solo_skill(temp.path()).await;
        let (controller, requests) = spawn_refusing_controller().await;

        let artifacts = checkpoint_lane_files(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &files,
        )
        .await;

        ensure!(requests.load(Ordering::SeqCst) >= 1);
        ensure!(artifacts.len() == 1, "unexpected artifacts: {artifacts:?}");
        ensure!(artifacts[0]["kind"] == "origin/apply-error");
        ensure!(artifacts[0]["metadata"]["error"].is_string());
        ensure!(
            temp.path()
                .join(".agents/skills/solo-skill/SKILL.md")
                .is_file(),
            "the installed skill stays in place"
        );
        Ok(())
    }

    /// The `origin/apply` artifacts in `artifacts`, each as its paths.
    fn origin_apply_paths(artifacts: &[serde_json::Value]) -> Vec<serde_json::Value> {
        artifacts
            .iter()
            .filter(|artifact| artifact["kind"] == "origin/apply")
            .map(|artifact| artifact["metadata"]["paths"].clone())
            .collect()
    }

    // `run_apply_job` hands the skills lane's outcome to `settle_skills_lane_outcome`; these
    // check that an import's files reach the checkpoint on both of its paths.
    #[tokio::test]
    async fn skills_lane_checkpoints_a_plain_import_before_it_finishes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let (origin_address, apply_hits) = spawn_origin_server("applyrev").await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let outcome = resolve_skills_lane(solo_skill_import(temp.path(), false), temp.path()).await;
        let step = settle_skills_lane_outcome(
            outcome,
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
        )
        .await;

        let SkillsLaneStep::Finished(execution) = step else {
            anyhow::bail!("a plain import finishes the job");
        };
        ensure!(apply_hits.load(Ordering::SeqCst) == 1);
        ensure!(
            execution
                .artifacts
                .iter()
                .any(|artifact| artifact["kind"] == "skills/import"),
            "the import report stays: {:?}",
            execution.artifacts
        );
        ensure!(
            origin_apply_paths(&execution.artifacts)
                == vec![serde_json::json!([".agents/skills/solo-skill/SKILL.md"])],
            "unexpected artifacts: {:?}",
            execution.artifacts
        );
        Ok(())
    }

    #[tokio::test]
    async fn skills_lane_checkpoints_a_started_import_after_streaming_its_report() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let (origin_address, apply_hits) = spawn_origin_server("applyrev").await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut checkpoint = lane_checkpoint(&controller, Some("workspace-token"), temp.path());
        checkpoint.progress_sender = Some(sender);

        let outcome = resolve_skills_lane(solo_skill_import(temp.path(), true), temp.path()).await;
        let step = settle_skills_lane_outcome(outcome, checkpoint).await;

        let SkillsLaneStep::Kickoff { prompt, kickoff } = step else {
            anyhow::bail!("a `--start` import hands off to a model turn");
        };
        ensure!(!prompt.is_empty());
        ensure!(kickoff.names == vec!["solo-skill".to_string()]);
        ensure!(
            kickoff.messages.len() == 1,
            "the import report joins the turn"
        );
        ensure!(apply_hits.load(Ordering::SeqCst) == 1);
        ensure!(
            origin_apply_paths(&kickoff.artifacts)
                == vec![serde_json::json!([".agents/skills/solo-skill/SKILL.md"])],
            "unexpected artifacts: {:?}",
            kickoff.artifacts
        );

        // The report streams before the checkpoint's own status lines.
        let mut streamed = Vec::new();
        while let Ok(message) = receiver.try_recv() {
            streamed.push(message);
        }
        ensure!(streamed.len() >= 2, "unexpected stream: {streamed:?}");
        ensure!(streamed[0].content == kickoff.messages[0].content);
        ensure!(
            streamed[1]
                .metadata
                .as_ref()
                .is_some_and(|metadata| metadata["kind"] == "workspace_commit"),
            "unexpected stream: {streamed:?}"
        );
        Ok(())
    }

    #[test]
    fn normalize_origin_endpoint_for_runtime_rewrites_docker_host_when_requested() {
        let input = "http://host.docker.internal:61232/";
        let normalized = normalize_origin_endpoint_for_runtime_with_flag(input, true);
        assert_eq!(normalized, "http://127.0.0.1:61232");
    }

    #[test]
    fn normalize_origin_endpoint_for_runtime_keeps_docker_host_when_not_rewriting() {
        let input = "http://host.docker.internal:61232/";
        let normalized = normalize_origin_endpoint_for_runtime_with_flag(input, false);
        assert_eq!(normalized, "http://host.docker.internal:61232");
    }

    #[test]
    fn origin_apply_retries_connection_refused_from_proxy() {
        let response = r#"{"message":"origin proxy request failed: tcp connect error: Connection refused (os error 111)"}"#;
        assert!(should_retry_origin_apply(StatusCode::BAD_GATEWAY, response));
    }

    #[test]
    fn origin_apply_does_not_retry_other_bad_gateway_responses() {
        assert!(!should_retry_origin_apply(
            StatusCode::BAD_GATEWAY,
            r#"{"message":"origin proxy request failed: request timed out"}"#,
        ));
        assert!(!should_retry_origin_apply(
            StatusCode::SERVICE_UNAVAILABLE,
            "Connection refused",
        ));
    }

    #[tokio::test]
    async fn origin_apply_retries_a_temporarily_unavailable_proxy() {
        async fn apply(State(attempts): State<Arc<AtomicUsize>>) -> (AxumStatusCode, &'static str) {
            if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                (
                    AxumStatusCode::BAD_GATEWAY,
                    "origin proxy request failed: Connection refused",
                )
            } else {
                (AxumStatusCode::OK, r#"{"rev":"abc123"}"#)
            }
        }

        let attempts = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/apply", post(apply))
            .with_state(attempts.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let response = send_origin_apply_with_retry(
            &reqwest::Client::new(),
            &format!("http://{address}/apply"),
            "token",
            br#"{"projectId":"project"}"#,
            b"archive",
        )
        .await
        .unwrap();

        assert_eq!(response, r#"{"rev":"abc123"}"#);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn build_zip_archive_deduplicates_duplicate_paths() {
        let archive = build_zip_archive(&[
            UploadEntry {
                path: "repos/example/README.md".to_string(),
                bytes: b"old".to_vec(),
                encoding: "utf8".to_string(),
                executable: None,
            },
            UploadEntry {
                path: "repos/example/README.md".to_string(),
                bytes: b"new".to_vec(),
                encoding: "utf8".to_string(),
                executable: None,
            },
        ])
        .unwrap();

        let mut zip = ZipArchive::new(Cursor::new(archive)).unwrap();
        assert_eq!(zip.len(), 1);
        let mut entry = zip.by_name("repos/example/README.md").unwrap();
        let mut text = String::new();
        entry.read_to_string(&mut text).unwrap();
        assert_eq!(text, "new");
    }

    /// Without a mark in the archive, a script would arrive as a file that cannot run. Where the
    /// save says nothing of it, the archive names no mode at all.
    #[test]
    fn build_zip_archive_marks_what_can_run() {
        let marks = [
            ("notes.md", Some(false)),
            ("run.sh", Some(true)),
            ("unsaid", None),
        ];
        let archive = build_zip_archive(&marks.map(|(path, executable)| UploadEntry {
            path: path.to_string(),
            bytes: b"echo hi".to_vec(),
            encoding: "utf8".to_string(),
            executable,
        }));
        let mut zip = ZipArchive::new(Cursor::new(archive.unwrap())).unwrap();
        for (path, executable) in marks {
            let mode = zip.by_name(path).unwrap().unix_mode();
            assert_eq!(mode.map(|mode| mode & 0o111 != 0), executable, "{path}");
        }
    }

    #[test]
    fn build_zip_archive_reports_invalid_paths_without_zip_jargon() {
        let error = build_zip_archive(&[UploadEntry {
            path: "../README.md".to_string(),
            bytes: b"bad".to_vec(),
            encoding: "utf8".to_string(),
            executable: None,
        }])
        .unwrap_err();

        let message = format!("{error:#}");
        assert!(message.contains("failed to package workspace file ../README.md"));
        assert!(message.contains("invalid workspace file path"));
        assert!(!message.contains("zip entry"));
    }

    /// Origin stand-in answering `/apply` and `/git/sync` with `sync_status`
    /// and `sync_body`, recording every `/git/sync` request body.
    async fn spawn_reporting_origin(
        sync_status: AxumStatusCode,
        sync_body: &'static str,
    ) -> (SocketAddr, Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        let bodies = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&bodies);
        let app = Router::new()
            .route(
                "/apply",
                post(|| async { (AxumStatusCode::OK, r#"{"rev":"applyrev"}"#) }),
            )
            .route(
                "/git/sync",
                post(move |body: axum::body::Bytes| {
                    let recorded = Arc::clone(&recorded);
                    async move {
                        recorded
                            .lock()
                            .unwrap()
                            .push(serde_json::from_slice(&body).unwrap_or_default());
                        (sync_status, sync_body)
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (address, bodies)
    }

    /// A read-only refresh stand-in that counts its calls.
    fn counting_read_only_refresh() -> (ReadOnlyRefresh, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let refresh = ReadOnlyRefresh::new(move || {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Ok(serde_json::json!({
                    "rev": "mainrev",
                    "baseRev": "mainrev",
                    "gitSyncStatus": "unchanged",
                    "checkoutMoved": true,
                    "conflictedPaths": [],
                    "rejectedPaths": [],
                    "unpushedRefs": 0
                }))
            }
        });
        (refresh, calls)
    }

    fn pre_turn_refresh<'a>(
        controller: &'a reqwest::Url,
        workspace_token: Option<&'a str>,
        local_origin: Option<LocalOriginSync>,
    ) -> PreTurnRefresh<'a> {
        PreTurnRefresh {
            refresh_client: None,
            controller_base_url: controller,
            workspace_token,
            project_id: Uuid::new_v4(),
            runtime_id: Uuid::new_v4(),
            job_id: Uuid::new_v4(),
            run_id: Some(Uuid::new_v4()),
            local_origin,
            has_git_remote: true,
        }
    }

    #[tokio::test]
    async fn pre_turn_refresh_runs_under_a_lease_on_this_runtimes_origin() -> Result<()> {
        let origin_id = Uuid::new_v4();
        let (origin_address, bodies) = spawn_reporting_origin(
            AxumStatusCode::OK,
            r#"{"rev":"mainrev","baseRev":"mainrev","gitSyncStatus":"published",
                "checkoutMoved":true,"conflictedPaths":["src/a.rs"],
                "recoveryRef":"refs/instafy/recovery/o/x-conflict-1",
                "rejectedPaths":[],"unpushedRefs":0}"#,
        )
        .await;
        let (controller_address, token_mints) =
            spawn_stub_controller(origin_id, format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let (read_only, read_only_calls) = counting_read_only_refresh();

        let outcome = refresh_before_turn(pre_turn_refresh(
            &controller,
            Some("workspace-token"),
            Some(LocalOriginSync {
                origin_id,
                endpoint: format!("http://{origin_address}"),
                read_only_refresh: Some(read_only),
                working_state: None,
            }),
        ))
        .await;

        ensure!(outcome.mode == "refresh", "{outcome:?}");
        ensure!(token_mints.load(Ordering::SeqCst) == 1);
        ensure!(read_only_calls.load(Ordering::SeqCst) == 0);
        let bodies = bodies.lock().unwrap().clone();
        ensure!(
            bodies == vec![serde_json::json!({ "mode": "refresh" })],
            "{bodies:?}"
        );
        let artifact = outcome.artifact();
        ensure!(artifact["kind"] == "origin/refresh");
        ensure!(artifact["metadata"]["mode"] == "refresh");
        ensure!(artifact["metadata"]["checkoutMoved"] == true);
        // Work an earlier turn could not bring onto main is named in this turn.
        ensure!(
            outcome.not_saved_sentences()
                == vec!["Not saved: src/a.rs (kept at refs/instafy/recovery/o/x-conflict-1)"]
        );
        Ok(())
    }

    #[tokio::test]
    async fn pre_turn_refresh_falls_back_to_read_only_without_a_lease() -> Result<()> {
        let (controller, requests) = spawn_refusing_controller().await;
        let (read_only, read_only_calls) = counting_read_only_refresh();

        let outcome = refresh_before_turn(pre_turn_refresh(
            &controller,
            Some("workspace-token"),
            Some(LocalOriginSync {
                origin_id: Uuid::new_v4(),
                endpoint: "http://127.0.0.1:9".to_string(),
                read_only_refresh: Some(read_only.clone()),
                working_state: None,
            }),
        ))
        .await;
        ensure!(outcome.mode == "read_only", "{outcome:?}");
        ensure!(read_only_calls.load(Ordering::SeqCst) == 1);
        ensure!(
            requests.load(Ordering::SeqCst) == 1,
            "one lease attempt, no retry"
        );
        ensure!(outcome.lease_error.is_some());
        ensure!(outcome.artifact()["metadata"]["checkoutMoved"] == true);

        // No workspace token at all: straight to the read-only refresh.
        let outcome = refresh_before_turn(pre_turn_refresh(
            &controller,
            None,
            Some(LocalOriginSync {
                origin_id: Uuid::new_v4(),
                endpoint: "http://127.0.0.1:9".to_string(),
                read_only_refresh: Some(read_only),
                working_state: None,
            }),
        ))
        .await;
        ensure!(outcome.mode == "read_only", "{outcome:?}");
        ensure!(read_only_calls.load(Ordering::SeqCst) == 2);
        ensure!(requests.load(Ordering::SeqCst) == 1);
        Ok(())
    }

    /// A controller whose `/lease/acquire` answers `status` with `body`.
    async fn spawn_lease_answering_controller(
        status: AxumStatusCode,
        body: &'static str,
    ) -> reqwest::Url {
        let app = Router::new().route(
            "/lease/acquire",
            post(move || async move { (status, body) }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        reqwest::Url::parse(&format!("http://{address}/")).unwrap()
    }

    /// The controller refusing the job the workspace lease outright (403) is
    /// recorded: the job may not write the space, so its save will be refused
    /// too, and a turn that must write files ends before its model runs
    /// (`jobs::turn_that_cannot_save`). A lease someone else holds for a
    /// moment (409), or any other failure, is not a refusal: the save may
    /// still land. The refresh still runs read-only either way, and the
    /// lease's error reads as it did.
    #[tokio::test]
    async fn pre_turn_refresh_records_a_lease_the_controller_refuses_this_job() -> Result<()> {
        let refused_body =
            r#"{"message":"legacy job token is not allowed to mutate this workspace scope"}"#;
        for (status, body, saves_refused) in [
            (AxumStatusCode::FORBIDDEN, refused_body, true),
            (AxumStatusCode::CONFLICT, r#"{"message":"held"}"#, false),
            (AxumStatusCode::BAD_GATEWAY, "", false),
        ] {
            let controller = spawn_lease_answering_controller(status, body).await;
            let (read_only, read_only_calls) = counting_read_only_refresh();
            let outcome = refresh_before_turn(pre_turn_refresh(
                &controller,
                Some("workspace-token"),
                Some(LocalOriginSync {
                    origin_id: Uuid::new_v4(),
                    endpoint: "http://127.0.0.1:9".to_string(),
                    read_only_refresh: Some(read_only),
                    working_state: None,
                }),
            ))
            .await;
            ensure!(outcome.mode == "read_only", "{status}: {outcome:?}");
            ensure!(read_only_calls.load(Ordering::SeqCst) == 1);
            ensure!(
                outcome.saves_refused == saves_refused,
                "{status}: {outcome:?}"
            );
            if saves_refused {
                ensure!(
                    outcome.lease_error.as_deref()
                        == Some(
                            format!(
                                "workspace lease acquire failed (403 Forbidden): {refused_body}"
                            )
                            .as_str()
                        ),
                    "{outcome:?}"
                );
            }
        }

        // Refused, with nothing to refresh read-only from: still recorded.
        let controller =
            spawn_lease_answering_controller(AxumStatusCode::FORBIDDEN, refused_body).await;
        let outcome = refresh_before_turn(pre_turn_refresh(
            &controller,
            Some("workspace-token"),
            Some(LocalOriginSync {
                origin_id: Uuid::new_v4(),
                endpoint: "http://127.0.0.1:9".to_string(),
                read_only_refresh: None,
                working_state: None,
            }),
        ))
        .await;
        ensure!(
            outcome.mode == "skipped" && outcome.saves_refused,
            "{outcome:?}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn pre_turn_refresh_only_moves_this_runtimes_own_checkout() -> Result<()> {
        let (origin_address, bodies) =
            spawn_reporting_origin(AxumStatusCode::OK, r#"{"rev":"x"}"#).await;
        // The controller selects some other origin.
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let (read_only, read_only_calls) = counting_read_only_refresh();
        let local = LocalOriginSync {
            origin_id: Uuid::new_v4(),
            endpoint: "http://127.0.0.1:9".to_string(),
            read_only_refresh: Some(read_only),
            working_state: None,
        };

        let outcome = refresh_before_turn(pre_turn_refresh(
            &controller,
            Some("workspace-token"),
            Some(local.clone()),
        ))
        .await;
        ensure!(outcome.mode == "skipped", "{outcome:?}");
        ensure!(outcome.skipped_reason == Some("origin_not_local"));
        ensure!(bodies.lock().unwrap().is_empty());

        // Nothing to refresh from, or no origin in this process: no calls.
        let mut no_remote = pre_turn_refresh(&controller, Some("workspace-token"), Some(local));
        no_remote.has_git_remote = false;
        ensure!(refresh_before_turn(no_remote).await.skipped_reason == Some("no_git_remote"));
        let outcome =
            refresh_before_turn(pre_turn_refresh(&controller, Some("workspace-token"), None)).await;
        ensure!(outcome.skipped_reason == Some("no_local_origin"));
        ensure!(read_only_calls.load(Ordering::SeqCst) == 0);
        Ok(())
    }

    #[tokio::test]
    async fn a_partial_save_records_each_path_and_says_what_was_not_saved() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir_all(temp.path().join("src"))?;
        std::fs::write(temp.path().join("src/a.rs"), "fn a() {}\n")?;
        std::fs::write(temp.path().join(".env"), "TOKEN=1\n")?;
        let (origin_address, bodies) = spawn_reporting_origin(
            AxumStatusCode::OK,
            r#"{"rev":"p","baseRev":"r","gitSyncStatus":"partial",
                "recoveryRef":"refs/instafy/recovery/o/x-conflict-1",
                "conflictedPaths":["src/a.rs"],
                "rejectedPaths":[{"path":".env","reason":"ignored","keptSavedVersion":false}],
                "unpushedRefs":0,"checkoutMoved":true}"#,
        )
        .await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let (artifacts, not_saved) = checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[
                changed_file_descriptor("src/a.rs"),
                changed_file_descriptor(".env"),
            ],
        )
        .await;

        let sent = bodies.lock().unwrap().clone();
        ensure!(sent.len() == 1);
        ensure!(
            sent[0]["paths"] == serde_json::json!([".env", "src/a.rs"]),
            "{sent:?}"
        );
        ensure!(artifacts.len() == 1, "{artifacts:?}");
        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "partial", "{metadata}");
        ensure!(metadata["conflictedPaths"] == serde_json::json!(["src/a.rs"]));
        ensure!(
            metadata["rejectedPaths"]
                == serde_json::json!([{"path": ".env", "reason": "ignored", "keptSavedVersion": false}])
        );
        ensure!(metadata["recoveryRef"] == "refs/instafy/recovery/o/x-conflict-1");
        ensure!(metadata["gitRev"] == "p");
        ensure!(
            not_saved
                == vec![
                    "Not saved: src/a.rs (kept at refs/instafy/recovery/o/x-conflict-1)",
                    "Not saved: .env (ignored by .gitignore)",
                ],
            "{not_saved:?}"
        );
        Ok(())
    }

    const STOPPING_BODY: &str = r#"{"error":"the workspace is stopping and its work is kept on recovery refs; save again after it restarts",
        "code":"workspace_stopping","retryable":true}"#;

    /// The `/sync` lane during a stop: the origin's `workspace_stopping`
    /// answer is not a merge conflict.
    #[tokio::test]
    async fn a_sync_during_a_stop_is_not_reported_as_a_conflict() -> Result<()> {
        let origin_id = Uuid::new_v4();
        let (origin_address, _) =
            spawn_reporting_origin(AxumStatusCode::SERVICE_UNAVAILABLE, STOPPING_BODY).await;
        let (controller_address, _) =
            spawn_stub_controller(origin_id, format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let outcome = super::git_sync_with_lease(
            &reqwest::Client::new(),
            &controller,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            "instafy: sync",
            None,
        )
        .await?;
        match outcome {
            super::GitSyncOutcome::Stopping { message } => {
                ensure!(message.contains("stopping"), "{message}")
            }
            other => anyhow::bail!("expected Stopping, got {other:?}"),
        }

        // A 409 with the same code is the same answer, whatever the status.
        let (origin_address, _) =
            spawn_reporting_origin(AxumStatusCode::CONFLICT, STOPPING_BODY).await;
        let (controller_address, _) =
            spawn_stub_controller(origin_id, format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let outcome = super::git_sync_with_lease(
            &reqwest::Client::new(),
            &controller,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            "instafy: sync",
            None,
        )
        .await?;
        ensure!(
            matches!(outcome, super::GitSyncOutcome::Stopping { .. }),
            "{outcome:?}"
        );
        Ok(())
    }

    /// A save the origin refuses because dismissed work is still on the
    /// branch (its `dismissal_not_applied`, a 422) is a failure with the
    /// origin's reason, never a merge conflict, on either lane.
    #[tokio::test]
    async fn a_dismissal_that_could_not_be_applied_is_not_reported_as_a_conflict() -> Result<()> {
        const BODY: &str = r#"{"error":"dismissed recovery work could not be taken off this workspace's branch, so nothing was saved: branch move broke",
            "code":"dismissal_not_applied","retryable":false}"#;
        let (origin_address, _) =
            spawn_reporting_origin(AxumStatusCode::UNPROCESSABLE_ENTITY, BODY).await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let outcome = super::git_sync_with_lease(
            &reqwest::Client::new(),
            &controller,
            "controller-token",
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            "instafy: sync",
            None,
        )
        .await?;
        match outcome {
            super::GitSyncOutcome::Failed { message } => {
                ensure!(message.contains("dismissed recovery work"), "{message}")
            }
            other => anyhow::bail!("expected Failed, got {other:?}"),
        }

        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("notes.md"), "hello\n")?;
        let (artifacts, _) = checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[changed_file_descriptor("notes.md")],
        )
        .await;
        let error = artifacts[0]["metadata"]["gitSyncError"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        ensure!(error.contains("dismissed recovery work"), "{error}");
        ensure!(!error.to_ascii_lowercase().contains("conflict"), "{error}");
        Ok(())
    }

    /// A checkpoint during a stop says the workspace is stopping, not that
    /// the save conflicted.
    #[tokio::test]
    async fn a_checkpoint_during_a_stop_says_the_workspace_is_stopping() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("notes.md"), "hello\n")?;
        let (origin_address, _) =
            spawn_reporting_origin(AxumStatusCode::SERVICE_UNAVAILABLE, STOPPING_BODY).await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let (artifacts, _) = checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[changed_file_descriptor("notes.md")],
        )
        .await;
        let error = artifacts[0]["metadata"]["gitSyncError"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        ensure!(error.contains("the workspace is stopping"), "{error}");
        ensure!(!error.to_ascii_lowercase().contains("conflict"), "{error}");
        Ok(())
    }

    #[tokio::test]
    async fn a_save_that_kept_nothing_on_main_names_where_the_work_is() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("notes.md"), "hello\n")?;
        let (origin_address, _) = spawn_reporting_origin(
            AxumStatusCode::SERVICE_UNAVAILABLE,
            r#"{"error":"Not saved: could not reach the saved history (kept at refs/instafy/local-recovery/x-unpublished-2)",
                "code":"not_saved","gitSyncStatus":"unpublished","retryable":true,
                "recoveryRef":"refs/instafy/local-recovery/x-unpublished-2",
                "conflictedPaths":[],"rejectedPaths":[],"unpushedRefs":1}"#,
        )
        .await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let (artifacts, not_saved) = checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[changed_file_descriptor("notes.md")],
        )
        .await;
        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "failed", "{metadata}");
        ensure!(
            metadata["recoveryRef"] == "refs/instafy/local-recovery/x-unpublished-2",
            "{metadata}"
        );
        ensure!(
            metadata["gitSyncError"]
                .as_str()
                .is_some_and(|error| error.starts_with("Not saved:")),
            "{metadata}"
        );
        ensure!(
            not_saved
                == vec![
                    "Not saved: notes.md (kept at refs/instafy/local-recovery/x-unpublished-2)"
                ],
            "{not_saved:?}"
        );
        Ok(())
    }

    /// A turn that worked in a folder of its own saves by merging into the space's folder
    /// (docs/Local-Engine-Turns.md 11.23), through a real origin that checks `expected`: a file
    /// the space still holds as the turn found it takes the turn's version, a new file goes in,
    /// a text file both changed merges three ways and keeps the space's own line, and a file
    /// whose line both changed keeps the space's version, with the turn's kept on a `conflict`
    /// recovery ref. What a person saves as the save comes in is read again and merged too. The
    /// mark that makes a script runnable comes as the turn changed it, else it stays as the space
    /// has it. The save publishes what it applied.
    #[tokio::test]
    async fn a_turn_folders_save_merges_into_the_space_through_its_origin() -> Result<()> {
        use super::super::turn_folder;
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed)?;
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        git(&seed, &["init", "-q", "-b", "main"]);
        let readme = "one\ntwo\nthree\nfour\nfive\nsix\n";
        std::fs::write(seed.join("README.md"), readme)?;
        std::fs::write(seed.join("plain.md"), "plain\n")?;
        std::fs::write(seed.join("clash.md"), "first\n")?;
        let write_script = |path: std::path::PathBuf, content: &str, mode: u32| {
            std::fs::write(&path, content)?;
            #[cfg(unix)]
            std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(mode))?;
            Ok::<_, std::io::Error>(())
        };
        write_script(seed.join("off.sh"), "echo first\n", 0o755)?;
        write_script(seed.join("on.sh"), "echo first\n", 0o644)?;
        write_script(seed.join("run.sh"), "echo first\n", 0o755)?;
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);
        let workspace = root.join("ws");
        std::fs::create_dir_all(&workspace)?;
        let origin_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let endpoint = format!("http://127.0.0.1:{origin_port}");
        let project_id = Uuid::new_v4();
        let edited = workspace.join("README.md");
        let controller_address =
            spawn_controller_for_real_origin(project_id, origin_id, endpoint.clone(), move || {
                let text = std::fs::read_to_string(&edited).unwrap();
                std::fs::write(&edited, text.replace("four\n", "FOUR\n")).unwrap();
            })
            .await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let config = origin_http_server::config::ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.clone(),
            git_remote_url: Some(format!("file://{}", remote.display())),
            git_remote_base_url: None,
            git_branch: "main".into(),
            git_remote_name: "origin".into(),
            git_author_name: "Instafy Origin".into(),
            git_author_email: "origin@instafy.dev".into(),
            bind_host: "127.0.0.1".into(),
            bind_port: origin_port,
            controller_base_url: controller.clone(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: controller.join("/.well-known/jwks.json")?,
            skip_auth: false,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(60),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: true,
        };
        origin_http_server::git::ensure_git_checkout(&config, None)?;
        let mut server = origin_http_server::server::OriginHttpServer::new(config)?;
        server.start().await?;
        let result = async {
            // A repository of its own in the space's folder, of which nothing is saved yet.
            let web = workspace.join("web");
            std::fs::create_dir(&web)?;
            git(&web, &["init", "-q", "-b", "main"]);
            std::fs::write(web.join("page.tsx"), readme)?;
            std::fs::write(web.join("clash.ts"), "first\n")?;
            // The turn's folder: a copy of the space's, its repository included.
            let turn = root.join("turn");
            let copied = std::process::Command::new("cp")
                .args(["-R", workspace.to_str().unwrap(), turn.to_str().unwrap()])
                .status()?;
            ensure!(copied.success(), "the copy");
            let turn_folder = turn_folder::TurnFolder::at(&turn);
            let started = turn_folder.begin().await?;
            // The turn's changes.
            std::fs::write(turn.join("plain.md"), "plain, by the turn\n")?;
            std::fs::write(turn.join("README.md"), readme.replace("two\n", "TWO\n"))?;
            std::fs::write(turn.join("clash.md"), "the turn's\n")?;
            std::fs::write(turn.join("new.md"), "new\n")?;
            write_script(turn.join("run.sh"), "echo the turn's\n", 0o755)?;
            write_script(turn.join("made.sh"), "echo made\n", 0o755)?;
            write_script(turn.join("off.sh"), "echo first\n", 0o644)?;
            write_script(turn.join("on.sh"), "echo the turn's\n", 0o644)?;
            std::fs::write(turn.join("web/page.tsx"), readme.replace("two\n", "TWO\n"))?;
            std::fs::write(turn.join("web/clash.ts"), "the turn's\n")?;
            // Meanwhile in the space's folder.
            std::fs::write(
                workspace.join("README.md"),
                readme.replace("six\n", "SIX\n"),
            )?;
            std::fs::write(workspace.join("clash.md"), "the space's\n")?;
            write_script(workspace.join("on.sh"), "echo first\n", 0o755)?;
            std::fs::write(web.join("clash.ts"), "the space's\n")?;
            std::fs::write(web.join("page.tsx"), readme.replace("six\n", "SIX\n"))?;
            let changes = turn_folder.changes(&started).await.context("changes")?;
            let files = changes.files;
            let found = changes.found;
            let paths: Vec<String> = files
                .iter()
                .map(|file| file.workspace_path.clone())
                .collect();
            ensure!(
                paths
                    == [
                        "README.md",
                        "clash.md",
                        "made.sh",
                        "new.md",
                        "off.sh",
                        "on.sh",
                        "plain.md",
                        "run.sh",
                        "web/clash.ts",
                        "web/page.tsx"
                    ],
                "{paths:?}"
            );
            let saved = super::save_turn_folder(
                &controller,
                "workspace-token",
                project_id,
                Uuid::new_v4(),
                Uuid::new_v4(),
                None,
                super::TurnFolderSave {
                    turn_folder: &turn_folder,
                    space_folder: &workspace,
                    found: &found,
                    agent: "alpha",
                },
                &files,
                None,
                Some(LocalOriginSync {
                    origin_id,
                    endpoint: endpoint.clone(),
                    read_only_refresh: None,
                    working_state: None,
                }),
                "Change the docs",
            )
            .await?;
            ensure!(
                saved.saved
                    == [
                        "README.md",
                        "made.sh",
                        "new.md",
                        "off.sh",
                        "on.sh",
                        "plain.md",
                        "run.sh",
                        "web/page.tsx"
                    ],
                "{saved:?}"
            );
            ensure!(saved.merged == ["README.md", "web/page.tsx"], "{saved:?}");
            ensure!(saved.kept == ["clash.md", "web/clash.ts"], "{saved:?}");
            let result = saved.result.as_ref().context("an apply")?;
            ensure!(
                result.git_sync_error.is_none(),
                "{:?}",
                result.git_sync_error
            );
            let merged = readme.replace("two\n", "TWO\n").replace("six\n", "SIX\n");
            ensure!(
                std::fs::read_to_string(workspace.join("README.md"))?
                    == merged.replace("four\n", "FOUR\n")
            );
            ensure!(std::fs::read_to_string(workspace.join("plain.md"))? == "plain, by the turn\n");
            ensure!(std::fs::read_to_string(workspace.join("new.md"))? == "new\n");
            ensure!(std::fs::read_to_string(workspace.join("clash.md"))? == "the space's\n");
            ensure!(git(&remote, &["show", "main:plain.md"]) == "plain, by the turn");
            ensure!(git(&remote, &["show", "main:new.md"]) == "new");
            ensure!(git(&remote, &["show", "main:run.sh"]) == "echo the turn's");
            #[cfg(unix)]
            for (script, mode) in [
                ("made.sh", "100755 "),
                ("off.sh", "100644 "),
                ("on.sh", "100755 "),
                ("run.sh", "100755 "),
            ] {
                let entry = git(&remote, &["ls-tree", "main", script]);
                ensure!(entry.starts_with(mode), "{entry}");
            }
            ensure!(git(&remote, &["show", "main:web/page.tsx"]) == merged.trim_end());
            ensure!(web.join(".git/HEAD").is_file(), "its own repository stays");
            // The turn's version of the clash, kept from its folder.
            turn_folder.done();
            let kept = server
                .turn_folders()
                .context("the origin's turn folders")?
                .keep(turn.clone(), saved.kept.clone())
                .await?
                .context("something kept")?;
            for path in ["clash.md", "web/clash.ts"] {
                ensure!(
                    git(
                        &workspace,
                        &[
                            "--git-dir=.instafy/.git",
                            "show",
                            &format!("{}:{path}", kept.reference)
                        ]
                    ) == "the turn's",
                    "{path}: {kept:?}"
                );
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        server.stop().await?;
        result
    }

    /// What a person saves after a turn's save read the folder, and before the origin applies
    /// it, stays there and is what the version holds, whether they changed a file the turn
    /// changed, made one again that it removed, or made a script runnable. The turn's other
    /// changes are saved too.
    #[tokio::test]
    async fn a_save_never_writes_over_what_changed_since_it_was_read() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let (remote, seed, workspace) =
            (root.join("remote.git"), root.join("seed"), root.join("ws"));
        for folder in [&remote, &seed, &workspace] {
            std::fs::create_dir(folder)?;
        }
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        git(&seed, &["init", "-q", "-b", "main"]);
        for path in ["edited.md", "plain.md", "removed.md", "run.sh"] {
            std::fs::write(seed.join(path), "first\n")?;
        }
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);

        let origin_id = Uuid::new_v4();
        let project_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let endpoint = format!("http://127.0.0.1:{origin_port}");
        let edited = workspace.clone();
        let controller_address =
            spawn_controller_for_real_origin(project_id, origin_id, endpoint.clone(), move || {
                for path in ["edited.md", "removed.md"] {
                    std::fs::write(edited.join(path), "the person's\n").unwrap();
                }
                #[cfg(unix)]
                std::fs::set_permissions(
                    edited.join("run.sh"),
                    std::os::unix::fs::PermissionsExt::from_mode(0o755),
                )
                .unwrap();
            })
            .await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let config = origin_http_server::config::ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.clone(),
            git_remote_url: Some(format!("file://{}", remote.display())),
            git_remote_base_url: None,
            git_branch: "main".into(),
            git_remote_name: "origin".into(),
            git_author_name: "Instafy Origin".into(),
            git_author_email: "origin@instafy.dev".into(),
            bind_host: "127.0.0.1".into(),
            bind_port: origin_port,
            controller_base_url: controller.clone(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: controller.join("/.well-known/jwks.json")?,
            skip_auth: false,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(60),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: true,
        };
        origin_http_server::git::ensure_git_checkout(&config, None)?;
        let mut server = origin_http_server::server::OriginHttpServer::new(config)?;
        server.start().await?;
        let result = async {
            // The turn worked in this folder.
            for path in ["edited.md", "plain.md", "run.sh"] {
                std::fs::write(workspace.join(path), "the turn's\n")?;
            }
            std::fs::remove_file(workspace.join("removed.md"))?;
            let saved = commit_to_hosted_origin(
                &controller,
                "workspace-token",
                project_id,
                Uuid::new_v4(),
                Uuid::new_v4(),
                None,
                &workspace,
                &[
                    changed_file_descriptor("edited.md"),
                    changed_file_descriptor("plain.md"),
                    removed_file_descriptor("removed.md"),
                    changed_file_descriptor("run.sh"),
                ],
                Some(true),
                None,
                Some(LocalOriginSync {
                    origin_id,
                    endpoint,
                    read_only_refresh: None,
                    working_state: None,
                }),
                "Change the docs",
            )
            .await?
            .context("expected a commit result")?;
            ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
            for (path, holds) in [
                ("edited.md", "the person's"),
                ("plain.md", "the turn's"),
                ("removed.md", "the person's"),
                ("run.sh", "the turn's"),
            ] {
                let here = std::fs::read_to_string(workspace.join(path))?;
                ensure!(here.trim_end() == holds, "{path} holds {here:?}");
                let there = git(&remote, &["show", &format!("main:{path}")]);
                ensure!(there == holds, "the version's {path} holds {there:?}");
            }
            #[cfg(unix)]
            {
                let script = git(&remote, &["ls-tree", "main", "run.sh"]);
                ensure!(script.starts_with("100755 "), "{script}");
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        server.stop().await?;
        result
    }

    /// Controller stand-in for a real origin: publishes a JWKS, grants
    /// `lease_id`, mints a signed `fs.write` origin token for it (for
    /// `origin_endpoint`), answers the origin's lease check and its
    /// `git.write` exchange. `on_lease_check` runs once, before the first such
    /// answer: a save has read its files by then, and nothing of it is applied.
    async fn spawn_controller_for_real_origin(
        project_id: Uuid,
        origin_id: Uuid,
        origin_endpoint: String,
        on_lease_check: impl FnOnce() + Send + 'static,
    ) -> SocketAddr {
        use axum::Json;
        use axum::routing::get;
        use base64::Engine as _;
        use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
        use ring::rand::SystemRandom;
        use ring::signature::{Ed25519KeyPair, KeyPair as _};

        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let jwks = serde_json::json!({
            "keys": [{
                "kty": "OKP", "crv": "Ed25519", "alg": "EdDSA", "use": "sig",
                "kid": "stub-key",
                "x": URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref()),
            }]
        });
        let pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            STANDARD.encode(pkcs8.as_ref())
        );
        let encoding_key = jsonwebtoken::EncodingKey::from_ed_pem(pem.as_bytes()).unwrap();
        let lease_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let now = chrono::Utc::now().timestamp();
        let origin_token = jsonwebtoken::encode(
            &jsonwebtoken::Header {
                kid: Some("stub-key".to_string()),
                ..jsonwebtoken::Header::new(jsonwebtoken::Algorithm::EdDSA)
            },
            &serde_json::json!({
                "aud": origin_id.to_string(),
                "sub": user_id.to_string(),
                "project_id": project_id.to_string(),
                "origin_id": origin_id.to_string(),
                "runtime_id": runtime_id.to_string(),
                "protocol": "http",
                "scopes": ["fs.write"],
                "lease_id": lease_id.to_string(),
                "iat": now,
                "exp": now + 300,
            }),
            &encoding_key,
        )
        .unwrap();
        let lease = serde_json::json!({
            "lease": {
                "leaseId": lease_id,
                "projectId": project_id,
                "userId": user_id,
                "runtimeId": runtime_id,
                "expiresAt": (chrono::Utc::now() + chrono::Duration::minutes(5)).to_rfc3339(),
            }
        });
        let access = serde_json::json!({
            "originId": origin_id,
            "endpoint": origin_endpoint,
            "mode": "hosted",
            "token": origin_token,
            "leaseId": lease_id,
        });
        let on_lease_check = Arc::new(std::sync::Mutex::new(Some(on_lease_check)));
        let app = Router::new()
            .route(
                "/.well-known/jwks.json",
                get(move || {
                    let jwks = jwks.clone();
                    async move { Json(jwks) }
                }),
            )
            .route(
                "/lease/acquire",
                post(move || async move { Json(serde_json::json!({ "leaseId": lease_id })) }),
            )
            .route(
                "/lease/release",
                post(|| async { (AxumStatusCode::OK, "{}") }),
            )
            .route(
                "/access_token",
                post(move || {
                    let access = access.clone();
                    async move { Json(access) }
                }),
            )
            .route(
                "/projects/:project/lease",
                get(move || {
                    let (lease, first) = (lease.clone(), on_lease_check.lock().unwrap().take());
                    async move {
                        if let Some(act) = first {
                            act();
                        }
                        Json(lease)
                    }
                }),
            )
            .route(
                "/projects/:project/git/access_token",
                post(|| async {
                    Json(serde_json::json!({ "token": "git-token", "expiresIn": 60 }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        address
    }

    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        let output = crate::git_env::git_command()
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "Seed")
            .env("GIT_AUTHOR_EMAIL", "seed@example.com")
            .env("GIT_COMMITTER_NAME", "Seed")
            .env("GIT_COMMITTER_EMAIL", "seed@example.com")
            .output()
            .expect("git runs");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[tokio::test]
    async fn isolated_checkpoint_rejects_a_different_origin_before_source_mutation() -> Result<()> {
        let workspace = tempfile::tempdir()?;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), "http://127.0.0.1:9".into()).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}"))?;
        let mut checkpoint =
            lane_checkpoint(&controller, Some("workspace-token"), workspace.path());
        checkpoint.local_origin = Some(LocalOriginSync {
            origin_id: Uuid::new_v4(),
            endpoint: "http://127.0.0.1:9".into(),
            read_only_refresh: None,
            working_state: None,
        });
        let result = super::checkpoint_isolated_scope(checkpoint, vec!["owned.txt".into()], || {
            panic!("a remote origin must not authorize local mutation")
        })
        .await;
        ensure!(
            result
                .err()
                .context("remote origin was accepted")?
                .to_string()
                .contains("this runtime's local origin")
        );
        Ok(())
    }

    #[tokio::test]
    async fn isolated_checkpoint_preserves_a_studio_save_after_the_scoped_commit() -> Result<()> {
        use super::super::isolated_worker::commit_isolated_changes;
        use super::super::isolated_workspace::{
            IsolatedFileChange, IsolatedWorkspace, SnapshotLimits,
        };
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed)?;
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("README.md"), "original\n")?;
        std::fs::write(seed.join("delete.txt"), "delete me\n")?;
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);
        let workspace = root.join("ws");
        std::fs::create_dir_all(&workspace)?;
        let origin_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let endpoint = format!("http://127.0.0.1:{origin_port}");
        let project_id = Uuid::new_v4();
        let controller_address =
            spawn_controller_for_real_origin(project_id, origin_id, endpoint.clone(), || {}).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let mut checkpoint = lane_checkpoint(&controller, Some("workspace-token"), &workspace);
        checkpoint.project_id = project_id;
        checkpoint.local_origin = Some(LocalOriginSync {
            origin_id,
            endpoint: endpoint.clone(),
            read_only_refresh: None,
            working_state: None,
        });
        let mut server = origin_http_server::server::OriginHttpServer::new(
            origin_http_server::config::ServerConfig {
                project_id,
                origin_id,
                workspace_root: workspace.clone(),
                git_remote_url: Some(format!("file://{}", remote.display())),
                git_remote_base_url: None,
                git_branch: "main".into(),
                git_remote_name: "origin".into(),
                git_author_name: "Instafy Origin".into(),
                git_author_email: "origin@instafy.dev".into(),
                bind_host: "127.0.0.1".into(),
                bind_port: origin_port,
                controller_base_url: controller.clone(),
                controller_internal_token: None,
                controller_token_source: None,
                jwks_url: controller.join("/.well-known/jwks.json")?,
                skip_auth: false,
                enable_presence_heartbeat: false,
                presence_interval: Duration::from_secs(60),
                max_archive_bytes: 1024 * 1024,
                staging_base: None,
                multi_tenant: false,
                hosted_checkout: true,
            },
        )?;
        server.start().await?;
        let snapshot = IsolatedWorkspace::snapshot(&workspace, SnapshotLimits::default())?;
        let changes = vec![
            IsolatedFileChange {
                path: "README.md".into(),
                contents: Some(b"worker\n".to_vec()),
                executable: false,
            },
            IsolatedFileChange {
                path: "delete.txt".into(),
                contents: None,
                executable: false,
            },
        ];
        let client = reqwest::Client::new();
        let access: serde_json::Value = client
            .post(controller.join("/access_token")?)
            .send()
            .await?
            .json()
            .await?;
        let origin_token = access["token"]
            .as_str()
            .context("fixture token")?
            .to_owned();
        let archive = build_zip_archive(&[
            UploadEntry {
                path: "README.md".into(),
                bytes: b"Studio save\n".to_vec(),
                encoding: "utf8".into(),
                executable: None,
            },
            UploadEntry {
                path: "later.txt".into(),
                bytes: b"later edit\n".to_vec(),
                encoding: "utf8".into(),
                executable: None,
            },
        ])?;
        let manifest = serde_json::to_vec(&serde_json::json!({
            "projectId": project_id, "leaseId": access["leaseId"], "files": [{"path":"README.md"},{"path":"later.txt"}],
            "expected": {"README.md": origin_http_server::workspace_git::blob_oid(b"worker\n"), "later.txt": null}
        }))?;
        let (committed, commit_ready) = tokio::sync::oneshot::channel();
        let (saved, save_ready) = std::sync::mpsc::channel();
        let apply_workspace = workspace.clone();
        let publish = super::checkpoint_isolated_scope(
            checkpoint,
            vec!["README.md".into(), "delete.txt".into()],
            move || {
                let commit = commit_isolated_changes(
                    &snapshot,
                    &changes,
                    &crate::job_cancel::JobCancelSignal::new(),
                    &apply_workspace,
                    |path| matches!(path, "README.md" | "delete.txt"),
                )?;
                let _ = committed.send(());
                save_ready
                    .recv_timeout(Duration::from_secs(10))
                    .context("Studio save did not finish")?;
                Ok(commit)
            },
        );
        let save = async {
            commit_ready.await?;
            // The real origin /apply must acquire the same workspace lock, and
            // must finish before the worker's publication request is sent.
            let outcome = send_origin_apply_with_retry(
                &client,
                &format!("{endpoint}/apply"),
                &origin_token,
                &manifest,
                &archive,
            )
            .await;
            let _ = saved.send(());
            outcome
        };
        let (published, saved) = tokio::join!(publish, save);
        let result = async {
            saved?;
            let published = published?;
            ensure!(
                published.git_sync_error.is_none(),
                "{:?}",
                published.git_sync_error
            );
            ensure!(git(&remote, &["show", "main:README.md"]) == "worker");
            let tree = git(&remote, &["ls-tree", "-r", "--name-only", "main"]);
            ensure!(
                !tree
                    .lines()
                    .any(|path| matches!(path, "delete.txt" | "later.txt")),
                "{tree}"
            );
            ensure!(std::fs::read_to_string(workspace.join("README.md"))? == "Studio save\n");
            ensure!(std::fs::read_to_string(workspace.join("later.txt"))? == "later edit\n");
            ensure!(!workspace.join("delete.txt").exists());
            let pending = git(
                &workspace,
                &[
                    "--git-dir=.instafy/.git",
                    "--work-tree=.",
                    "status",
                    "--porcelain",
                ],
            );
            ensure!(
                pending.contains("README.md") && pending.contains("later.txt"),
                "{pending}"
            );
            Ok::<_, anyhow::Error>(())
        }
        .await;
        server.stop().await?;
        result
    }

    fn job(payload: serde_json::Value) -> crate::controller::LeaseJob {
        serde_json::from_value(serde_json::json!({ "id": Uuid::new_v4(), "payload": payload }))
            .expect("lease job")
    }

    /// `payload` as dispatch sends it from a chat everyone in the space reads.
    fn in_a_shared_chat(mut payload: serde_json::Value) -> serde_json::Value {
        payload["metadata"]["conversationVisibility"] = serde_json::json!("public");
        payload
    }

    /// History lists a turn's save by what the person asked for, in one short
    /// line, never by the space's id ("instafy: agent sync (project <id> )").
    #[test]
    fn a_saves_title_is_the_persons_request_in_one_short_line() {
        use super::{DEFAULT_VERSION_TITLE, VERSION_TITLE_MAX_CHARS, version_title};
        use serde_json::json;
        let title = |payload| version_title(&job(in_a_shared_chat(payload)));

        let tip = "Add a one-line tip about the best time to visit.";
        assert_eq!(title(json!({ "prompt_text": tip })), tip);
        // What the chat showed, when other words ran.
        assert_eq!(
            title(json!({
                "prompt_text": "Add a tip.\n\n[Attached: notes.txt]",
                "metadata": { "displayContent": "  Add a tip.  " },
            })),
            "Add a tip."
        );
        // The first line that says anything, its spaces collapsed.
        assert_eq!(
            title(json!({ "prompt_text": "```\n  Fix   the\ttitle  \nand more" })),
            "Fix the title"
        );
        // A long request is cut at a word.
        let long = title(json!({
            "prompt_text": "Plan 3 days in Seville for a first visit: where to stay, what to see each day, on a map."
        }));
        assert_eq!(
            long,
            "Plan 3 days in Seville for a first visit: where to stay, what to see…"
        );
        assert!(long.chars().count() <= VERSION_TITLE_MAX_CHARS);
        // A link keeps only its site's name; addresses and mentions stay out.
        assert_eq!(
            title(json!({
                "prompt_text": "Put https://ada:pw@www.Example.com:8443/doc?token=abc and \
                    docs.example.org/d/1AbC/edit on the page, rated 4.5/5, mail ada@example.com @octo"
            })),
            "Put example.com and docs.example.org on the page, rated 4.5/5, mail"
        );

        // A hand-back carries on the person's message the routing step sent
        // to the browser; its own words are the controller's.
        let hand_back = |record: serde_json::Value| {
            json!({
                "prompt_text": "Continue building with what the browser turn found.",
                "metadata": { "browserHandBack": record },
            })
        };
        assert_eq!(
            title(hand_back(json!({
                "verified": true,
                "personRequest": "Compare the three latest Framework laptops on a page.",
                "request": "Read each laptop's own page.",
            }))),
            "Compare the three latest Framework laptops on a page."
        );
        // A card's hand-back has only the building turn's words for the browser.
        assert_eq!(
            title(hand_back(
                json!({ "verified": true, "request": "Read each laptop's own page." })
            )),
            DEFAULT_VERSION_TITLE
        );
        // A team plan's helper works from the plan's words.
        assert_eq!(
            title(json!({
                "prompt_text": "Skill-authored multi-agent plan. Each sibling agent must follow its assigned prompt segment.",
                "metadata": { "multiAgentPlan": { "role": "worker" } },
            })),
            DEFAULT_VERSION_TITLE
        );
        // A scheduled run leaves out the controller's note to Octo.
        assert_eq!(
            title(json!({
                "prompt_text": "[Scheduled automation run — carry out the requested task normally.]\n\nRefresh the prices on the comparison page.",
                "metadata": { "groupParticipation": {
                    "decision": "agent_evaluation", "enforcedBy": "runtime-controller",
                } },
            })),
            "Refresh the prices on the comparison page."
        );
        for empty in [
            json!({}),
            json!({ "prompt_text": " \n " }),
            json!({ "prompt_text": "https://" }),
        ] {
            assert_eq!(title(empty), DEFAULT_VERSION_TITLE);
        }
    }

    /// History is the whole space's and is never rewritten: a private chat's
    /// words never title a version, and nor do those of a job that does not
    /// say who reads its chat (one from an older controller).
    #[test]
    fn a_private_chats_words_never_title_a_version() {
        use super::{DEFAULT_VERSION_TITLE, version_title};
        use serde_json::json;
        let title = |payload| version_title(&job(payload));
        let tip = "Add a one-line tip about the best time to visit.";

        assert_eq!(
            title(
                json!({ "prompt_text": tip, "metadata": { "conversationVisibility": "public" } })
            ),
            tip
        );
        for metadata in [
            json!({ "conversationVisibility": "private" }),
            json!({ "conversationVisibility": "team" }),
            json!({}),
            json!({ "conversationVisibility": "private", "displayContent": tip }),
            json!({
                "conversationVisibility": "private",
                "browserHandBack": { "verified": true, "personRequest": tip },
            }),
        ] {
            assert_eq!(
                title(json!({ "prompt_text": tip, "metadata": metadata })),
                DEFAULT_VERSION_TITLE,
                "{metadata}"
            );
        }
        assert_eq!(title(json!({ "prompt_text": tip })), DEFAULT_VERSION_TITLE);
    }

    /// A link keeps only its site's name however it is typed: without its
    /// scheme, with a query or fragment and no path, on a port, or with one
    /// slash after its scheme. A host that is no site's name goes.
    #[test]
    fn a_link_typed_without_its_scheme_keeps_only_its_site() {
        use super::one_short_line;
        for (words, title) in [
            (
                "Link example.com?invite=SECRET123 on the page",
                "Link example.com on the page",
            ),
            (
                "Share Example.org#access_token=abc with the team",
                "Share example.org with the team",
            ),
            (
                "Open localhost:3000/admin?token=abc123 and fix the header",
                "Open and fix the header",
            ),
            (
                "Use https:/example.com/x?token=abc123 here",
                "Use example.com here",
            ),
            ("See 192.168.1.20:8080/setup?key=abc first", "See first"),
            (
                "Check shop.example.co.uk:8443/cart?session=abc now",
                "Check shop.example.co.uk now",
            ),
            // Not links: a question about a site, a rating, times, a folder.
            (
                "Is it on example.com? Rated 4.5/5 at 10:30/11:00, files in c:/Users",
                "Is it on example.com? Rated 4.5/5 at 10:30/11:00, files in c:/Users",
            ),
        ] {
            assert_eq!(one_short_line(words).as_deref(), Some(title), "{words}");
        }
    }

    /// A hand-back carries its message's words as that message's turn got
    /// them: a scheduled run's, or a group turn's nobody addressed, start
    /// with the controller's note to Octo, which no title keeps.
    #[test]
    fn a_hand_back_of_an_evaluated_turn_is_titled_by_its_request() {
        use super::version_title;
        use serde_json::json;
        let request = "Refresh the prices on the comparison page.";
        let title = |person_request: String| {
            version_title(&job(json!({
                "prompt_text": "Continue building with what the browser turn found.",
                "metadata": {
                    "conversationVisibility": "public",
                    "browserHandBack": { "verified": true, "personRequest": person_request },
                },
            })))
        };
        for note in [
            "[Scheduled automation run — carry out the requested task normally. If and only if \
             the task succeeds and there is nothing worth reporting, reply with exactly \
             NO_RESPONSE and nothing else. Never use NO_RESPONSE for an error or an incomplete \
             check.]",
            "[Ambient group turn — nobody addressed you (Octo, @octo) directly. Decide \
             participation first per the instafy-group-participation skill.]",
        ] {
            assert_eq!(title(format!("{note}\n\n{request}")), request, "{note}");
        }
        assert_eq!(title(request.to_string()), request);
        // Brackets that are the person's own stay.
        assert_eq!(
            title("Fix [the header] and the menu\n\nthen check".to_string()),
            "Fix [the header] and the menu"
        );
    }

    /// Selection (a), end to end against a real single-tenant origin: an
    /// ignored path in the checkpoint is reported, never published, and the
    /// rest of the turn reaches canonical `main`, as a version titled with
    /// the turn's request.
    #[tokio::test]
    async fn an_ignored_path_in_a_checkpoint_is_reported_by_a_real_origin() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed)?;
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join(".gitignore"), ".env\n")?;
        std::fs::write(seed.join("README.md"), "seed\n")?;
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);

        let workspace = root.join("ws");
        std::fs::create_dir_all(&workspace)?;
        let origin_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let project_id = Uuid::new_v4();
        let controller_address = spawn_controller_for_real_origin(
            project_id,
            origin_id,
            format!("http://127.0.0.1:{origin_port}"),
            || {},
        )
        .await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let mut checkpoint = lane_checkpoint(&controller, Some("workspace-token"), &workspace);
        checkpoint.project_id = project_id;
        checkpoint.title = "Add a one-line tip about the best time to visit.".to_string();
        let mut server = origin_http_server::server::OriginHttpServer::new(
            origin_http_server::config::ServerConfig {
                project_id: checkpoint.project_id,
                origin_id,
                workspace_root: workspace.clone(),
                git_remote_url: Some(format!("file://{}", remote.display())),
                git_remote_base_url: None,
                git_branch: "main".to_string(),
                git_remote_name: "origin".to_string(),
                git_author_name: "Instafy Origin".to_string(),
                git_author_email: "origin@instafy.dev".to_string(),
                bind_host: "127.0.0.1".to_string(),
                bind_port: origin_port,
                controller_base_url: controller.clone(),
                controller_internal_token: None,
                controller_token_source: None,
                jwks_url: controller.join("/.well-known/jwks.json")?,
                skip_auth: false,
                enable_presence_heartbeat: false,
                presence_interval: Duration::from_secs(60),
                max_archive_bytes: 1024 * 1024,
                staging_base: None,
                multi_tenant: false,
                hosted_checkout: true,
            },
        )?;
        server.start().await?;

        std::fs::create_dir_all(workspace.join("src"))?;
        std::fs::write(workspace.join("src/a.rs"), "fn a() {}\n")?;
        std::fs::write(workspace.join(".env"), "TOKEN=secret\n")?;
        let (artifacts, not_saved) = checkpoint_lane_files_with_report(
            checkpoint,
            &[
                changed_file_descriptor("src/a.rs"),
                changed_file_descriptor(".env"),
            ],
        )
        .await;
        server.stop().await?;

        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "partial", "{metadata}");
        ensure!(
            metadata["rejectedPaths"][0]["path"] == ".env"
                && metadata["rejectedPaths"][0]["reason"] == "ignored",
            "{metadata}"
        );
        ensure!(
            not_saved == vec!["Not saved: .env (ignored by .gitignore)"],
            "{not_saved:?}"
        );
        ensure!(git(&remote, &["show", "main:src/a.rs"]) == "fn a() {}");
        let tree = git(&remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(!tree.lines().any(|path| path == ".env"), "{tree}");
        ensure!(metadata["gitRev"] == git(&remote, &["rev-parse", "main"]));
        // History lists the version by the request, saved by the origin.
        let version = git(&remote, &["log", "-1", "--format=%B%n%an <%ae>", "main"]);
        ensure!(
            version
                == "Add a one-line tip about the best time to visit.\n\nInstafy Origin <origin@instafy.dev>",
            "{version}"
        );
        Ok(())
    }

    /// How long canonical takes over a push to `main` in the tests below:
    /// longer than a test's [`super::GIT_SYNC_TIMEOUT`].
    const SLOW_MAIN: Duration = Duration::from_secs(4);
    /// A `pre-receive` hook that takes [`SLOW_MAIN`] over `main`, then takes it.
    #[cfg(unix)]
    const SLOW_MAIN_TAKEN: &str = "#!/bin/sh\nwhile read -r old new ref; do\n  if [ \"$ref\" = refs/heads/main ]; then sleep 4; fi\ndone\nexit 0\n";
    /// A `pre-receive` hook that takes [`SLOW_MAIN`] over `main`, then refuses it.
    #[cfg(unix)]
    const SLOW_MAIN_REFUSED: &str = "#!/bin/sh\nstatus=0\nwhile read -r old new ref; do\n  if [ \"$ref\" = refs/heads/main ]; then sleep 4; echo closed >&2; status=1; fi\ndone\nexit $status\n";

    /// A real single-tenant origin over a canonical remote whose `pre-receive`
    /// hook is `hook`, set up as in
    /// [`an_ignored_path_in_a_checkpoint_is_reported_by_a_real_origin`].
    #[cfg(unix)]
    struct RealOrigin {
        _temp: tempfile::TempDir,
        remote: std::path::PathBuf,
        workspace: std::path::PathBuf,
        controller: reqwest::Url,
        project_id: Uuid,
        server: origin_http_server::server::OriginHttpServer,
    }

    #[cfg(unix)]
    async fn real_origin_with_hook(hook: &str) -> Result<RealOrigin> {
        use std::os::unix::fs::PermissionsExt as _;

        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed)?;
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("README.md"), "seed\n")?;
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);
        let hook_path = remote.join("hooks").join("pre-receive");
        std::fs::create_dir_all(remote.join("hooks"))?;
        std::fs::write(&hook_path, hook)?;
        std::fs::set_permissions(&hook_path, std::fs::Permissions::from_mode(0o755))?;

        let workspace = root.join("ws");
        std::fs::create_dir_all(&workspace)?;
        let origin_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let project_id = Uuid::new_v4();
        let controller_address = spawn_controller_for_real_origin(
            project_id,
            origin_id,
            format!("http://127.0.0.1:{origin_port}"),
            || {},
        )
        .await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let mut server = origin_http_server::server::OriginHttpServer::new(
            origin_http_server::config::ServerConfig {
                project_id,
                origin_id,
                workspace_root: workspace.clone(),
                git_remote_url: Some(format!("file://{}", remote.display())),
                git_remote_base_url: None,
                git_branch: "main".to_string(),
                git_remote_name: "origin".to_string(),
                git_author_name: "Instafy Origin".to_string(),
                git_author_email: "origin@instafy.dev".to_string(),
                bind_host: "127.0.0.1".to_string(),
                bind_port: origin_port,
                controller_base_url: controller.clone(),
                controller_internal_token: None,
                controller_token_source: None,
                jwks_url: controller.join("/.well-known/jwks.json")?,
                skip_auth: false,
                enable_presence_heartbeat: false,
                presence_interval: Duration::from_secs(60),
                max_archive_bytes: 1024 * 1024,
                staging_base: None,
                multi_tenant: false,
                hosted_checkout: true,
            },
        )?;
        server.start().await?;
        Ok(RealOrigin {
            _temp: temp,
            remote,
            workspace,
            controller,
            project_id,
            server,
        })
    }

    /// A page's save through `origin`, as a lane's checkpoint: how long it
    /// took, its artifacts, the lines under its reply and its status lines.
    #[cfg(unix)]
    async fn save_a_page(
        origin: &RealOrigin,
    ) -> Result<(Duration, Vec<serde_json::Value>, Vec<String>, Vec<String>)> {
        let mut checkpoint = lane_checkpoint(
            &origin.controller,
            Some("workspace-token"),
            &origin.workspace,
        );
        checkpoint.project_id = origin.project_id;
        let (sender, mut progress) = tokio::sync::mpsc::unbounded_channel();
        checkpoint.progress_sender = Some(sender);
        std::fs::create_dir_all(origin.workspace.join("sites/tip"))?;
        std::fs::write(
            origin.workspace.join("sites/tip/index.html"),
            "<p>Go early.</p>\n",
        )?;
        let started = std::time::Instant::now();
        let (artifacts, not_saved) = checkpoint_lane_files_with_report(
            checkpoint,
            &[changed_file_descriptor("sites/tip/index.html")],
        )
        .await;
        let took = started.elapsed();
        let mut statuses = Vec::new();
        while let Ok(message) = progress.try_recv() {
            statuses.push(message.content);
        }
        Ok((took, artifacts, not_saved, statuses))
    }

    /// Under load a turn's save went on and reached canonical `main` after the
    /// runtime stopped waiting for its `/git/sync` (a map History held all of,
    /// while the reply ended "Not saved: … send /sync to try again"). Here
    /// canonical takes longer over `main` than the runtime waits: the runtime
    /// asks the origin for the save's answer before it says anything, and the
    /// save reads as saved, with nothing under the reply.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_save_that_landed_after_its_sync_gave_up_adds_nothing() -> Result<()> {
        let mut origin = real_origin_with_hook(SLOW_MAIN_TAKEN).await?;
        let (took, artifacts, not_saved, statuses) = save_a_page(&origin).await?;
        origin.server.stop().await?;

        ensure!(not_saved.is_empty(), "{not_saved:?}");
        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "synced", "{metadata}");
        ensure!(metadata["gitSyncError"].is_null(), "{metadata}");
        ensure!(
            metadata["gitRev"] == git(&origin.remote, &["rev-parse", "main"]),
            "{metadata}"
        );
        ensure!(git(&origin.remote, &["show", "main:sites/tip/index.html"]) == "<p>Go early.</p>");
        ensure!(
            statuses.last().map(String::as_str) == Some("Workspace sync complete."),
            "{statuses:?}"
        );
        // The sync could not have answered in time.
        ensure!(took >= SLOW_MAIN, "{took:?}");
        Ok(())
    }

    /// A save whose sync gave no answer in time and that the saved history
    /// refused for good (canonical refused `main` after its wait) reads as it
    /// would have in time: the next change would be refused the same way, so
    /// the line that promises it a save is not given. Studio's note for a save
    /// that failed still has the artifact it reads.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_save_refused_for_good_after_its_sync_gave_up_reads_as_in_time() -> Result<()> {
        let mut origin = real_origin_with_hook(SLOW_MAIN_REFUSED).await?;
        let (took, artifacts, not_saved, _) = save_a_page(&origin).await?;
        origin.server.stop().await?;

        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "failed", "{metadata}");
        let reference = metadata["recoveryRef"].as_str().unwrap_or_default();
        ensure!(reference.contains("-unpublished-"), "{metadata}");
        ensure!(
            not_saved
                == vec![format!(
                    "Not saved: sites/tip/index.html (kept at {reference})"
                )],
            "{not_saved:?}"
        );
        let tree = git(&origin.remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(!tree.contains("sites/tip"), "{tree}");
        ensure!(took >= SLOW_MAIN, "{took:?}");
        Ok(())
    }

    /// A save through an origin whose `/git/sync` gives no answer in time and
    /// whose `/git/sync/status` gives `answer` for the id that sync named, and
    /// 404 for any other: the save's artifacts and the lines under its reply.
    async fn save_through_a_slow_origin(
        answer: (AxumStatusCode, &'static str),
    ) -> Result<(Vec<serde_json::Value>, Vec<String>)> {
        use axum::Json;

        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("notes.md"), "hello\n")?;
        let named = Arc::new(std::sync::Mutex::new(None::<String>));
        let named_by_sync = named.clone();
        let app = Router::new()
            .route(
                "/apply",
                post(|| async { (AxumStatusCode::OK, r#"{"rev":"applyrev"}"#) }),
            )
            .route(
                "/git/sync",
                post(move |Json(body): Json<serde_json::Value>| {
                    let named = named_by_sync.clone();
                    async move {
                        *named.lock().unwrap() = body["saveId"].as_str().map(str::to_string);
                        tokio::time::sleep(SLOW_MAIN).await;
                        (
                            AxumStatusCode::OK,
                            r#"{"rev":"late","gitSyncStatus":"published"}"#,
                        )
                    }
                }),
            )
            .route(
                "/git/sync/status",
                post(move |Json(body): Json<serde_json::Value>| {
                    let named = named.clone();
                    async move {
                        let asked = body["saveId"].as_str().map(str::to_string);
                        let known = named.lock().unwrap().clone();
                        if asked.is_some() && asked == known {
                            answer
                        } else {
                            (AxumStatusCode::NOT_FOUND, r#"{"code":"no_answer"}"#)
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin_address = listener.local_addr()?;
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        Ok(checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[changed_file_descriptor("notes.md")],
        )
        .await)
    }

    /// The runtime asks for the answer of the save it sent, by that save's own
    /// id: never another save's under the same lease.
    #[tokio::test]
    async fn a_save_asks_for_its_own_answer_by_its_own_id() -> Result<()> {
        let (artifacts, not_saved) = save_through_a_slow_origin((
            AxumStatusCode::OK,
            r#"{"rev":"gitrev","baseRev":"baserev","gitSyncStatus":"published"}"#,
        ))
        .await?;
        ensure!(not_saved.is_empty(), "{not_saved:?}");
        let metadata = &artifacts[0]["metadata"];
        ensure!(metadata["gitSyncStatus"] == "synced", "{metadata}");
        ensure!(metadata["gitRev"] == "gitrev", "{metadata}");
        Ok(())
    }

    /// A save the origin could not finish yet (a refusal a later try may get
    /// past: the saved history could not be reached) is told in the one plain
    /// line, with no paths, references or commands.
    #[tokio::test]
    async fn a_save_that_may_still_go_through_is_told_in_one_plain_line() -> Result<()> {
        let (artifacts, not_saved) = save_through_a_slow_origin((
            AxumStatusCode::SERVICE_UNAVAILABLE,
            r#"{"gitSyncStatus":"unpublished","code":"not_saved","retryable":true,"recoveryRef":"refs/instafy/recovery/x-unpublished-1","error":"Not saved: could not reach the saved history (kept at refs/instafy/recovery/x-unpublished-1)"}"#,
        ))
        .await?;
        ensure!(
            not_saved
                == vec![
                    "Your changes are ready; saving them to History didn't finish, and they will be saved with your next change."
                ],
            "{not_saved:?}"
        );
        ensure!(
            artifacts[0]["metadata"]["gitSyncStatus"] == "failed",
            "{artifacts:?}"
        );
        Ok(())
    }

    /// An origin with no answer to give (one from before it kept them, or
    /// whose save never ran to its report) leaves the save unconfirmed: the
    /// same plain line, never "saved".
    #[tokio::test]
    async fn a_save_its_origin_has_no_answer_for_is_told_in_one_plain_line() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("notes.md"), "hello\n")?;
        let app = Router::new()
            .route(
                "/apply",
                post(|| async { (AxumStatusCode::OK, r#"{"rev":"applyrev"}"#) }),
            )
            .route(
                "/git/sync",
                post(|| async {
                    tokio::time::sleep(SLOW_MAIN).await;
                    (
                        AxumStatusCode::OK,
                        r#"{"rev":"gitrev","gitSyncStatus":"published"}"#,
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin_address = listener.local_addr()?;
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;

        let (artifacts, not_saved) = checkpoint_lane_files_with_report(
            lane_checkpoint(&controller, Some("workspace-token"), temp.path()),
            &[changed_file_descriptor("notes.md")],
        )
        .await;
        ensure!(
            not_saved
                == vec![
                    "Your changes are ready; saving them to History didn't finish, and they will be saved with your next change."
                ],
            "{not_saved:?}"
        );
        ensure!(
            artifacts[0]["metadata"]["gitSyncStatus"] == "failed",
            "{artifacts:?}"
        );
        Ok(())
    }

    /// Selection (b): a write-scoped worker's files go through the turn
    /// checkpoint, and what did not reach `main` is named in its reply.
    #[tokio::test]
    async fn a_write_scoped_workers_files_go_through_the_checkpoint() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::create_dir_all(temp.path().join("web"))?;
        std::fs::write(temp.path().join("web/page.html"), "<p>hi</p>\n")?;
        let (origin_address, bodies) = spawn_reporting_origin(
            AxumStatusCode::OK,
            r#"{"rev":"p","baseRev":"r","gitSyncStatus":"partial",
                "recoveryRef":"refs/instafy/recovery/o/x-conflict-9",
                "conflictedPaths":["web/page.html"],"rejectedPaths":[]}"#,
        )
        .await;
        let (controller_address, _) =
            spawn_stub_controller(Uuid::new_v4(), format!("http://{origin_address}")).await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let mut checkpoint = lane_checkpoint(&controller, Some("workspace-token"), temp.path());
        checkpoint.lane = super::super::WRITE_SCOPED_WORKER_LANE;
        let execution = super::super::JobExecution {
            summary: "Wrote the page.".to_string(),
            suggested_replies: Vec::new(),
            provider: "openai-proxy-write-scoped-worker".to_string(),
            artifacts: Vec::new(),
            provider_conversation_state: None,
            messages: Vec::new(),
            messages_streamed: false,
            final_messages: Vec::new(),
        };

        let execution = super::super::checkpoint_write_scoped_worker(
            execution,
            checkpoint,
            &[changed_file_descriptor("web/page.html")],
        )
        .await;

        ensure!(bodies.lock().unwrap().len() == 1);
        ensure!(execution.artifacts.len() == 1, "{:?}", execution.artifacts);
        let metadata = &execution.artifacts[0]["metadata"];
        ensure!(
            metadata["lane"] == "multi-agent/write-scoped-worker",
            "{metadata}"
        );
        ensure!(metadata["gitSyncStatus"] == "partial");
        ensure!(
            execution.summary
                == "Wrote the page.\n\nNot saved: web/page.html (kept at refs/instafy/recovery/o/x-conflict-9).",
            "{}",
            execution.summary
        );
        Ok(())
    }

    /// A hosted space as a turn finds it: canonical `main` (a bare repository seeded with
    /// `files`, ignored ones too), the space's folder checked out the way its origin checks it
    /// out (its repository is `.instafy/.git`), and that origin's settings. The origin serves
    /// that same folder, as a hosted runtime's does.
    struct HostedSpace {
        _temp: tempfile::TempDir,
        remote: std::path::PathBuf,
        workspace: std::path::PathBuf,
        controller: reqwest::Url,
        config: origin_http_server::config::ServerConfig,
    }

    async fn hosted_space(files: &[(&str, &str)]) -> Result<HostedSpace> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let remote = root.join("remote.git");
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed)?;
        git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        git(&seed, &["init", "-q", "-b", "main"]);
        for (path, text) in files {
            let file = seed.join(path);
            std::fs::create_dir_all(file.parent().context("seed folder")?)?;
            std::fs::write(&file, text)?;
            git(&seed, &["add", "-f", "--", path]);
        }
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);

        let workspace = root.join("ws");
        std::fs::create_dir_all(&workspace)?;
        let origin_id = Uuid::new_v4();
        let project_id = Uuid::new_v4();
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin_port = listener.local_addr()?.port();
        drop(listener);
        let controller_address = spawn_controller_for_real_origin(
            project_id,
            origin_id,
            format!("http://127.0.0.1:{origin_port}"),
            || {},
        )
        .await;
        let controller = reqwest::Url::parse(&format!("http://{controller_address}/"))?;
        let config = origin_http_server::config::ServerConfig {
            project_id,
            origin_id,
            workspace_root: workspace.clone(),
            git_remote_url: Some(format!("file://{}", remote.display())),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Origin".to_string(),
            git_author_email: "origin@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: origin_port,
            controller_base_url: controller.clone(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: controller.join("/.well-known/jwks.json")?,
            skip_auth: false,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(60),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: true,
        };
        origin_http_server::git::ensure_git_checkout(&config, None)
            .map_err(|error| anyhow::anyhow!("checkout failed: {error:?}"))?;
        Ok(HostedSpace {
            _temp: temp,
            remote,
            workspace,
            controller,
            config,
        })
    }

    /// `git` in a hosted space's folder, as a turn's own commands run it there.
    fn space_git(workspace: &std::path::Path, args: &[&str]) -> String {
        let git_dir = workspace.join(".instafy/.git");
        let mut all = vec![
            "--git-dir",
            git_dir.to_str().unwrap(),
            "--work-tree",
            workspace.to_str().unwrap(),
        ];
        all.extend_from_slice(args);
        git(workspace, &all)
    }

    /// What a plain-text write turn's checkpoint saves: its receipts (its model reported no
    /// files, so they come from the folder's `git status`), plus the rest of its status delta.
    async fn turn_checkpoint_files(
        workspace: &std::path::Path,
        before: &std::collections::HashMap<String, super::super::GitStatusEntry>,
    ) -> Result<Vec<CodexFileDescriptor>> {
        let mut receipts = Vec::new();
        super::super::collect_workspace_change_receipts(
            workspace,
            &mut receipts,
            true,
            Some(before),
            None,
            &super::super::space_pages::HeldPages::default(),
        )
        .await?;
        Ok(
            super::super::checkpoint_files_with_status_delta(workspace, Some(before), &receipts)
                .await,
        )
    }

    /// The turn's checkpoint, through the space's real origin, which this runtime hosts as a
    /// hosted runtime does: it serves the folder the turn ran in.
    async fn save_through_the_origin(
        space: &HostedSpace,
        files: &[CodexFileDescriptor],
    ) -> Result<Option<super::CommitToOriginResult>> {
        let mut server = origin_http_server::server::OriginHttpServer::new(space.config.clone())?;
        server.start().await?;
        let saved = commit_to_hosted_origin(
            &space.controller,
            "workspace-token",
            space.config.project_id,
            Uuid::new_v4(),
            Uuid::new_v4(),
            None,
            &space.workspace,
            files,
            Some(true),
            None,
            Some(LocalOriginSync {
                origin_id: space.config.origin_id,
                endpoint: format!("http://127.0.0.1:{}", space.config.bind_port),
                read_only_refresh: None,
                working_state: None,
            }),
            "The turn's request",
        )
        .await;
        server.stop().await?;
        saved
    }

    #[tokio::test]
    async fn a_plugin_update_saves_only_its_own_removals_through_a_real_origin() -> Result<()> {
        let old = ".agents/skills/room/lib/preview.js";
        let new = ".agents/skills/room/src/preview.js";
        let edited = ".agents/skills/room/lib/edited.js";
        let gone = ".agents/skills/room/gone.js";
        let space = hosted_space(&[
            (".agents/skills/room/SKILL.md", "old guide"),
            (old, "old"),
            (edited, "saved"),
            (gone, "keep"),
            ("other.txt", "keep"),
        ])
        .await?;
        let root = &space.workspace;
        std::fs::write(root.join(edited), "unsaved")?;
        std::fs::remove_file(root.join(gone))?;
        std::fs::remove_file(root.join("other.txt"))?;
        std::fs::write(root.join(".agents/skills/room/new.txt"), "untracked")?;
        std::fs::create_dir_all(root.join("incoming/src"))?;
        std::fs::write(root.join("incoming/SKILL.md"), "# New guide\n")?;
        std::fs::write(root.join("incoming/src/preview.js"), "new")?;
        let request = SkillsRequest::Import(SkillImportRequest {
            source: "incoming".into(),
            skill_name: Some("room".into()),
            overwrite: true,
            start: false,
        });
        let SkillsLaneOutcome::Installed { files, .. } = resolve_skills_lane(request, root).await
        else {
            anyhow::bail!("expected an update");
        };
        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("nothing saved")?;
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        ensure!(
            saved.paths == [".agents/skills/room/SKILL.md", old, new],
            "{:?}",
            saved.paths
        );
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(!tree.lines().any(|path| path == old), "{tree}");
        for (path, expected) in [
            (new, "new"),
            (edited, "saved"),
            (gone, "keep"),
            ("other.txt", "keep"),
        ] {
            ensure!(git(&space.remote, &["show", &format!("main:{path}")]) == expected);
        }
        let kept = root.join(".instafy/replaced-skills/room");
        ensure!(std::fs::read_to_string(kept.join("lib/edited.js"))? == "unsaved");
        ensure!(std::fs::read_to_string(kept.join("new.txt"))? == "untracked");

        // The same descriptors are evidence only for this checkout.
        let (origin, bodies) = spawn_reporting_origin(
            AxumStatusCode::OK,
            r#"{"rev":"abc","gitSyncStatus":"published"}"#,
        )
        .await;
        let (addr, _) = spawn_stub_controller(Uuid::new_v4(), format!("http://{origin}")).await;
        let controller = reqwest::Url::parse(&format!("http://{addr}/"))?;
        checkpoint_lane_files(
            lane_checkpoint(&controller, Some("workspace-token"), root),
            &files,
        )
        .await;
        let sent = bodies.lock().unwrap();
        ensure!(sent.len() == 1);
        ensure!(sent[0]["paths"] == serde_json::json!([".agents/skills/room/SKILL.md", new]));
        Ok(())
    }

    /// A turn swapped a file for a folder (`a` became `a/x`) and a folder for a file (`b/x`
    /// became `b`) on a hosted space, and its model reported no files, so its receipts and its
    /// checkpoint come from the folder's `git status`: ` D a`, `?? a/x`, ` D b/x` and `?? b`.
    /// The receipts deleted the new folder `a/` and failed on `b/x`. The origin refuses a delete
    /// of `a` beside a write of `a/x`, and of `b/x` beside a write of `b` (each pair overlaps),
    /// and its delete of `a` would take the new folder. The folder keeps both now, and the save
    /// records both swaps.
    #[tokio::test]
    async fn a_turns_file_and_folder_swaps_are_saved_through_a_real_origin() -> Result<()> {
        let space = hosted_space(&[
            ("README.md", "seed\n"),
            ("a", "a file\n"),
            ("b/x", "in b\n"),
        ])
        .await?;
        let ws = &space.workspace;
        let before = super::super::collect_git_status_porcelain(ws)
            .await
            .context("status before the turn")?;
        std::fs::remove_file(ws.join("a"))?;
        std::fs::create_dir(ws.join("a"))?;
        std::fs::write(ws.join("a/x"), "new in a\n")?;
        std::fs::remove_dir_all(ws.join("b"))?;
        std::fs::write(ws.join("b"), "b is a file\n")?;

        let files = turn_checkpoint_files(ws, &before).await?;
        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("the checkpoint saved nothing")?;

        ensure!(std::fs::read_to_string(ws.join("a/x"))? == "new in a\n");
        ensure!(std::fs::read_to_string(ws.join("b"))? == "b is a file\n");
        ensure!(saved.paths == ["a", "a/x", "b", "b/x"], "{:?}", saved.paths);
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(
            tree.lines().collect::<Vec<_>>() == ["README.md", "a/x", "b"],
            "{tree}"
        );
        ensure!(git(&space.remote, &["show", "main:a/x"]) == "new in a");
        ensure!(git(&space.remote, &["show", "main:b"]) == "b is a file");
        Ok(())
    }

    /// A turn replaced the folder `drafts/` with a file `drafts` that `.gitignore` leaves out, so
    /// `git status` shows only ` D drafts/x`. The origin will not reach `drafts/x` through the
    /// file, and it has nothing else to write, so the save asks it to apply nothing, and the
    /// git sync records the deletion.
    #[tokio::test]
    async fn a_folder_swapped_for_an_ignored_file_is_saved_through_a_real_origin() -> Result<()> {
        let space = hosted_space(&[
            ("README.md", "seed\n"),
            (".gitignore", "drafts\n"),
            ("drafts/x", "a draft\n"),
        ])
        .await?;
        let ws = &space.workspace;
        let before = super::super::collect_git_status_porcelain(ws)
            .await
            .context("status before the turn")?;
        std::fs::remove_dir_all(ws.join("drafts"))?;
        std::fs::write(ws.join("drafts"), "one file now\n")?;

        let files = turn_checkpoint_files(ws, &before).await?;
        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("the checkpoint saved nothing")?;

        ensure!(std::fs::read_to_string(ws.join("drafts"))? == "one file now\n");
        ensure!(saved.paths == ["drafts/x"], "{:?}", saved.paths);
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(
            tree.lines().collect::<Vec<_>>() == [".gitignore", "README.md"],
            "{tree}"
        );
        Ok(())
    }

    /// A turn replaced the file `scratch` with a folder that `.gitignore` leaves out, so `git
    /// status` shows only ` D scratch`. The origin's delete of `scratch` would take the folder
    /// and all it holds, so the save asks it to apply nothing, and the git sync records the
    /// file's deletion.
    #[tokio::test]
    async fn a_file_swapped_for_an_ignored_folder_is_saved_through_a_real_origin() -> Result<()> {
        let space = hosted_space(&[
            ("README.md", "seed\n"),
            (".gitignore", "scratch/\n"),
            ("scratch", "a file\n"),
        ])
        .await?;
        let ws = &space.workspace;
        let before = super::super::collect_git_status_porcelain(ws)
            .await
            .context("status before the turn")?;
        std::fs::remove_file(ws.join("scratch"))?;
        std::fs::create_dir(ws.join("scratch"))?;
        std::fs::write(ws.join("scratch/y"), "kept\n")?;

        let files = turn_checkpoint_files(ws, &before).await?;
        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("the checkpoint saved nothing")?;

        ensure!(std::fs::read_to_string(ws.join("scratch/y"))? == "kept\n");
        ensure!(saved.paths == ["scratch"], "{:?}", saved.paths);
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        ensure!(
            tree.lines().collect::<Vec<_>>() == [".gitignore", "README.md"],
            "{tree}"
        );
        Ok(())
    }

    /// `git mv Foo.txt foo.txt` and `git rm --cached .env`, with `.env` in `.gitignore`, on a
    /// hosted space. `.env` stays in the folder, and in the saved version, which a save never
    /// changes for it. On a disk that ignores case, the receipts deleted the renamed file; it
    /// stays now, and the save keeps the saved name, which that disk takes for it. On a disk
    /// that tells case apart, nothing holds `Foo.txt`, and the origin refused its delete beside
    /// the write of `foo.txt` (the two collide); the save records the rename now.
    #[tokio::test]
    async fn a_case_only_rename_and_an_untracked_env_keep_their_files_through_a_real_origin()
    -> Result<()> {
        let space = hosted_space(&[
            ("README.md", "seed\n"),
            (".gitignore", ".env\n"),
            (".env", "TOKEN=kept\n"),
            ("Foo.txt", "renamed\n"),
        ])
        .await?;
        let ws = &space.workspace;
        let ignores_case = ws.join("FOO.TXT").exists();
        let before = super::super::collect_git_status_porcelain(ws)
            .await
            .context("status before the turn")?;
        space_git(ws, &["mv", "Foo.txt", "foo.txt"]);
        space_git(ws, &["rm", "-q", "--cached", ".env"]);

        let files = turn_checkpoint_files(ws, &before).await?;
        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("the checkpoint saved nothing")?;

        ensure!(std::fs::read_to_string(ws.join(".env"))? == "TOKEN=kept\n");
        ensure!(std::fs::read_to_string(ws.join("foo.txt"))? == "renamed\n");
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        let saved_name = if ignores_case { "Foo.txt" } else { "foo.txt" };
        let mut expected = vec![".env", ".gitignore", "README.md", saved_name];
        expected.sort();
        ensure!(tree.lines().collect::<Vec<_>>() == expected, "{tree}");
        ensure!(git(&space.remote, &["show", &format!("main:{saved_name}")]) == "renamed");
        Ok(())
    }

    /// A reply that renames `Foo.txt` to `foo.txt` with new text, reported as the one created and
    /// the other deleted, on a hosted space. On a disk that ignores case the deletion took the new
    /// text, and the save deleted the file from `main`. The folder keeps it by its new name, and
    /// `main` holds the new text: by the saved name there, as that disk takes it for the new one,
    /// and by the new name on a disk that tells case apart.
    #[tokio::test]
    async fn a_reported_case_only_rename_is_saved_through_a_real_origin() -> Result<()> {
        let space = hosted_space(&[("README.md", "seed\n"), ("Foo.txt", "old\n")]).await?;
        let ws = &space.workspace;
        let ignores_case = ws.join("FOO.TXT").exists();
        let mut created = changed_file_descriptor("foo.txt");
        created.content = Some("new\n".to_string());
        let reported = vec![created, removed_file_descriptor("Foo.txt")];
        let files = super::super::normalize_codex_files(ws, reported)?;

        let saved = save_through_the_origin(&space, &files)
            .await?
            .context("the checkpoint saved nothing")?;

        ensure!(std::fs::read_to_string(ws.join("foo.txt"))? == "new\n");
        ensure!(saved.git_sync_error.is_none(), "{:?}", saved.git_sync_error);
        let saved_name = if ignores_case { "Foo.txt" } else { "foo.txt" };
        let tree = git(&space.remote, &["ls-tree", "-r", "--name-only", "main"]);
        let mut expected = vec!["README.md", saved_name];
        expected.sort();
        ensure!(tree.lines().collect::<Vec<_>>() == expected, "{tree}");
        ensure!(git(&space.remote, &["show", &format!("main:{saved_name}")]) == "new");
        Ok(())
    }
}
