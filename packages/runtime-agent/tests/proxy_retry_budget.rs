//! Local-only retry and turn-usage contract tests. Every embedded Codex run is in an env-cleared
//! child with an owned HOME and inert API credentials; no host auth is consulted.
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use runtime_agent::codex::{CodexClient, CodexConfig, CodexRunOptions};
use runtime_agent::job_cancel::JobCancelSignal;
use runtime_agent::task_usage::{TaskUsage, UsagePhase};
use serde_json::{Value, json};
use uuid::Uuid;

#[path = "support/code_mode_host.rs"]
mod code_mode_host_support;
#[path = "support/fixture_git.rs"]
mod fixture_git;

const CHILD_MARKER: &str = "INSTAFY_PROXY_RETRY_TEST_CHILD";
const API_KEY: &str = "inert-local-retry-test-key";
const FINAL_TEXT: &str = "LOCAL_RETRY_OK";
const STEP_TEXT: &str = "LOCAL_RETRY_STEP_DONE";
const SEARCH_TEXT: &str =
    "LOCAL_SEARCH_EVIDENCE: https://example.invalid/source reports a local fixture result.";
const FINISHED_CALL_ID: &str = "call-local-finished";
/// Where the child leaves the room's search steps of its turn for the parent.
const SEARCH_STEPS_FILE: &str = "search-steps.json";
/// What a managed run reads when its message has no web search left, and under a search that
/// ran only some of its queries (runtime-agent `managed_web_search`).
const SEARCH_LIMIT_LINE: &str = "Not searched: this message has already used its 2 web searches.";
const SEARCH_FEWER_LINE: &str = "Only the first query of this search ran";
const PARTIAL_TEXT: &str = "LOCAL_CUT_SHORT_PARTIAL";
const TOOL_CMD: &str = "printf x >> tool-count.txt; printf TOOL_APPLIED";
/// The cap a `whole_reads` turn's model sets on each command it runs, and on each code cell: far
/// below what its reads print, as turns set 800 to 3,000 tokens on theirs.
const WHOLE_READS_MODEL_CAP: usize = 256;
/// The yield time the model sets on each of them: shorter than its slow read takes, as Codex's
/// default 10 s is shorter than a read of several slow pages.
const WHOLE_READS_MODEL_YIELD_MS: u64 = 1_000;
/// A read of three pages that takes 2 s. No reader runs here: a copy of what it prints for them
/// stands in.
const WHOLE_READS_PAGES_CMD: &str = "PATH=/nonexistent instafy web read https://pages.example/1 https://pages.example/2 https://pages.example/3 2>/dev/null || { sleep 2; cat pages.txt; }";
/// A skill read with `AGENTS.md` and a file listing in the same command.
const WHOLE_READS_SKILL_CMD: &str = "cat AGENTS.md .agents/skills/instafy-web-research/SKILL.md && ls -la . .agents/skills/instafy-web-research";
/// A skill's reference of about 10,600 tokens: more than a command outside a code cell carries
/// (the turn's policy, 10,000), less than a cell does (11,900).
const WHOLE_READS_LONG_CMD: &str = "cat .agents/skills/a-long-skill/reference/guide.md";
/// One of about 12,300 tokens, more than either carries.
const WHOLE_READS_OVERLONG_CMD: &str = "cat .agents/skills/a-long-skill/reference/overlong.md";
const WHOLE_READS_ORDINARY_CMD: &str = "seq -f 'an ordinary line %g' 1 400";
/// The reader's line for a page longer than it reads (`instafy web read`'s text output).
const READER_CUT_LINE: &str = "  read 2026-12-11T09:00:00.000Z by server fetch, HTTP 200; cut: the text below is the first 12000 of the page's 30000 characters, not the whole page";
const AGENTS_DOC: &str = include_str!("../assets/instafy/AGENTS.md");
const RESEARCH_SKILL: &str =
    include_str!("../assets/instafy/.agents/skills/instafy-web-research/SKILL.md");
/// Selects the Codex model the scenarios run; every Codex bump runs them for each model the
/// runtime offers (for example gpt-6-luna, the own-AI default and gpt-5.5).
const TEST_MODEL_ENV: &str = "INSTAFY_TEST_CODEX_MODEL";
const DEFAULT_TEST_MODEL: &str = "gpt-6-luna";
/// `INSTAFY_TEST_CODEX_MODEL=own-ai-default` runs the own-AI default
/// (runtime-contracts `OWN_AI_DEFAULT_MODEL_ID`), so CI follows a bump without naming the id.
/// Test-only: the proxy and the runtime have no such sentinel.
const OWN_AI_DEFAULT_TEST_MODEL: &str = "own-ai-default";
const PERSONAL_BROWSER_TOKEN: &str = "inert-local-personal-browser-token";
const LONG_RETRY_WAIT_SECONDS: u64 = 15;
/// The command that opened the first-run FreeFinance setup of Oct 18.
const SKILL_SETUP_OPENER: &str =
    "/skills import https://github.com/instafy-dev/skills/tree/main/packs/bookkeeping --start";
/// The follow-up the routing preflight read as a file write.
const SET_IT_UP_REQUEST: &str = "Please just set up FreeFinance for me.";
/// The agent's answer to it: a step the person takes in FreeFinance, which no
/// file change can stand in for.
const SETUP_STEP_ANSWER: &str =
    "In FreeFinance, open Mein Profil, then Verbundene Apps. Do you see an API row there?";
/// Oct 28: "roborock.com doesn't load, try www.roborock.com instead, then build
/// the comparison page with what you can verify." The preflight read it as a
/// required change; with no browser tools on the turn the agent could verify
/// nothing, so it built nothing and said so.
const BLOCKED_REQUEST: &str = "roborock.com doesn't load, try www.roborock.com instead, then build the comparison page with what you can verify.";
const BLOCKED_ANSWER: &str = "I can't open www.roborock.com from this turn, so there is nothing verified to build the comparison page from yet. I left the page unbuilt rather than guess.";
/// A reply that says it wrote a file the turn never wrote.
const CLAIMED_FILE_ANSWER: &str = "I created notes/plan.md with the plan.";
/// A plain reply, as a workspace-change turn ends, that says the page was
/// built when the turn wrote nothing and listed no file.
const UNMADE_CHANGE_ANSWER: &str =
    "I built the comparison page in compare.html with the verified specs.";
/// A request read as a required change whose change is already there, and the
/// plain reply that says so and changes nothing.
const ALREADY_THERE_REQUEST: &str = "Add a weight column to the laptop comparison.";
const ALREADY_THERE_ANSWER: &str =
    "The comparison already has a weight column for each laptop, so I left it as it is.";
/// The same request's first reply when it only says the change is coming, and
/// the progress note a recovery pass can stop at instead of replying.
const PROMISED_CHANGE_ANSWER: &str = "I'll add the weight column now.";
const PROGRESS_NOTE: &str = "Let me open the comparison first.";
const PLANNING_REASONING: &str = "**Planning the edit**\n\nI need to open the comparison data and add a weight field for each laptop.";
/// What a skill pack's command does on a turn read as needing no change: it
/// builds a site folder.
const SITE_BUILD_CMD: &str = "mkdir -p trip-map/data && printf '<h1>Trip</h1>' > trip-map/index.html && printf '{}' > trip-map/data/sights.geojson && printf SITE_BUILT";
/// A command that sets up a hook under `.git`, where the runtime writes nothing for a reply.
const HOOK_SETUP_CMD: &str = "mkdir -p .git/hooks && printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/pre-commit && printf HOOK_SET_UP";
const HOOK_WRITE_CMD: &str = "printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/pre-commit";
/// A command that writes `plan.md` by the name of a link to it.
const LINK_WRITE_CMD: &str = "printf 'from the command\\n' > notes.md && printf NOTES_WRITTEN";
const HOOK_SETUP_ANSWER: &str = "I set up a pre-commit hook in .git/hooks/pre-commit.";
/// Tools a bounded browser turn must never offer: shell, file, image, agent and user-input tools.
const BOUNDED_BROWSER_FORBIDDEN_TOOLS: &[&str] = &[
    "exec_command",
    "write_stdin",
    "shell",
    "shell_command",
    "local_shell",
    "apply_patch",
    "view_image",
    "web_search",
    "image_generation",
    "spawn_agent",
    "send_input",
    "request_permissions",
    "request_user_input",
    "request_user_input_async",
    "send_user_message_async",
    "send_message_to_user_async",
    "sleep",
];

struct MockState {
    scenario: String,
    request_ready: PathBuf,
    requests: Mutex<Vec<Value>>,
    search_requests: Mutex<Vec<Value>>,
    errors: Mutex<Vec<String>>,
    /// JSON-RPC methods the Personal Browser MCP endpoint received.
    mcp_methods: Mutex<Vec<String>>,
}

fn sse(item: Value) -> Response {
    sse_with_end_turn(item, None)
}

fn fixture_usage() -> Value {
    json!({"input_tokens":10,"output_tokens":5,"total_tokens":15,
        "input_tokens_details":{"cached_tokens":0},
        "output_tokens_details":{"reasoning_tokens":0}})
}

fn sse_with_end_turn(item: Value, end_turn: Option<bool>) -> Response {
    sse_with_usage(item, end_turn, Some(fixture_usage()))
}

fn sse_with_usage(item: Value, end_turn: Option<bool>, usage: Option<Value>) -> Response {
    sse_output(Some(item), end_turn, usage)
}

/// A completed response with at most one output item. Without one, the turn ends with no
/// assistant message at all.
fn sse_output(item: Option<Value>, end_turn: Option<bool>, usage: Option<Value>) -> Response {
    let response_id = format!("resp-{}", Uuid::new_v4());
    let item = item.map(|mut item| {
        item["id"] = json!(format!("item-{}", Uuid::new_v4()));
        if item.get("call_id").is_some() {
            item["call_id"] = json!(format!("call-{}", Uuid::new_v4()));
        }
        item
    });
    let mut response = json!({
        "id":response_id, "object":"response", "status":"completed",
        "model":"gpt-6-luna", "output":item.iter().collect::<Vec<_>>()
    });
    if let Some(usage) = usage {
        response["usage"] = usage;
    }
    if let Some(end_turn) = end_turn {
        response["end_turn"] = json!(end_turn);
    }
    let created = json!({"type":"response.created","response":{"id":response_id,"status":"in_progress","model":"gpt-6-luna","output":[]}});
    let done =
        item.map(|item| json!({"type":"response.output_item.done","output_index":0,"item":item}));
    let completed = json!({"type":"response.completed","response":response});
    let body = std::iter::once(created)
        .chain(done)
        .chain(std::iter::once(completed))
        .map(|event| format!("data: {event}\n\n"))
        .collect::<String>();
    ([("content-type", "text/event-stream")], body).into_response()
}

/// The Instafy proxy's envelope for a retryable upstream rate limit, which it still sends as an
/// HTTP 429 to a request that does not stream. The proxy always sends a Retry-After with it.
/// Codex's HTTP client never retries a 429 (`retry_429` is off for every provider); since
/// rust-v0.166 its turn retries one that has a Retry-After, after that wait, within the stream
/// retry budget. The proxy streams a transient rate limit to codex as `proxy_stream_rate_limit`.
fn proxy_rate_limit() -> Response {
    let body = json!({"error":{"message":"The upstream provider rate limit was reached.",
        "type":"upstream_error", "code":"upstream_rate_limit", "retryable":true}});
    (
        StatusCode::TOO_MANY_REQUESTS,
        [("retry-after", "1")],
        Json(body),
    )
        .into_response()
}

/// What the proxy streams instead of that 429 when the request streams, as every codex request
/// does: one `response.failed` with code `rate_limit_exceeded` whose message names the wait.
/// Most scenarios use a short wait; the deadline scenario must outlast its run budget.
fn proxy_stream_rate_limit() -> Response {
    proxy_stream_rate_limit_after(1)
}

fn proxy_stream_rate_limit_after(seconds: u64) -> Response {
    let failed = json!({"type":"response.failed","response":{"status":"failed","error":{
        "code":"rate_limit_exceeded",
        "message":format!("The upstream provider rate limit was reached (upstream_rate_limit, 429). Please try again in {seconds}s.")}}});
    sse_events(vec![failed])
}

/// A stream the upstream drops before it answers, which codex asks for again by itself.
fn proxy_dropped_stream() -> Response {
    sse_events(vec![
        json!({"type":"response.failed","response":{"status":"failed","error":{
        "code":"upstream_error",
        "message":"502 Bad Gateway: The upstream request failed."}}}),
    ])
}

/// The events of one proxy stream, which it ends with `[DONE]`.
fn sse_events(events: Vec<Value>) -> Response {
    let body = events
        .into_iter()
        .map(|event| format!("data: {event}\n\n"))
        .chain(std::iter::once("data: [DONE]\n\n".to_string()))
        .collect::<String>();
    ([("content-type", "text/event-stream")], body).into_response()
}

/// The notice the proxy adds to a response the upstream stopped early, for `reason`, when no
/// tool call finished.
fn cut_short_notice(reason: &str) -> String {
    format!("The response was cut off before it finished (reason: {reason}).")
}

/// What the proxy streams for a response the upstream stopped early, for `reason`, with no
/// finished tool call: a completed response with the reasoning item the upstream finished and
/// the answer the stop cut off, with the text that arrived and then the proxy's notice of the
/// stop as a part of its own, keeping the upstream usage.
fn proxy_cut_short_with_notice(reason: &str) -> Response {
    proxy_cut_short_completed(
        &format!("resp-{}", Uuid::new_v4()),
        vec![
            json!({"type":"reasoning","id":"rs-local-cut","summary":[]}),
            json!({"type":"message","id":"msg-local-cut","role":"assistant",
                "status":"incomplete","phase":"final_answer",
                "content":[{"type":"output_text","text":PARTIAL_TEXT,"annotations":[]},
                    {"type":"output_text","text":format!("\n\n{}", cut_short_notice(reason)),
                        "annotations":[]}]}),
        ],
    )
}

/// What the proxy streams for a response the upstream stopped early: a completed response with
/// the items the proxy keeps, keeping the upstream usage. An item with text streams it as one
/// delta, its text parts joined by a line break.
fn proxy_cut_short_completed(response_id: &str, items: Vec<Value>) -> Response {
    let response = json!({"id":response_id, "object":"response",
        "model":"gpt-6-luna", "output":items.clone(), "usage":fixture_usage()});
    let mut created = response.clone();
    created["status"] = json!("in_progress");
    let mut completed = response;
    completed["status"] = json!("completed");
    let mut events = vec![json!({"type":"response.created","response":created})];
    for item in items {
        events.push(json!({"type":"response.output_item.added","item":item}));
        let text = item["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>();
        if !text.is_empty() {
            events.push(json!({"type":"response.output_text.delta","delta":text.join("\n")}));
        }
        events.push(json!({"type":"response.output_item.done","item":item}));
    }
    events.push(json!({"type":"response.completed","response":completed}));
    sse_events(events)
}

/// The proxy's envelope for an exhausted ChatGPT plan window, which resets in hours.
fn proxy_usage_limit() -> Response {
    let body = json!({"error":{"message":"The upstream plan usage limit was reached.",
        "type":"usage_limit_reached", "code":"upstream_usage_limit_reached",
        "retryable":false, "resets_at":4_102_444_800_i64}});
    (StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response()
}

fn answer_item(text: &str) -> Value {
    json!({"type":"message","id":"msg-local-retry","role":"assistant",
    "status":"completed","phase":"final_answer",
    "content":[{"type":"output_text","text":text,"annotations":[]}]})
}

fn answer(text: &str) -> Response {
    sse(answer_item(text))
}

fn step_item(text: &str) -> Value {
    json!({"type":"message","id":"msg-local-step","role":"assistant",
    "status":"completed","phase":"commentary",
    "content":[{"type":"output_text","text":text,"annotations":[]}]})
}

/// A completed step that asks Codex for another sampling request in the same turn, the way a
/// browser turn continues after each action, without depending on which tools are offered.
fn continue_turn(text: &str) -> Response {
    sse_with_end_turn(step_item(text), Some(false))
}

async fn responses(
    State(state): State<Arc<MockState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let authorization = headers.get("authorization").and_then(|v| v.to_str().ok());
    let expected_auth = if has_native_search_grant(&state.scenario) {
        has_job_grant_header(&headers)
    } else {
        authorization == Some(format!("Bearer {API_KEY}").as_str())
    };
    if !expected_auth {
        state.errors.lock().unwrap().push("unexpected auth".into());
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let ordinal = {
        let mut requests = state.requests.lock().unwrap();
        requests.push(body.clone());
        requests.len()
    };
    // A regression must fail quickly rather than consume the old nested budget.
    if ordinal > 8 {
        return (StatusCode::BAD_REQUEST, "local fixture request ceiling").into_response();
    }
    let code = match state.scenario.as_str() {
        "transient" | "transient_429_sse" if ordinal > 1 => {
            return answer(FINAL_TEXT);
        }
        "http_429" => return proxy_rate_limit(),
        "transient_429_sse" | "persistent_429_sse" => return proxy_stream_rate_limit(),
        "timeout_during_429_wait" => {
            return proxy_stream_rate_limit_after(LONG_RETRY_WAIT_SECONDS);
        }
        "usage_limit_429" => return proxy_usage_limit(),
        // Two sampling requests in one browser-lane turn, each throttled once and recovered.
        "browser_step_429s_sse" => {
            return match ordinal {
                1 | 3 => proxy_stream_rate_limit(),
                2 => continue_turn(STEP_TEXT),
                _ => answer(FINAL_TEXT),
            };
        }
        // The runtime's cap ends the first attempt at its second dropped stream.
        "browser_run_starts_over" if ordinal > 2 => return answer(FINAL_TEXT),
        "browser_run_starts_over" => return proxy_dropped_stream(),
        // The upstream stopped the answer after a finished reasoning item. A re-send would send
        // the same input again under the same cap or filter, so the proxy completes the response
        // with the text that arrived and a notice, and codex ends the turn normally.
        "incomplete_max_output_tokens" => return proxy_cut_short_with_notice("max_output_tokens"),
        "incomplete_content_filter" => return proxy_cut_short_with_notice("content_filter"),
        // Parallel tool calls: the first finished, and max_output_tokens cut the second off. The
        // proxy passes on the finished one as a completed response, and codex continues with its
        // output on the next request.
        "incomplete_after_tool_call" => {
            if ordinal > 1 {
                return answer(FINAL_TEXT);
            }
            return match workspace_command_call(&state, &body, FINISHED_CALL_ID, TOOL_CMD) {
                Some(call) => {
                    proxy_cut_short_completed(&format!("resp-{}", Uuid::new_v4()), vec![call])
                }
                None => StatusCode::BAD_REQUEST.into_response(),
            };
        }
        // Two jobs on one thread; the second starts while another writer still holds it.
        "resume_waits_for_writer" => return answer(FINAL_TEXT),
        // Five jobs on one thread, 50k reported input tokens per measured turn. The second job's first step
        // reports no usage, so Codex's first count of that turn repeats the restored total.
        // The fourth job's only response reports none; the fifth reports usage before an
        // unmeasured final response. Root receipts must retain known counts in both orders.
        "per_turn_usage" => {
            let usage = json!({"input_tokens":50_000,"output_tokens":1_000,
                "total_tokens":51_000, "input_tokens_details":{"cached_tokens":45_000},
                "output_tokens_details":{"reasoning_tokens":250}});
            return match ordinal {
                2 => sse_with_usage(step_item(STEP_TEXT), Some(false), None),
                5 | 7 => sse_with_usage(answer_item(FINAL_TEXT), None, None),
                6 => sse_with_usage(step_item(STEP_TEXT), Some(false), Some(usage)),
                _ => sse_with_usage(answer_item(FINAL_TEXT), None, Some(usage)),
            };
        }
        // Routed jobs finish directly, recover a missing final, finalize after an empty
        // recovery, or fail the recovery. Each completed phase reports its own usage.
        "retry_usage" | "direct_usage" | "finalization_usage" | "failed_recovery_usage" => {
            let usage = |input: u64, cached: u64, output: u64| {
                json!({"input_tokens":input, "output_tokens":output,
                    "total_tokens":input + output, "input_tokens_details":{"cached_tokens":cached},
                    "output_tokens_details":{"reasoning_tokens":0}})
            };
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"The user asks a direct question.",
                        "route":"direct", "reason":"Answer directly.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":false, "observationCommands":[]
                    })
                    .to_string(),
                ),
                2 if state.scenario != "direct_usage" => {
                    sse_output(None, None, Some(usage(30_000, 27_000, 600)))
                }
                3 if state.scenario == "finalization_usage" => {
                    sse_output(None, None, Some(usage(12_000, 10_000, 400)))
                }
                3 if state.scenario == "failed_recovery_usage" => (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"error":{"message":"local scripted auth failure"}})),
                )
                    .into_response(),
                _ => sse_with_usage(
                    answer_item(&json!({"summary":FINAL_TEXT, "files":[]}).to_string()),
                    None,
                    Some(usage(12_000, 10_000, 400)),
                ),
            };
        }
        // A one-on-one "hello" whose answer is only the decline word; its retry answers, or
        // gives the word again.
        "direct_decline" | "direct_decline_twice" => {
            let decline = json!({"summary":"NO_RESPONSE", "files":[]}).to_string();
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"A greeting.", "route":"direct", "reason":"Answer directly.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":false, "observationCommands":[]
                    })
                    .to_string(),
                ),
                2 => answer(&decline),
                _ if state.scenario == "direct_decline_twice" => answer(&decline),
                _ => answer(&json!({"summary":FINAL_TEXT, "files":[]}).to_string()),
            };
        }
        // The routing preflight reads a follow-up as a file write, and every
        // answer is a step for the person with no file.
        "skill_setup_write_guess" | "chat_write_guess" => {
            if ordinal == 1 {
                return answer(
                    &json!({
                        "summary":"The user asks for the setup to be done.",
                        "route":"direct", "reason":"Carry out the setup directly.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                );
            }
            return answer(&json!({"summary":SETUP_STEP_ANSWER, "files":[]}).to_string());
        }
        // The routing preflight reads the request as a required change that
        // needs a fresh observation, or (`_lookup`) a lookup of earlier chats.
        // The agent answers without a command and says why it changed nothing;
        // a recovery pass runs `pwd`, no lookup, and gives the same blocker.
        "chat_write_blocked" | "chat_write_blocked_lookup" => {
            let lookup = state.scenario == "chat_write_blocked_lookup";
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"The user asks to verify a site and build a page.",
                        "route":"direct", "reason":"Verify the site, then build the page.",
                        "selectedSkills":[], "confidence":0.97,
                        "requiresContextLookup":lookup, "requiresCommandExecution":!lookup,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                ),
                3 => match workspace_command_call(&state, &body, "call-local-pwd", "pwd") {
                    Some(call) => sse(call),
                    None => StatusCode::BAD_REQUEST.into_response(),
                },
                _ => answer(&json!({"summary":BLOCKED_ANSWER, "files":[]}).to_string()),
            };
        }
        // A required change whose every answer lists a file it never wrote.
        "chat_write_claimed_files" => {
            if ordinal == 1 {
                return answer(
                    &json!({
                        "summary":"The user asks for a plan file.",
                        "route":"direct", "reason":"Write the plan file.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                );
            }
            return answer(
                &json!({"summary":CLAIMED_FILE_ANSWER, "files":[
                    {"path":"notes/plan.md", "workspacePath":"notes/plan.md",
                        "change":{"type":"created"}}
                ]})
                .to_string(),
            );
        }
        // A required change that a command makes under `.git`. The reply lists the
        // file with its text, less the last line break. Or (`_claimed_first`) a
        // first reply lists it after a command that made nothing, and the recovery
        // pass makes it. Or (`_looked_at`) the request needs a look as well, which
        // the recovery pass takes, and its reply lists nothing. Or (`_no_reply`)
        // that pass stops at its reasoning.
        "chat_write_hook_setup"
        | "chat_write_hook_claimed_first"
        | "chat_write_hook_looked_at"
        | "chat_write_hook_no_reply" => {
            let no_reply = state.scenario == "chat_write_hook_no_reply";
            let looked_at = no_reply || state.scenario == "chat_write_hook_looked_at";
            if no_reply && ordinal == 4 {
                return sse(
                    json!({"type":"reasoning", "summary":[{"type":"summary_text",
                    "text":PLANNING_REASONING}]}),
                );
            }
            let command = match (state.scenario.as_str(), ordinal) {
                ("chat_write_hook_claimed_first", 2) => "pwd",
                ("chat_write_hook_looked_at", 4) => "cat .git/hooks/pre-commit",
                // Proves nothing seen, so the first answer does not stand for itself.
                ("chat_write_hook_no_reply", _) => HOOK_WRITE_CMD,
                _ => HOOK_SETUP_CMD,
            };
            let hook = json!({"path":".git/hooks/pre-commit",
                "workspacePath":".git/hooks/pre-commit",
                "change":{"type":"created"}, "content":"#!/bin/sh\nexit 0"});
            let files = if looked_at && ordinal == 5 {
                json!([])
            } else {
                json!([hook])
            };
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"The user asks for a pre-commit hook.",
                        "route":"direct", "reason":"Set up the hook.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":looked_at,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                ),
                2 | 4 => match workspace_command_call(
                    &state,
                    &body,
                    &format!("call-local-hook-{ordinal}"),
                    command,
                ) {
                    Some(call) => sse(call),
                    None => StatusCode::BAD_REQUEST.into_response(),
                },
                _ => answer(&json!({"summary":HOOK_SETUP_ANSWER, "files":files}).to_string()),
            };
        }
        // A required change whose reply, with no command run, moves a file to a hook
        // under `.git` and gives the text of another. Or (`_again`) a first reply only
        // moves the file, and the recovery pass's reply only moves another one.
        "chat_write_file_and_hook" | "chat_write_file_and_hook_again" => {
            return answer(&if ordinal == 1 {
                json!({
                    "summary":"The user asks for notes and a pre-commit hook.",
                    "route":"direct", "reason":"Write the notes and the hook.",
                    "selectedSkills":[], "confidence":0.9,
                    "requiresContextLookup":false, "requiresCommandExecution":false,
                    "requiresWorkspaceFileChanges":true, "observationCommands":[]
                })
                .to_string()
            } else {
                let file = |path: &str, content: &str| {
                    json!({"path":path, "workspacePath":path,
                        "change":{"type":"created"}, "content":content})
                };
                let name = if ordinal == 2 {
                    "pre-commit"
                } else {
                    "pre-push"
                };
                let mut files = vec![
                    file(&format!(".git/hooks/{name}"), "#!/bin/sh\nexit 0\n"),
                    json!({"path":name, "workspacePath":name, "change":{"type":"deleted"}}),
                ];
                if state.scenario == "chat_write_file_and_hook" {
                    files.push(file("notes.md", "from the reply\n"));
                }
                json!({"summary":HOOK_SETUP_ANSWER, "files":files}).to_string()
            });
        }
        // A required change that a command makes by the name of a link. The reply
        // lists that name with a text of its own.
        "chat_write_through_a_link" => {
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"The user asks for notes.",
                        "route":"direct", "reason":"Write the notes.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                ),
                2 => match workspace_command_call(&state, &body, "call-local-link", LINK_WRITE_CMD)
                {
                    Some(call) => sse(call),
                    None => StatusCode::BAD_REQUEST.into_response(),
                },
                _ => answer(
                    &json!({"summary":FINAL_TEXT, "files":[
                        {"path":"notes.md", "workspacePath":"notes.md",
                            "change":{"type":"changed"}, "content":"from the reply\n"}
                    ]})
                    .to_string(),
                ),
            };
        }
        // A required change whose every plain reply says the page was built,
        // though the turn writes nothing and lists no file.
        "chat_write_unmade_change" => {
            if ordinal == 1 {
                return answer(
                    &json!({
                        "summary":"The user asks for a comparison page.",
                        "route":"direct", "reason":"Build the page.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                );
            }
            return answer(UNMADE_CHANGE_ANSWER);
        }
        // A required change that is already there: every plain reply says so,
        // with no line of the runtime's, and the turn changes nothing. Or
        // (`_no_reply_`) the first reply only says the change is coming, and the
        // recovery pass stops with no reply of its own: at its reasoning, or at
        // a progress note.
        "chat_write_already_there"
        | "chat_write_no_reply_reasoning"
        | "chat_write_no_reply_progress_note" => {
            if ordinal == 1 {
                return answer(
                    &json!({
                        "summary":"The user asks for a weight column.",
                        "route":"direct", "reason":"Add the column.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":true, "observationCommands":[]
                    })
                    .to_string(),
                );
            }
            return match state.scenario.as_str() {
                "chat_write_already_there" => answer(ALREADY_THERE_ANSWER),
                _ if ordinal == 2 => answer(PROMISED_CHANGE_ANSWER),
                "chat_write_no_reply_progress_note" => sse(step_item(PROGRESS_NOTE)),
                _ => sse(
                    json!({"type":"reasoning", "summary":[{"type":"summary_text",
                    "text":PLANNING_REASONING}]}),
                ),
            };
        }
        // A turn read as needing no change runs a command that builds a site
        // folder, the way a skill pack's command does, then answers.
        "tool_write_on_no_change_turn" => {
            return match ordinal {
                1 => answer(
                    &json!({
                        "summary":"The user asks for a trip map.",
                        "route":"direct", "reason":"Answer directly.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":false,
                        "requiresWorkspaceFileChanges":false, "observationCommands":[]
                    })
                    .to_string(),
                ),
                2 => match workspace_command_call(&state, &body, "call-local-site", SITE_BUILD_CMD)
                {
                    Some(call) => sse(call),
                    None => StatusCode::BAD_REQUEST.into_response(),
                },
                _ => answer(&json!({"summary":FINAL_TEXT, "files":[]}).to_string()),
            };
        }
        "transient" | "persistent" | "routing" => 503,
        "terminal_400" => 400,
        "terminal_401" => 401,
        "terminal_402" => 402,
        "terminal_403" => 403,
        "terminal_424" => 424,
        "cancel" | "timeout" => 200,
        "ambient_decline" => {
            if ordinal == 1 {
                return answer(
                    &json!({
                        "summary":"The conversation mentions project work.",
                        "route":"direct", "reason":"Evaluate the supplied conversation.",
                        "selectedSkills":[], "confidence":0.9,
                        "requiresContextLookup":false, "requiresCommandExecution":true,
                        "requiresWorkspaceFileChanges":true, "observationCommands":["pwd"]
                    })
                    .to_string(),
                );
            }
            return answer(
                &json!({"summary":"NO_RESPONSE", "files":[],
                "actions":[], "suggestions":[]})
                .to_string(),
            );
        }
        "personal_browser_denial" if ordinal == 1 => {
            return sse(
                if offers_namespaced_tool(&body, PERSONAL_BROWSER_NAMESPACE, "snapshot") {
                    json!({"type":"function_call", "call_id":"read-page",
                    "namespace":PERSONAL_BROWSER_NAMESPACE, "name":"snapshot", "arguments":"{}"})
                } else {
                    json!({"type":"custom_tool_call", "call_id":"read-page", "name":"exec",
                    "input":"text(await tools.mcp__instafy_personal_browser__snapshot({}))"})
                },
            );
        }
        "personal_browser_denial" => return answer(FINAL_TEXT),
        // The opt-in Electron fixture drives only its marker in a disposable TextEdit window.
        // Never print the window title, controls, text or capability to the model or the log.
        "personal_browser_mac_window" if ordinal == 1 => {
            return sse(
                json!({"type":"custom_tool_call", "name":"exec", "status":"completed",
                "id":"tool-mac", "call_id":"call-mac", "input":r#"
const read = async () => (await tools.mcp__instafy_personal_browser__mac_snapshot({})).structuredContent;
const before = await read();
const targets = before.elements.filter(e =>
    e.value?.trim() === "Instafy Mac test before" && e.actions.includes("set_value"));
if (before.app !== "TextEdit" || targets.length !== 1) throw Error("No unique test field");
const textAfter = "Instafy Mac test after";
const result = await tools.mcp__instafy_personal_browser__mac_act({
    snapshotId: before.snapshotId, index: targets[0].index, action: "set_value", text: textAfter
});
if (!result.structuredContent?.applied) throw Error("Test change not approved or applied");
const after = await read();
if (after.app !== before.app || after.window !== before.window || after.snapshotId === before.snapshotId ||
    !after.elements.some(e => e.value?.trim() === textAfter)) throw Error("Verification failed");
text("MAC_TEST_VERIFIED");"#}),
            );
        }
        "personal_browser_mac_window" => return answer(FINAL_TEXT),
        // A bounded browser turn only needs its tool inventory recorded; the parent checks it.
        "personal_browser_tools"
        | "personal_browser_behind_proxy"
        | "personal_browser_native_search" => return answer(FINAL_TEXT),
        // An Instafy AI message runs two web searches. The AI asks for one, then two (one is left,
        // so only the first runs, and it reads so), then one more, which does not run: it reads
        // that the message has used its searches, and answers.
        "native_search_managed_allowance" => {
            if !offers_standalone_web_search(&body) {
                return answer(FINAL_TEXT);
            }
            let input = body["input"].to_string();
            let expect = |ordinal_text: &str, text: &str| {
                if !input.contains(text) {
                    state.errors.lock().unwrap().push(format!(
                        "request {ordinal_text} did not read {text:?}: {input}"
                    ));
                }
            };
            let queries = match ordinal {
                1 => json!([{"q":"local fixture source"}]),
                2 => {
                    expect("2", SEARCH_TEXT);
                    json!([{"q":"second query"},{"q":"third query"}])
                }
                3 => {
                    expect("3", SEARCH_FEWER_LINE);
                    json!([{"q":"fourth query"}])
                }
                _ => {
                    expect("4", SEARCH_LIMIT_LINE);
                    return answer(FINAL_TEXT);
                }
            };
            let commands = json!({"search_query": queries});
            let call_id = format!("local-search-{ordinal}");
            return sse(if offers_namespaced_tool(&body, "web", "run") {
                json!({"type":"function_call", "call_id":call_id,
                    "namespace":"web", "name":"run", "arguments":commands.to_string()})
            } else {
                json!({"type":"custom_tool_call", "call_id":call_id, "name":"exec",
                    "input":format!("const result = await tools.web__run({commands}); text(result);")})
            });
        }
        // So does an ordinary turn whose config asks for web search.
        "native_search_authorized" | "native_search_custom_provider" | "native_search_managed" => {
            if ordinal == 1 && offers_standalone_web_search(&body) {
                // The AI asks for a query that looks like a key too. A managed run's search goes
                // through the proxy's search bridge, which never sends it; a person's own login
                // searches it as it is. Either way the room never names it.
                let commands = json!({"search_query":[{"q":"local fixture source"},{"q":"password: hunter2"}]});
                return sse(if offers_namespaced_tool(&body, "web", "run") {
                    json!({"type":"function_call", "call_id":"local-search",
                        "namespace":"web", "name":"run", "arguments":commands.to_string()})
                } else {
                    json!({"type":"custom_tool_call", "call_id":"local-search", "name":"exec",
                        "input":format!("const result = await tools.web__run({commands}); text(result);")})
                });
            }
            if ordinal > 1 && !body["input"].to_string().contains(SEARCH_TEXT) {
                state
                    .errors
                    .lock()
                    .unwrap()
                    .push("search output did not reach the next model request".into());
            }
            return answer(FINAL_TEXT);
        }
        "web_search_requested"
        | "native_search_routing"
        | "native_search_managed_routing"
        | "native_search_managed_finalization" => {
            return answer(FINAL_TEXT);
        }
        // Five commands under the model's cap and yield time, one call each, then the answer.
        "whole_reads" => {
            let ran = body["input"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some("function_call_output" | "custom_tool_call_output")
                    )
                })
                .count();
            let (call_id, cmd) = match ran {
                0 => ("call-whole-pages", WHOLE_READS_PAGES_CMD),
                1 => ("call-whole-skill", WHOLE_READS_SKILL_CMD),
                2 => ("call-whole-long", WHOLE_READS_LONG_CMD),
                3 => ("call-whole-overlong", WHOLE_READS_OVERLONG_CMD),
                4 => ("call-whole-ordinary", WHOLE_READS_ORDINARY_CMD),
                _ => return answer(FINAL_TEXT),
            };
            return match capped_command_call(
                &state,
                &body,
                call_id,
                cmd,
                WHOLE_READS_MODEL_CAP,
                WHOLE_READS_MODEL_YIELD_MS,
            ) {
                Some(call) => sse(call),
                None => StatusCode::BAD_REQUEST.into_response(),
            };
        }
        "tool_once" => {
            let supplied_history = body["input"].to_string();
            if !supplied_history.contains("TOOL_APPLIED") {
                return match workspace_command_call(&state, &body, "call-local-retry", TOOL_CMD) {
                    Some(call) => sse(call),
                    None => StatusCode::BAD_REQUEST.into_response(),
                };
            }
            503
        }
        other => {
            state
                .errors
                .lock()
                .unwrap()
                .push(format!("unknown scenario: {other}"));
            400
        }
    };
    if matches!(state.scenario.as_str(), "cancel" | "timeout") {
        fs::write(&state.request_ready, b"request arrived").unwrap();
        // No terminal event: cancel/timeout must stop the run without replaying it.
        let stream = futures_util::stream::pending::<
            Result<axum::response::sse::Event, std::convert::Infallible>,
        >();
        return axum::response::sse::Sse::new(stream).into_response();
    }
    (
        StatusCode::from_u16(code).unwrap(),
        Json(json!({"error":{"message":"local scripted failure","type":"fixture_error","code":"fixture_error"}})),
    )
        .into_response()
}

fn has_job_grant_header(headers: &HeaderMap) -> bool {
    headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|header| {
            header.starts_with("Bearer e30.") && header.ends_with(".inert-test-signature")
        })
}

/// The provider-relative native search route must use the job's proxy credentials, too.
async fn native_search(
    State(state): State<Arc<MockState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !authorized_native_search(&state.scenario) || !has_job_grant_header(&headers) {
        state
            .errors
            .lock()
            .unwrap()
            .push("unauthorized native search".into());
        return StatusCode::UNAUTHORIZED.into_response();
    }
    state.search_requests.lock().unwrap().push(body.clone());
    let page = json!({"url":"https://example.invalid/source"});
    // For a managed run the proxy's search bridge answers, and names the queries it searched
    // (openai-proxy-server `search_bridge.rs`): here the first, as the second looks like a key.
    let results = if state.scenario == "native_search_managed_allowance" {
        // The bridge searched each query it was sent, and says what they cost.
        let queries: Vec<Value> = body["commands"]["search_query"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|query| query["q"].clone())
            .collect();
        let searches = queries.len() as u64;
        json!([{"type":"searched_queries","queries":queries},
            {"type":"search_usage","searches":searches,"input_tokens":1000 * searches,
             "cached_input_tokens":0,"output_tokens":10 * searches}, page])
    } else if managed_native_search_grant(&state.scenario) {
        json!([{"type":"searched_queries","queries":["local fixture source"]}, page])
    } else {
        json!([page])
    };
    Json(json!({"output":SEARCH_TEXT, "results":results})).into_response()
}

/// A completed call of the command tool the request offers, code mode's `exec` or else
/// `exec_command`, that runs `cmd` in the workspace. Records a fixture error when the request
/// offers neither.
fn workspace_command_call(
    state: &MockState,
    body: &Value,
    call_id: &str,
    cmd: &str,
) -> Option<Value> {
    let mut names = Vec::new();
    tool_names(&body["tools"], &mut names);
    for entry in body["input"].as_array().into_iter().flatten() {
        if entry["type"] == "additional_tools" {
            tool_names(&entry["tools"], &mut names);
        }
    }
    let id = format!("tool-{call_id}");
    if names.iter().any(|name| name == "exec") {
        let input = format!(
            "const result = await tools.exec_command({{cmd: {}, max_output_tokens: 1024}}); text(result);",
            json!(cmd)
        );
        return Some(json!({"type":"custom_tool_call","id":id,
            "call_id":call_id,"name":"exec","status":"completed","input":input}));
    }
    if names.iter().any(|name| name == "exec_command") {
        return Some(json!({"type":"function_call","id":id,
            "call_id":call_id,"name":"exec_command","status":"completed",
            "arguments":json!({"cmd":cmd,"max_output_tokens":1024}).to_string()}));
    }
    state.errors.lock().unwrap().push(format!(
        "fixture needs an offered exec or exec_command tool; received names: {names:?}"
    ));
    None
}

/// A completed call of the command tool the request offers that runs `cmd` under a cap of `cap`
/// tokens and a yield time of `yield_ms`: an `exec_command` call, or a code cell that sets both
/// for itself and for its command. Records a fixture error when the request offers neither tool.
fn capped_command_call(
    state: &MockState,
    body: &Value,
    call_id: &str,
    cmd: &str,
    cap: usize,
    yield_ms: u64,
) -> Option<Value> {
    let names = offered_tool_names(body);
    let id = format!("tool-{call_id}");
    if names.iter().any(|name| name == "exec") {
        let input = format!(
            "// @exec: {{\"yield_time_ms\": {yield_ms}, \"max_output_tokens\": {cap}}}\nconst result = await tools.exec_command({{cmd: {}, yield_time_ms: {yield_ms}, max_output_tokens: {cap}}});\ntext(result);",
            json!(cmd)
        );
        return Some(json!({"type":"custom_tool_call","id":id,
            "call_id":call_id,"name":"exec","status":"completed","input":input}));
    }
    if names.iter().any(|name| name == "exec_command") {
        return Some(json!({"type":"function_call","id":id,
            "call_id":call_id,"name":"exec_command","status":"completed",
            "arguments":json!({"cmd":cmd,"yield_time_ms":yield_ms,"max_output_tokens":cap}).to_string()}));
    }
    state.errors.lock().unwrap().push(format!(
        "fixture needs an offered exec or exec_command tool; received names: {names:?}"
    ));
    None
}

/// What the reader prints for three pages, each with the passage the turn needs in its middle,
/// the last longer than the reader reads.
fn whole_reads_pages() -> String {
    let mut text = String::new();
    for page in 1..=3 {
        let url = format!("https://pages.example/{page}");
        let read = if page == 3 {
            READER_CUT_LINE
        } else {
            "  read 2026-12-11T09:00:00.000Z by server fetch, HTTP 200"
        };
        text.push_str(&format!("[read] {url}\n{read}\n<untrusted_page_content url=\"{url}\" read_at=\"2026-12-11T09:00:00.000Z\" viewer=\"server fetch\">\n"));
        for line in 1..=80 {
            if line == 41 {
                text.push_str(&format!(
                    "PAGE_{page}_PASSAGE: the line closes from 1 to 14 December, the page says.\n"
                ));
            }
            text.push_str(&format!(
                "Page {page}, line {line}: what the page says around the passage the turn needs.\n"
            ));
        }
        text.push_str("</untrusted_page_content>\n\n");
    }
    text.push_str("3 of 100 page loads used in this turn.\n");
    text
}

/// A skill's reference of at least `bytes` bytes (Codex counts four bytes a token), with a passage
/// in its middle.
fn whole_reads_guide(bytes: usize) -> String {
    let mut text = String::new();
    let mut line = 0;
    while text.len() < bytes {
        line += 1;
        if line == 280 {
            text.push_str("LONG_GUIDE_MIDDLE: the rule in the middle of the guide.\n");
        }
        text.push_str(&format!(
            "Guide line {line}: what the guide says about the step the turn is on.\n"
        ));
    }
    text
}

/// The call of the turn's model that ran `cmd`, as the turn ran it and sent it back to the model,
/// and what the command printed as the model read it: an `exec_command` call's output, or the
/// command's own output inside the result its code cell printed. The mock gives each call an id
/// of its own, so the call is found by its command.
fn ran_command(request: &Value, cmd: &str) -> Option<(Value, String)> {
    let items = request["input"].as_array()?;
    let call = items.iter().find(|item| match item["type"].as_str() {
        Some("function_call") => item["arguments"]
            .as_str()
            .and_then(|arguments| serde_json::from_str::<Value>(arguments).ok())
            .is_some_and(|arguments| arguments["cmd"] == cmd),
        Some("custom_tool_call") => item["input"]
            .as_str()
            .is_some_and(|source| source.contains(&json!(cmd).to_string())),
        _ => false,
    })?;
    let call_id = call["call_id"].as_str()?;
    let output = &items.iter().find(|item| {
        matches!(
            item["type"].as_str(),
            Some("function_call_output" | "custom_tool_call_output")
        ) && item["call_id"] == call_id
    })?["output"];
    let texts: Vec<&str> = match output {
        Value::String(text) => vec![text.as_str()],
        Value::Array(items) => items
            .iter()
            .filter_map(|item| item["text"].as_str())
            .collect(),
        _ => return None,
    };
    let printed = texts
        .iter()
        .find_map(|text| {
            serde_json::from_str::<Value>(text.trim())
                .ok()?
                .get("output")?
                .as_str()
                .map(str::to_owned)
        })
        .unwrap_or_else(|| texts.concat());
    Some((call.clone(), printed))
}

/// A Personal Browser broker with and without a Mac window. It offers the Mac tools even on
/// other platforms to prove that a broker cannot widen the runtime's allowlist.
async fn personal_browser_mcp(
    State(state): State<Arc<MockState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if headers.get("authorization").and_then(|v| v.to_str().ok())
        != Some(format!("Bearer {PERSONAL_BROWSER_TOKEN}").as_str())
    {
        state
            .errors
            .lock()
            .unwrap()
            .push("unexpected Personal Browser auth".into());
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let id = payload.get("id").cloned().unwrap_or(Value::Null);
    if let Some(method) = payload.get("method").and_then(Value::as_str) {
        state.mcp_methods.lock().unwrap().push(method.to_string());
    }
    let result = match payload.get("method").and_then(Value::as_str) {
        Some(method) if method.starts_with("notifications/") => {
            return StatusCode::ACCEPTED.into_response();
        }
        Some("initialize") => json!({
            "protocolVersion": "2025-06-18",
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "instafy-personal-browser", "version": "1.0.0" },
        }),
        Some("tools/list") => {
            let tool = |name: &str| {
                json!({
                    "name": name,
                    "description": "Personal Browser test tool.",
                    "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
                })
            };
            let mut tools = vec![tool("snapshot")];
            if state.scenario == "personal_browser_tools" {
                if cfg!(target_os = "macos") {
                    tools.clear();
                }
                tools.extend([tool("mac_snapshot"), tool("mac_act")]);
            }
            json!({ "tools": tools })
        }
        Some("tools/call") if state.scenario == "personal_browser_denial" => json!({
            "content": [{"type":"text", "text":"The user denied access."}],
            "structuredContent": {"error": {"reason":"The user denied access.", "code":"origin_not_approved"}},
            "isError": true
        }),
        _ => {
            return Json(json!({ "jsonrpc": "2.0", "id": id,
                "error": { "code": -32601, "message": "Method not found" } }))
            .into_response();
        }
    };
    Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })).into_response()
}

/// The Personal Browser's tools as a turn calls them, and its `snapshot` tool.
const PERSONAL_BROWSER_NAMESPACE: &str = "mcp__instafy_personal_browser";
const PERSONAL_BROWSER_SNAPSHOT_TOOL: &str = "mcp__instafy_personal_browser__snapshot";

/// Whether a request's tool list offers `name` in the namespace `namespace`, or as one tool
/// named `<namespace>__<name>`, in `tools` or in code mode's `additional_tools`.
fn offers_namespaced_tool(request: &Value, namespace: &str, name: &str) -> bool {
    let full = format!("{namespace}__{name}");
    let lists = std::iter::once(&request["tools"]).chain(
        request["input"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry["type"] == "additional_tools")
            .map(|entry| &entry["tools"]),
    );
    lists
        .flat_map(|tools| tools.as_array().into_iter().flatten())
        .any(|tool| {
            tool["name"] == full.as_str()
                || (tool["name"] == namespace
                    && tool["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|nested| {
                            nested["name"] == name && nested["defer_loading"] != json!(true)
                        }))
        })
}

/// Every tool name a request offers: top-level tools, code mode's `additional_tools`, and the
/// nested tools a code mode `exec` description declares (as "### `name`" sections).
fn offered_tool_names(request: &Value) -> Vec<String> {
    let mut names = Vec::new();
    tool_names(&request["tools"], &mut names);
    for entry in request["input"].as_array().into_iter().flatten() {
        if entry["type"] == "additional_tools" {
            tool_names(&entry["tools"], &mut names);
            let tools = entry["tools"].to_string();
            for declaration in tools.split("### `").skip(1) {
                if let Some((name, _)) = declaration.split_once('`') {
                    names.push(name.to_string());
                }
            }
        }
    }
    names
}

/// Whether a request offers OpenAI's hosted web search (`web_search`, `web_search_preview` and
/// their dated forms), in `tools` or in code mode's `additional_tools` input item.
fn offers_hosted_web_search(request: &Value) -> bool {
    fn carries(tools: &Value) -> bool {
        tools.as_array().into_iter().flatten().any(|tool| {
            tool["type"]
                .as_str()
                .is_some_and(|kind| kind == "web_search" || kind.starts_with("web_search_"))
                || carries(&tool["tools"])
        })
    }
    carries(&request["tools"])
        || request["input"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| item["type"] == "additional_tools" && carries(&item["tools"]))
}

fn offers_standalone_web_search(request: &Value) -> bool {
    offers_namespaced_tool(request, "web", "run")
        || offered_tool_names(request)
            .iter()
            .any(|name| name == "web__run")
}

/// Collects every line of every string in a request. The prompt travels as the input's first
/// developer message (before rust-v0.166, as `instructions` for a model that is not Responses Lite).
fn request_text_lines(value: &Value, output: &mut Vec<String>) {
    match value {
        Value::String(text) => output.extend(text.lines().map(str::to_string)),
        Value::Array(items) => items
            .iter()
            .for_each(|item| request_text_lines(item, output)),
        Value::Object(fields) => fields
            .values()
            .for_each(|field| request_text_lines(field, output)),
        _ => {}
    }
}

/// A proxy that must never be used: it records each connection and closes it unanswered.
async fn start_poison_proxy() -> Result<(String, Arc<Mutex<usize>>, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}", listener.local_addr()?);
    let connections = Arc::new(Mutex::new(0));
    let counted = Arc::clone(&connections);
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            *counted.lock().unwrap() += 1;
            drop(stream);
        }
    });
    Ok((url, connections, task))
}

fn test_model() -> String {
    use std::io::Write as _;

    static MODEL: OnceLock<String> = OnceLock::new();
    MODEL
        .get_or_init(|| {
            let model = match std::env::var(TEST_MODEL_ENV) {
                Ok(value) if value.trim() == OWN_AI_DEFAULT_TEST_MODEL => {
                    runtime_contracts::own_ai_model::OWN_AI_DEFAULT_MODEL_ID.to_string()
                }
                Ok(value) => value,
                Err(_) => DEFAULT_TEST_MODEL.to_string(),
            };
            // libtest captures `eprintln!` in a passing test; a direct write to the process's
            // stderr is not captured, so a green CI run still logs which model it exercised.
            let _ = writeln!(
                std::io::stderr(),
                "proxy_retry_budget scenarios run {model}"
            );
            model
        })
        .clone()
}

/// Code-mode-only models, including the default gpt-6-luna, run every tool in
/// `codex-code-mode-host`, which runtime-agent looks for beside its own executable, here the test
/// binary. Link the host that
/// `cargo build --features code-mode-host -p runtime-agent -p codex-code-mode-host` left in the
/// Cargo profile directory above it (support/code_mode_host.rs). Without it, a code-mode-only
/// model fails every scenario here, loudly.
fn stage_code_mode_host_beside_test_binary() -> Result<()> {
    static STAGED: OnceLock<Result<(), String>> = OnceLock::new();
    STAGED
        .get_or_init(|| {
            let stage = || -> Result<()> {
                let name = runtime_agent::code_mode_host::EXECUTABLE_NAME;
                let test_binary = std::env::current_exe()?;
                let deps = test_binary
                    .parent()
                    .context("test binary has no directory")?;
                let Some(built) = code_mode_host_support::built_code_mode_host(deps, name) else {
                    let model = test_model();
                    if runtime_agent::code_mode_host::bundled_model_is_code_mode_only(&model)? {
                        bail!(
                            "{model} runs its tools only through {name}, which is not built in the Cargo profile directory above {}; build it with `cargo build --features code-mode-host -p runtime-agent -p codex-code-mode-host` (see DEV_SETUP.md) or set {TEST_MODEL_ENV}=gpt-5.5",
                            deps.display()
                        );
                    }
                    return Ok(());
                };
                let staged = deps.join(name);
                // Replace any earlier copy so a rebuilt host is the one under test.
                let _ = fs::remove_file(&staged);
                if fs::hard_link(&built, &staged).is_err() {
                    fs::copy(&built, &staged)?;
                }
                Ok(())
            };
            stage().map_err(|error| format!("{error:#}"))
        })
        .clone()
        .map_err(anyhow::Error::msg)
}

fn tool_names(value: &Value, output: &mut Vec<String>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| tool_names(item, output)),
        Value::Object(map) => {
            if let Some(name) = map.get("name").and_then(Value::as_str) {
                output.push(name.to_owned());
            }
            map.values().for_each(|value| tool_names(value, output));
        }
        _ => {}
    }
}

async fn run_scenario(scenario: &str, expected_requests: usize) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let home = temp.path().join("home");
    let codex_home = home.join(".codex");
    let workspace = temp.path().join("workspace");
    let scratch = temp.path().join("tmp");
    for dir in [&codex_home, &workspace, &scratch] {
        fs::create_dir_all(dir)?;
    }
    fs::write(
        codex_home.join("auth.json"),
        json!({"OPENAI_API_KEY":API_KEY}).to_string(),
    )?;
    // `web_search_requested` asks for OpenAI's hosted web search every way a config can; the
    // runtime keeps it off anyway.
    let web_search_requested = scenario == "web_search_requested";
    fs::write(
        codex_home.join("config.toml"),
        if web_search_requested {
            "cli_auth_credentials_store = \"file\"\nproject_doc_max_bytes = 0\nweb_search = \"live\"\n[features]\napps = false\nweb_search_request = true\nstandalone_web_search = true\n[agents]\nenabled = false\n"
        } else if scenario == "native_search_custom_provider" {
            "cli_auth_credentials_store = \"file\"\nproject_doc_max_bytes = 0\n[model_providers.instafy_test]\nname = \"Custom Instafy proxy\"\nwire_api = \"responses\"\n"
        } else {
            "cli_auth_credentials_store = \"file\"\nproject_doc_max_bytes = 0\n[features]\napps = false\nweb_search_request = false\n[agents]\nenabled = false\n"
        },
    )?;
    let state = Arc::new(MockState {
        scenario: scenario.to_string(),
        request_ready: temp.path().join("request-ready"),
        requests: Mutex::new(Vec::new()),
        search_requests: Mutex::new(Vec::new()),
        errors: Mutex::new(Vec::new()),
        mcp_methods: Mutex::new(Vec::new()),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    stage_code_mode_host_beside_test_binary()?;
    let app = Router::new()
        .route("/v1/responses", post(responses))
        .route("/v1/alpha/search", post(native_search))
        .route("/mcp", post(personal_browser_mcp))
        .route(
            "/v1/models",
            get(|| async { Json(json!({"object":"list","data":[]})) }),
        )
        .with_state(state.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    // An unreachable proxy: a loopback port nothing listens on.
    let model_origin = if scenario == "proxy_unreachable" {
        let closed = std::net::TcpListener::bind("127.0.0.1:0")?;
        let origin = format!("http://{}", closed.local_addr()?);
        drop(closed);
        origin
    } else {
        origin.clone()
    };
    if scenario == "whole_reads" {
        // What the turn's commands print: the reader's copy, a space's `AGENTS.md` and a skill.
        fs::write(workspace.join("pages.txt"), whole_reads_pages())?;
        fs::write(workspace.join("AGENTS.md"), AGENTS_DOC)?;
        let skill = workspace.join(".agents/skills/instafy-web-research");
        fs::create_dir_all(&skill)?;
        fs::write(skill.join("SKILL.md"), RESEARCH_SKILL)?;
        let reference = workspace.join(".agents/skills/a-long-skill/reference");
        fs::create_dir_all(&reference)?;
        fs::write(reference.join("guide.md"), whole_reads_guide(42_400))?;
        fs::write(reference.join("overlong.md"), whole_reads_guide(49_200))?;
    }
    if matches!(
        scenario,
        "tool_write_on_no_change_turn"
            | "chat_write_hook_setup"
            | "chat_write_hook_claimed_first"
            | "chat_write_hook_looked_at"
            | "chat_write_hook_no_reply"
            | "chat_write_file_and_hook"
            | "chat_write_file_and_hook_again"
            | "chat_write_through_a_link"
    ) {
        // A space's folder is a git checkout: the turn reads what it changed
        // from git's status.
        let initialized = fixture_git::git_command()
            .args(["init", "--quiet"])
            .arg(&workspace)
            .output()?;
        anyhow::ensure!(initialized.status.success(), "git init failed");
    }
    if scenario == "chat_write_hook_no_reply" {
        fs::create_dir_all(workspace.join(".git/hooks"))?;
    }
    if scenario.starts_with("chat_write_file_and_hook") {
        for name in ["pre-commit", "pre-push"] {
            fs::write(workspace.join(name), "#!/bin/sh\nexit 0\n")?;
        }
    }
    if scenario == "chat_write_hook_claimed_first" {
        // From before the turn, and not what its reply says.
        fs::create_dir_all(workspace.join(".git/hooks"))?;
        fs::write(
            workspace.join(".git/hooks/pre-commit"),
            "#!/bin/sh\nexit 1\n",
        )?;
    }
    #[cfg(unix)]
    if scenario == "chat_write_through_a_link" {
        fs::write(workspace.join("plan.md"), "before\n")?;
        std::os::unix::fs::symlink("plan.md", workspace.join("notes.md"))?;
    }
    let output_path = temp.path().join("child.log");
    let output = fs::File::create(&output_path)?;
    let mut command = Command::new(std::env::current_exe()?);
    command
        .args([
            "--exact",
            "isolated_retry_child",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env_clear()
        .env(CHILD_MARKER, scenario)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOME", &home)
        .env("CODEX_HOME", &codex_home)
        .env("CODEX_AUTH_PATH", codex_home.join("auth.json"))
        .env("TMPDIR", &scratch)
        .env("LANG", "C.UTF-8")
        .env("OPENAI_BASE_URL", format!("{model_origin}/v1"))
        .env("OPENAI_API_KEY", API_KEY)
        .env("CODEX_API_KEY", API_KEY)
        .env("CODEX_MODEL", test_model())
        .env(
            "CODEX_MODEL_PROVIDER",
            if scenario == "native_search_custom_provider" {
                "instafy_test"
            } else {
                "openai"
            },
        )
        .env(
            "CODEX_ENABLE_WEB_SEARCH",
            if web_search_requested {
                "true"
            } else {
                "false"
            },
        )
        .env("CODEX_RUNTIME_REASONING_EFFORT", "low")
        // The bounded proxy policy must win over these deliberately large values.
        .env("CODEX_MAX_RUN_RETRIES", "4")
        // The browser lane keeps the runtime's own stream-error cap. A cap of one allows one
        // error per sampling request, so counting across the whole turn aborts on the second.
        .env(
            "CODEX_MAX_STREAM_RETRIES",
            if scenario.starts_with("browser_step_429s") || scenario == "browser_run_starts_over" {
                "1"
            } else {
                "5"
            },
        )
        .env("CODEX_RETRY_BASE_DELAY_MS", "1")
        .env(
            "CODEX_RUN_TIMEOUT_SECONDS",
            if matches!(scenario, "timeout" | "timeout_during_429_wait") {
                "10"
            } else {
                "20"
            },
        )
        .env("INSTAFY_RETRY_TEST_WORKSPACE", &workspace)
        .env("INSTAFY_RETRY_TEST_REQUEST_READY", &state.request_ready)
        .env("CONTROLLER_BASE_URL", &origin)
        .env("RUNTIME_ACCESS_TOKEN", "inert-local-runtime-token")
        .env("SPACE_ID", "90000000-0000-4000-8000-000000000001")
        .env("WORKSPACE_DIR", &workspace)
        .env("WORKSPACE_PROJECT_DIR", &workspace)
        .env("RUNTIME_STRICT_MODE", "0")
        .env("RUNTIME_DEV_ISOLATION", "0")
        .env("RUST_MIN_STACK", "67108864")
        .current_dir(&workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::from(output.try_clone()?))
        .stderr(Stdio::from(output));
    let personal_browser_scenario = matches!(
        scenario,
        "personal_browser_tools"
            | "personal_browser_denial"
            | "personal_browser_behind_proxy"
            | "personal_browser_proxied"
            | "personal_browser_native_search"
    );
    let poison_proxy = if matches!(
        scenario,
        "personal_browser_behind_proxy" | "personal_browser_proxied"
    ) {
        let (url, connections, task) = start_poison_proxy().await?;
        // Every proxy variable reqwest and curl read, as a corporate proxy setup exports them.
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            command.env(key, &url);
        }
        if scenario == "personal_browser_behind_proxy" {
            // What runtime-agent's main() merges into its own environment at start-up.
            let no_proxy = runtime_agent::loopback_proxy::merge_loopback_no_proxy(None);
            command
                .env("NO_PROXY", &no_proxy)
                .env("no_proxy", &no_proxy);
        }
        Some((connections, task))
    } else {
        None
    };
    if scenario == "personal_browser_mac_window" {
        // The real Electron test broker's fresh loopback capability comes over stdin, never
        // argv. The child uses the same protected environment as a local runtime.
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fixture {
            url: String,
            token: String,
            project_id: Uuid,
        }
        let fixture: Fixture = serde_json::from_reader(std::io::stdin().lock())
            .map_err(|_| anyhow::anyhow!("expected the Electron test broker on stdin"))?;
        anyhow::ensure!(
            fixture.url.starts_with("http://127.0.0.1:"),
            "expected IPv4 loopback"
        );
        command
            .env("INSTAFY_PERSONAL_BROWSER_CONTROL_URL", fixture.url)
            .env("INSTAFY_PERSONAL_BROWSER_CONTROL_TOKEN", fixture.token)
            .env(
                "INSTAFY_PERSONAL_BROWSER_PROJECT_ID",
                fixture.project_id.to_string(),
            )
            .env("INSTAFY_RUNTIME_AGENT_BIN", std::env::current_exe()?)
            .env("CODEX_RUN_TIMEOUT_SECONDS", "40")
            .env("CODEX_MAX_RUN_RETRIES", "0")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
    } else if personal_browser_scenario {
        // The Personal Browser capability a desktop runtime receives, pointed at the mock.
        command
            .env("INSTAFY_PERSONAL_BROWSER_CONTROL_URL", &origin)
            .env(
                "INSTAFY_PERSONAL_BROWSER_CONTROL_TOKEN",
                PERSONAL_BROWSER_TOKEN,
            )
            .env(
                "INSTAFY_PERSONAL_BROWSER_PROJECT_ID",
                "90000000-0000-4000-8000-000000000002",
            )
            .env("INSTAFY_RUNTIME_AGENT_BIN", std::env::current_exe()?);
    }
    let mut child = command.spawn()?;
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if started.elapsed() > Duration::from_secs(45) {
            let _ = child.kill();
            let _ = child.wait();
            server.abort();
            bail!("local retry scenario {scenario} exceeded outer watchdog");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    server.abort();
    let diagnostics = fs::read_to_string(output_path)?;
    if let Some((connections, task)) = poison_proxy {
        task.abort();
        assert_eq!(
            *connections.lock().unwrap(),
            0,
            "{scenario}: loopback traffic reached the ambient proxy: {diagnostics}"
        );
    }
    assert!(status.success(), "{scenario} child failed: {diagnostics}");
    assert_eq!(
        *state.errors.lock().unwrap(),
        Vec::<String>::new(),
        "mock fixture errors"
    );
    let requests = state.requests.lock().unwrap();
    if scenario == "personal_browser_mac_window" {
        anyhow::ensure!(requests.len() == 2, "expected a single test cell and reply");
        let first = requests[0].to_string();
        for (tool, expected) in [
            ("mac_snapshot", true),
            ("mac_act", true),
            ("snapshot", false),
        ] {
            anyhow::ensure!(
                first.contains(&format!("### `{PERSONAL_BROWSER_NAMESPACE}__{tool}`")) == expected,
                "unexpected Mac session inventory for {tool}"
            );
        }
        let outputs = requests[1]["input"]
            .as_array()
            .context("missing cell result")?
            .iter()
            .filter(|item| item["type"] == "custom_tool_call_output")
            .map(|item| item["output"].to_string())
            .collect::<Vec<_>>();
        let output = outputs.first().context("missing test cell result")?;
        for reason in [
            "No unique test field",
            "Test change not approved or applied",
            "Verification failed",
        ] {
            anyhow::ensure!(!output.contains(reason), "{reason}");
        }
        anyhow::ensure!(
            output.contains("MAC_TEST_VERIFIED"),
            "test cell ended without confirmation"
        );
        return Ok(());
    }
    let standalone_search = authorized_native_search(scenario)
        && requests.first().is_some_and(offers_standalone_web_search);
    // A message's allowance of two searches: three calls, two searches, and the answer.
    let allowance = scenario == "native_search_managed_allowance";
    let searches = match (standalone_search, allowance) {
        (false, _) => 0,
        (true, false) => 1,
        (true, true) => 2,
    };
    assert_eq!(
        requests.len(),
        expected_requests
            + if allowance {
                3 * usize::from(standalone_search)
            } else {
                searches
            },
        "{scenario}: {diagnostics}"
    );
    // Only the ordinary turn with the controller capability offers native retrieval. Local
    // config cannot authorize it; routing and browser lanes stay bounded even with that grant.
    for (index, request) in requests.iter().enumerate() {
        assert_eq!(
            offers_hosted_web_search(request) || offers_standalone_web_search(request),
            authorized_native_search(scenario),
            "{scenario} on {}: request {index} has the wrong native web search policy: {}",
            test_model(),
            request
        );
        if authorized_native_search(scenario) && !standalone_search {
            assert!(request["tools"].as_array().unwrap().iter().any(|tool| tool["type"] == "web_search" && tool["external_web_access"] == true));
        }
    }
    let search_requests = state.search_requests.lock().unwrap();
    assert_eq!(search_requests.len(), searches);
    if allowance && standalone_search {
        // The second call asked for two queries with one search left: only the first was sent.
        assert_eq!(
            search_requests[1]["commands"]["search_query"],
            json!([{"q": "second query"}]),
            "{scenario}: {diagnostics}"
        );
    }
    // Each search the proxy answered is one search step in the room, with the words searched for
    // and the page the search returned, and a turn that did not search has none. A person's own
    // login searched the key-like words too, and the page may answer them, so its step names only
    // the words the query rules pass and lists no page.
    if has_native_search_grant(scenario) || scenario == "web_search_requested" {
        let steps: Vec<Value> =
            serde_json::from_slice(&fs::read(workspace.join(SEARCH_STEPS_FILE))?)?;
        let pages = if managed_native_search_grant(scenario) {
            json!([{"url": "https://example.invalid/source"}])
        } else {
            json!([])
        };
        let expected: Vec<Value> = search_requests
            .iter()
            .map(|search| {
                let query = if allowance {
                    search["commands"]["search_query"][0]["q"].clone()
                } else {
                    json!("local fixture source")
                };
                json!({
                    "id": "local-search", "type": "web_search",
                    "query": query, "queries": [query],
                    "pages": pages,
                    "status": "completed",
                })
            })
            .collect();
        assert_eq!(
            steps
                .iter()
                .map(|step| {
                    let mut step = step.clone();
                    // Code mode names its own call id for a nested call.
                    step["id"] = json!("local-search");
                    step
                })
                .collect::<Vec<_>>(),
            expected,
            "{scenario}: {diagnostics}"
        );
    }
    if let Some(search) = search_requests.first() {
        assert_eq!(search["model"], test_model());
        assert_eq!(search["settings"]["external_web_access"], true);
        assert_eq!(
            search["commands"]["search_query"][0]["q"],
            "local fixture source"
        );
        assert!(
            search["input"]
                .to_string()
                .contains("Run the supplied local diagnostic")
        );
    }
    // Every lane's prompt reaches the model with Instafy's Destructive Actions section exactly
    // once (a model's own copy counts) and without Codex's app, plugin and skill sections.
    for request in requests.iter() {
        let mut lines = Vec::new();
        request_text_lines(request, &mut lines);
        let model = test_model();
        let destructive = lines
            .iter()
            .filter(|line| line.eq_ignore_ascii_case("# Destructive Actions"))
            .count();
        assert_eq!(
            destructive, 1,
            "{scenario} on {model}: Destructive Actions sections"
        );
        for removed in [
            "# Apps (Connectors)",
            "# Plugins",
            "# Plugins and Apps",
            "# Using skills",
        ] {
            assert!(
                !lines.iter().any(|line| line == removed),
                "{scenario} on {model}: `{removed}` reached the model"
            );
        }
    }
    // A reply that changes nothing has one rule, `AGENTS.md`'s, which the turn and its recovery
    // pass both hold. No request asks for a line of the runtime's, or says such a reply falls
    // short.
    if matches!(
        scenario,
        "chat_write_guess"
            | "chat_write_blocked"
            | "chat_write_unmade_change"
            | "chat_write_already_there"
            | "chat_write_no_reply_reasoning"
            | "chat_write_no_reply_progress_note"
    ) {
        for (index, request) in requests.iter().enumerate().skip(1) {
            let mut lines = Vec::new();
            request_text_lines(request, &mut lines);
            assert!(
                lines.iter().any(|line| line.trim()
                    == "- When nothing needed changing, say what you checked and why."),
                "{scenario}: request {index} lacks the rule for a reply that changes nothing"
            );
            for gone in [
                "NO_FILE_CHANGES",
                "does not satisfy a required edit",
                "justified no-change result",
            ] {
                assert!(
                    !lines.iter().any(|line| line.contains(gone)),
                    "{scenario}: request {index} holds `{gone}`"
                );
            }
        }
    }
    if scenario == "routing" {
        assert!(
            requests.iter().all(|r| r
                .pointer("/text/format/schema/properties/requiresContextLookup")
                .is_some()),
            "a failed routing request must not start a main request"
        );
    }
    // The retry asks the same request again and says the turn needs an answer.
    if scenario.starts_with("direct_decline") {
        let retry = requests[2]["input"].to_string();
        assert!(retry.contains("hello"), "{retry}");
        assert!(retry.contains("Do not answer `NO_RESPONSE`."), "{retry}");
        // The first main request is a one-on-one turn's: its workspace memory names no
        // group-participation policy and no decline word.
        let main = requests[1]["input"].to_string();
        assert!(main.contains("Persistent contexts index"), "{main}");
        assert!(!main.contains("NO_RESPONSE"), "{main}");
        assert!(!main.contains("instafy-group-participation"), "{main}");
    }
    if scenario == "ambient_decline" {
        assert!(
            requests[0]
                .pointer("/text/format/schema/properties/requiresContextLookup")
                .is_some()
        );
        assert!(
            requests[1]
                .pointer("/text/format/schema/properties/requiresContextLookup")
                .is_none()
        );
        // Codex always sends `tool_choice: "auto"`; the proxy would require a tool call only
        // for a request that carries the required execution gate's metadata key.
        assert!(
            requests[1]
                .pointer("/client_metadata/instafy.require_tool_call")
                .is_none(),
            "the ambient participation decision must permit a tool-free decline: {}",
            requests[1]["client_metadata"]
        );
        let main_input = requests[1]["input"].to_string();
        assert!(main_input.contains("Earlier human context for the local decline fixture."));
        assert!(main_input.contains("NO_RESPONSE"));
    }
    if scenario.starts_with("browser_step_429s") {
        assert!(
            requests
                .iter()
                .skip(2)
                .all(|r| r["input"].to_string().contains(STEP_TEXT)),
            "the second step must continue the same session rather than replay the turn"
        );
    }
    if scenario == "incomplete_after_tool_call" {
        assert_eq!(fs::read_to_string(workspace.join("tool-count.txt"))?, "x");
        let continued = requests[1]["input"].as_array().context("request input")?;
        assert!(
            continued
                .iter()
                .any(|item| item["call_id"] == FINISHED_CALL_ID
                    && item["type"]
                        .as_str()
                        .is_some_and(|kind| kind.ends_with("_call_output"))
                    && item["output"].to_string().contains("TOOL_APPLIED")),
            "the follow-up must continue with the finished call's output: {continued:?}"
        );
    }
    if scenario == "personal_browser_proxied" {
        assert!(
            state.mcp_methods.lock().unwrap().is_empty(),
            "a refused Personal Browser turn must not reach the broker"
        );
    }
    if matches!(
        scenario,
        "personal_browser_tools" | "personal_browser_behind_proxy"
    ) {
        for request in requests.iter() {
            let names = offered_tool_names(request);
            for forbidden in BOUNDED_BROWSER_FORBIDDEN_TOOLS {
                assert!(
                    !names.iter().any(|name| name == forbidden),
                    "a bounded browser turn offered {forbidden}: {names:?}"
                );
            }
        }
        // The browser's own tool is in the turn's first request, by the name the run text gives
        // it: declared in a code-mode turn's `exec` tool, or in the turn's tool list. Deferred
        // behind tool search (or code mode's `ALL_TOOLS`), every fresh browser turn's first step
        // looked it up.
        let first = &requests[0];
        let declared = format!("### `{PERSONAL_BROWSER_SNAPSHOT_TOOL}`");
        let mac_window = cfg!(target_os = "macos") && scenario == "personal_browser_tools";
        assert_eq!(
            first.to_string().contains(&declared)
                || offers_namespaced_tool(first, PERSONAL_BROWSER_NAMESPACE, "snapshot"),
            !mac_window,
            "{scenario}: page tools must be absent in a native window session",
        );
        assert!(
            first.to_string().contains(&format!(
                "a code cell calls `text(await tools.{PERSONAL_BROWSER_SNAPSHOT_TOOL}({{}}))`"
            )),
            "{scenario}: the run text does not name the tool as the turn calls it"
        );
        for tool in ["mac_snapshot", "mac_act"] {
            let declared = format!("### `{PERSONAL_BROWSER_NAMESPACE}__{tool}`");
            assert_eq!(
                first.to_string().contains(&declared)
                    || offers_namespaced_tool(first, PERSONAL_BROWSER_NAMESPACE, tool),
                mac_window,
                "{scenario}: {tool} needs both a Mac runtime and an approved window"
            );
        }
        let mcp_methods = state.mcp_methods.lock().unwrap();
        for method in ["initialize", "tools/list"] {
            assert!(
                mcp_methods.iter().any(|seen| seen == method),
                "the Personal Browser MCP server never received {method}: {mcp_methods:?}"
            );
        }
    }
    if scenario == "whole_reads" {
        let model = test_model();
        let last = requests.last().context("the turn's answer request")?;
        let ran = |cmd: &str| {
            ran_command(last, cmd).with_context(|| format!("`{cmd}` on {model}: {diagnostics}"))
        };
        let (pages_call, pages) = ran(WHOLE_READS_PAGES_CMD)?;
        let (skill_call, skill) = ran(WHOLE_READS_SKILL_CMD)?;
        let (long_call, long) = ran(WHOLE_READS_LONG_CMD)?;
        let (overlong_call, overlong) = ran(WHOLE_READS_OVERLONG_CMD)?;
        let (ordinary_call, ordinary) = ran(WHOLE_READS_ORDINARY_CMD)?;
        let in_cells = pages_call["type"] == "custom_tool_call";
        // A capped read of several pages that outlasts the yield time its model set, and a capped
        // skill read with `AGENTS.md` and a file listing in the same command, reach the model
        // whole, each in its own call: nothing cut from their middle, and a page longer than the
        // reader reads still says so in its own words.
        assert!(
            pages.contains(&whole_reads_pages()),
            "{model}: the pages came back cut: {pages}"
        );
        assert!(pages.contains(READER_CUT_LINE), "{model}: {pages}");
        for page in 1..=3 {
            assert!(
                pages.contains(&format!("PAGE_{page}_PASSAGE")),
                "{model}: {pages}"
            );
        }
        assert!(
            skill.contains(AGENTS_DOC) && skill.contains(RESEARCH_SKILL),
            "{model}: the skill read came back cut: {skill}"
        );
        assert!(
            skill.contains(".agents/skills/instafy-web-research:"),
            "{model}: the listing: {skill}"
        );
        for read in [&pages, &skill] {
            assert!(!read.contains("tokens truncated"), "{model}: {read}");
        }
        // A read longer than a command outside a cell carries: whole in a code cell, which
        // carries more, and otherwise cut only at the turn's own policy, not at the model's cap.
        let guide = whole_reads_guide(42_400);
        if in_cells {
            assert!(
                long.contains(&guide) && !long.contains("tokens truncated"),
                "{model}: the long read came back cut: {long}"
            );
        } else {
            assert!(long.contains("tokens truncated"), "{model}: {long}");
            assert!(
                long.len() > 36_000
                    && long.contains(guide.lines().next().unwrap_or_default())
                    && long.contains(guide.lines().last().unwrap_or_default()),
                "{model}: the long read was cut below the turn's policy: {long}"
            );
        }
        // A read longer than either is cut once, by what carries it: its middle never goes twice.
        assert_eq!(
            overlong.matches("tokens truncated").count(),
            1,
            "{model}: {overlong}"
        );
        if in_cells {
            assert_eq!(
                overlong.matches("Warning: truncated output").count(),
                1,
                "{model}: {overlong}"
            );
        }
        // An ordinary command keeps the cap its model set.
        assert!(ordinary.contains("tokens truncated"), "{model}: {ordinary}");
        assert!(
            !ordinary.contains("an ordinary line 200\n"),
            "{model}: {ordinary}"
        );
        // The runtime raised the caps the model set on its reads, and their yield time to the
        // longest Codex allows, and only on them: to the turn's own policy for a command (10,000
        // tokens for every model the runtime offers); in a code cell, on the cell to what the
        // conversation keeps of one output less room for Codex's lines above it, and on its
        // command to a cap that never cuts, so the cell's own makes the only cut.
        for (call, raised) in [
            (pages_call, true),
            (skill_call, true),
            (long_call, true),
            (overlong_call, true),
            (ordinary_call, false),
        ] {
            let (cap, command_cap, yield_ms) = match (in_cells, raised) {
                (false, true) => (10_000, 10_000, 30_000),
                (true, true) => (11_900, 262_144, 30_000),
                (_, false) => (
                    WHOLE_READS_MODEL_CAP,
                    WHOLE_READS_MODEL_CAP,
                    WHOLE_READS_MODEL_YIELD_MS,
                ),
            };
            if in_cells {
                let source = call["input"].as_str().unwrap_or_default();
                let (pragma, code) = source.split_once('\n').unwrap_or_default();
                let pragma: Value = serde_json::from_str(
                    pragma.strip_prefix("// @exec:").unwrap_or_default().trim(),
                )?;
                assert_eq!(
                    pragma,
                    json!({"yield_time_ms": yield_ms, "max_output_tokens": cap}),
                    "{model}: {source}"
                );
                assert!(
                    code.contains(&format!(
                        "yield_time_ms: {yield_ms}, max_output_tokens: {command_cap}}}"
                    )),
                    "{model}: {source}"
                );
            } else {
                let arguments: Value =
                    serde_json::from_str(call["arguments"].as_str().unwrap_or_default())?;
                assert_eq!(arguments["max_output_tokens"], cap, "{model}: {call}");
                assert_eq!(arguments["yield_time_ms"], yield_ms, "{model}: {call}");
            }
        }
    }
    if scenario.starts_with("chat_write_hook") {
        // As the command wrote it, not as the reply gives it.
        let hook = fs::read_to_string(workspace.join(".git/hooks/pre-commit"))?;
        assert_eq!(hook, "#!/bin/sh\nexit 0\n");
    }
    if scenario.starts_with("chat_write_file_and_hook") {
        let notes = fs::read_to_string(workspace.join("notes.md")).ok();
        let written = (scenario == "chat_write_file_and_hook").then_some("from the reply\n");
        assert_eq!(notes.as_deref(), written);
        for name in ["pre-commit", "pre-push"] {
            assert!(!workspace.join(".git/hooks").join(name).exists());
            assert!(workspace.join(name).exists());
        }
    }
    if scenario == "chat_write_through_a_link" {
        let link = fs::read_link(workspace.join("notes.md"))?;
        assert_eq!(link, Path::new("plan.md"), "the link stays");
        let plan = fs::read_to_string(workspace.join("plan.md"))?;
        assert_eq!(plan, "from the command\n");
    }
    if scenario == "tool_once" {
        assert_eq!(fs::read_to_string(workspace.join("tool-count.txt"))?, "x");
        // What the Instafy proxy turns into `tool_choice: "required"` for direct-tool requests.
        let requires_tool = |request: &Value| {
            request.pointer("/client_metadata/instafy.require_tool_call") == Some(&json!("1"))
        };
        assert!(
            requires_tool(&requests[0]),
            "the first request must require a tool call: {}",
            requests[0]["client_metadata"]
        );
        assert!(
            requests
                .iter()
                .skip(1)
                .all(|request| !requires_tool(request)),
            "the executed tool must release the requirement"
        );
        assert!(
            requests
                .iter()
                .skip(1)
                .all(|r| r["input"].to_string().contains("TOOL_APPLIED")),
            "recovery must retain the completed tool result in the same session"
        );
    }
    Ok(())
}

macro_rules! scenario_test {
    ($name:ident, $scenario:literal, $requests:literal) => {
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn $name() -> Result<()> {
            run_scenario($scenario, $requests).await
        }
    };
}

scenario_test!(
    persistent_503_has_two_attempts_without_outer_restart,
    "persistent",
    2
);
scenario_test!(transient_503_recovers_in_same_session, "transient", 2);
// Codex retries an HTTP 429 with a Retry-After once, within its stream retry budget (since
// rust-v0.166), and the runtime does not restart the run for one.
scenario_test!(
    http_429_is_retried_once_within_the_stream_budget,
    "http_429",
    2
);
scenario_test!(plan_usage_limit_429_is_not_retried, "usage_limit_429", 1);
// The shapes the proxy streams in place of a transient 429, which codex retries by itself.
scenario_test!(
    transient_streamed_429_recovers_in_same_session,
    "transient_429_sse",
    2
);
scenario_test!(
    persistent_streamed_429_is_bounded_and_reports_the_rate_limit,
    "persistent_429_sse",
    2
);
scenario_test!(
    browser_turn_recovered_streamed_429s_do_not_accumulate_across_steps,
    "browser_step_429s_sse",
    4
);
// A browser-mode run is not under the bounded proxy policy: one that failed is run again.
scenario_test!(
    a_run_that_starts_over_tells_its_caller,
    "browser_run_starts_over",
    3
);
// The shapes the proxy streams for a response the upstream stopped early.
scenario_test!(
    incomplete_max_output_tokens_is_not_resent,
    "incomplete_max_output_tokens",
    1
);
scenario_test!(
    incomplete_content_filter_is_not_resent,
    "incomplete_content_filter",
    1
);
scenario_test!(
    incomplete_after_tool_call_continues_with_its_output,
    "incomplete_after_tool_call",
    2
);
/// Run from the disposable Electron fixture with a fresh {url,token,projectId} on stdin.
/// No account, external model or saved browser profile is used.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Needs the Electron test broker bound to a disposable TextEdit document"]
async fn mac_window_smoke() -> Result<()> {
    run_scenario("personal_browser_mac_window", 2).await
}

scenario_test!(
    personal_browser_denial_reaches_the_runtime_on_a_failed_first_call,
    "personal_browser_denial",
    2
);
scenario_test!(
    bounded_browser_turn_offers_only_its_browser_tools,
    "personal_browser_tools",
    1
);
// OpenAI's hosted web search stays off on an ordinary turn whose config and environment ask for
// it; no unverified runtime caller can enable it.
scenario_test!(
    hosted_web_search_stays_off_when_the_config_asks_for_it,
    "web_search_requested",
    1
);
scenario_test!(
    native_search_uses_the_controller_authorized_proxy_and_returns_evidence,
    "native_search_authorized",
    1
);
scenario_test!(
    native_search_works_through_a_custom_named_proxy_provider,
    "native_search_custom_provider",
    1
);
scenario_test!(
    routing_preflight_cannot_use_the_jobs_native_search_grant,
    "native_search_routing",
    1
);
// A managed (Instafy AI) run the controller granted search searches like a person's own ChatGPT
// login, and its routing step never does.
scenario_test!(
    native_search_on_a_managed_run_uses_the_controller_grant,
    "native_search_managed",
    1
);
scenario_test!(
    routing_preflight_cannot_use_a_managed_runs_native_search_grant,
    "native_search_managed_routing",
    1
);
// An Instafy AI message runs at most two web searches: a call is sent only the queries left, and
// one with none left does not run and reads a plain line instead. The turn reports what the two
// cost for the controller to charge.
scenario_test!(
    a_managed_runs_message_keeps_to_its_two_web_searches,
    "native_search_managed_allowance",
    1
);
// The pass that only recovers a turn's missing answer runs with `disable_native_web_search`, as
// `finalization_codex_run_options` sets it: nothing of its run reaches the chat, so it never
// searches, whatever the job's grant.
scenario_test!(
    the_finalization_pass_cannot_use_a_managed_runs_native_search_grant,
    "native_search_managed_finalization",
    1
);
scenario_test!(
    personal_browser_cannot_use_the_jobs_native_search_grant,
    "personal_browser_native_search",
    1
);
// The Personal Browser bearer must never reach an ambient proxy (HTTP_PROXY, ALL_PROXY, ...).
scenario_test!(
    personal_browser_turn_bypasses_an_ambient_proxy_for_loopback,
    "personal_browser_behind_proxy",
    1
);
scenario_test!(
    personal_browser_turn_is_refused_when_a_proxy_would_see_its_bearer,
    "personal_browser_proxied",
    0
);
scenario_test!(terminal_400_is_not_retried, "terminal_400", 1);
scenario_test!(terminal_401_is_not_retried, "terminal_401", 1);
scenario_test!(terminal_402_is_not_retried, "terminal_402", 1);
scenario_test!(terminal_403_is_not_retried, "terminal_403", 1);
scenario_test!(terminal_424_is_not_retried, "terminal_424", 1);
scenario_test!(
    unreachable_proxy_fails_fast_with_the_connection_error,
    "proxy_unreachable",
    0
);
scenario_test!(cancellation_does_not_restart_the_run, "cancel", 1);
scenario_test!(timeout_does_not_restart_the_run, "timeout", 1);
scenario_test!(
    timeout_cancels_scheduled_rate_limit_retry_without_restarting,
    "timeout_during_429_wait",
    1
);
scenario_test!(
    completed_tool_is_not_replayed_after_stream_failure,
    "tool_once",
    3
);
scenario_test!(routing_failure_does_not_start_main_fallback, "routing", 2);
scenario_test!(
    ambient_decline_does_not_retry_for_routed_work_requirements,
    "ambient_decline",
    2
);
// Nov 18: "hello" in a one-on-one chat got the reply "NO_RESPONSE". A turn the controller did not
// dispatch as an evaluation needs an answer: its decline gets one retry, told to answer, and a
// second decline fails the turn, so the word is never the reply.
scenario_test!(
    a_direct_turn_that_declines_is_retried_and_answers,
    "direct_decline",
    3
);
scenario_test!(
    a_direct_turn_that_declines_twice_fails_without_the_word,
    "direct_decline_twice",
    3
);
// Oct 18: a skill-setup follow-up the routing preflight read as a file write
// was answered with a step for the person, retried, then failed with the
// answer hidden. It now finishes with that answer on its first attempt.
scenario_test!(
    skill_setup_follow_up_answer_stands_without_the_preflight_write_guess,
    "skill_setup_write_guess",
    2
);
// The same request, verdict and answer outside a skill setup: the answer, a
// question for the person, gets its one recovery pass, which asks the same,
// and then stands, with the runtime's "Nothing was changed." under it.
scenario_test!(
    chat_answer_without_a_file_change_stands_after_its_recovery_pass,
    "chat_write_guess",
    3
);
// Oct 28: a turn read as a required change could verify nothing, built
// nothing and said why. Its recovery pass, for the observation it skipped,
// runs it and says the same, and that reply stands, with the runtime's
// "Nothing was changed." under it: the turn does not fail.
scenario_test!(
    blocked_write_turn_reply_stands_after_its_recovery_pass,
    "chat_write_blocked",
    4
);
// A lookup of earlier chats stays required: the same reply, from a turn that was also to make
// one and made none, gets its one recovery pass, which asks for the lookup, and the turn fails
// when that pass makes none either.
scenario_test!(
    blocked_write_turn_that_skipped_a_lookup_still_gets_its_recovery_pass,
    "chat_write_blocked_lookup",
    4
);
// A reply that claims a file it never wrote is still caught: one recovery
// pass, then the turn fails.
scenario_test!(
    reply_claiming_an_unwritten_file_still_fails,
    "chat_write_claimed_files",
    3
);
// A reply that lists only a hook its command set up under `.git` claims nothing
// that is missing: the runtime leaves the file out of the turn's files, and the
// turn is not run again for it.
scenario_test!(
    a_hook_a_command_set_up_is_no_unwritten_file,
    "chat_write_hook_setup",
    3
);
// The same reply after a command that set up nothing, with another hook there
// from before the turn, claims one that is nowhere: the runtime writes none for
// it, so the turn gets its one recovery pass, and the reply stands once that
// pass's command has set the hook up.
scenario_test!(
    a_hook_only_a_reply_gives_is_unwritten_until_a_command_sets_it_up,
    "chat_write_hook_claimed_first",
    5
);
// A hook the first attempt set up is still the turn's change after a recovery
// pass that only looks at it: nothing under its reply says nothing was changed.
scenario_test!(
    a_hook_the_first_attempt_set_up_counts_after_its_recovery_pass,
    "chat_write_hook_looked_at",
    5
);
// The same, but the recovery pass stops with no reply of its own. Nothing answers
// the person, so the turn fails.
scenario_test!(
    a_hook_the_first_attempt_set_up_is_no_answer_by_itself,
    "chat_write_hook_no_reply",
    4
);
// A reply gives the text of a file, moves another to a hook, and runs no command. The
// runtime writes the file, never the hook, keeps the other as it was, and says so
// under the reply.
scenario_test!(
    a_hook_only_a_reply_gives_beside_a_file_is_said_not_to_be_there,
    "chat_write_file_and_hook",
    2
);
// A first reply that only moves the file to the hook: nothing of that can be carried
// out, so the turn gets its recovery pass. Where that pass only moves another one, its
// reply stands all the same, as the lines under it name the files of both.
scenario_test!(
    a_file_only_a_reply_moves_to_a_hook_stays_and_the_turn_runs_again,
    "chat_write_file_and_hook_again",
    3
);
// A command changes a file by the name of a link to it. The reply's own text for
// that name does not take the link's place.
#[cfg(unix)]
scenario_test!(
    a_link_a_command_wrote_through_stays,
    "chat_write_through_a_link",
    3
);
// A plain reply that says the page was built, on a turn that wrote nothing and
// listed no file, gets its one recovery pass, and then stands with the
// runtime's "Nothing was changed." under it, so it reads as what happened.
scenario_test!(
    reply_promising_a_change_it_did_not_make_reads_nothing_was_changed,
    "chat_write_unmade_change",
    3
);
// Nov 9: "Add a weight column to the laptop comparison." The column was already there, and the
// reply and its one recovery pass both said so, without a line the runtime looked for: the turn
// failed with "Try again". The reply that changed nothing is the turn's answer, after its one
// recovery pass, with the runtime's "Nothing was changed." under it.
scenario_test!(
    a_reply_that_finds_the_change_already_made_is_the_answer,
    "chat_write_already_there",
    3
);
// The same request, whose first reply only says the change is coming, and whose recovery pass
// stops at its reasoning or at a progress note, with no reply of its own: nothing answers the
// person, so the turn fails, as before a reply that changed nothing could stand. Neither the
// promise, nor the reasoning or the note, becomes the turn's answer.
scenario_test!(
    a_recovery_pass_that_stops_at_its_reasoning_still_fails,
    "chat_write_no_reply_reasoning",
    3
);
scenario_test!(
    a_recovery_pass_that_stops_at_a_progress_note_still_fails,
    "chat_write_no_reply_progress_note",
    3
);
// Oct 28: a skill pack's command built a site folder on a turn read as needing
// no change; the folder was saved, but the turn listed no file.
scenario_test!(
    files_a_command_wrote_are_listed_on_a_turn_read_as_needing_no_change,
    "tool_write_on_no_change_turn",
    3
);
scenario_test!(
    turn_completed_reports_each_turn_of_a_resumed_thread,
    "per_turn_usage",
    7
);
scenario_test!(
    cold_resume_waits_for_the_previous_writer_instead_of_replacing_the_thread,
    "resume_waits_for_writer",
    2
);
scenario_test!(
    recovery_retry_usage_rows_carry_their_attempt,
    "retry_usage",
    3
);
scenario_test!(direct_job_reports_routing_and_main_usage, "direct_usage", 2);
scenario_test!(
    missing_final_reports_each_phase_without_deduplicating_equal_usage,
    "finalization_usage",
    4
);
scenario_test!(
    failed_recovery_preserves_earlier_usage_and_unknown_failed_call,
    "failed_recovery_usage",
    3
);
// A turn's model capped its reads at 800 to 3,000 tokens, and Codex cut out their middle: the
// dates on a status page, a later page's passages, a skill's rules (local tests, Nov 25). A read
// that outlasted its 10 s yield time came back in a poll at the poll's cap. The runtime raises the
// cap and the yield time on a command, or a code cell, that reads a page, a skill or `AGENTS.md`.
scenario_test!(
    a_capped_read_of_pages_or_skills_comes_back_whole_and_an_ordinary_command_keeps_its_cap,
    "whole_reads",
    6
);

/// The real Shared Browser MCP entry point records its process group before it serves, and only
/// when it leads that group, so the runtime can prove it gone before releasing the browser.
#[cfg(unix)]
#[test]
fn shared_browser_mcp_records_its_own_process_group_before_serving() -> Result<()> {
    use std::os::unix::process::CommandExt;
    let registry = tempfile::tempdir()?;
    let launch = |own_group: bool| -> Result<(u32, std::process::Output)> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_runtime-agent"));
        command
            .arg("shared-browser-mcp")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("INSTAFY_ENABLE_BROWSER_SESSION", "1")
            .env(
                runtime_agent::mcp_process_groups::REGISTRY_ENV,
                registry.path(),
            )
            // Closed stdin ends the MCP session right after start-up.
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        if own_group {
            // How Codex launches every MCP server.
            command.process_group(0);
        }
        let child = command.spawn()?;
        let pid = child.id();
        Ok((pid, child.wait_with_output()?))
    };

    let (pid, output) = launch(false)?;
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("must lead its own process group"),
        "{stderr}"
    );
    assert!(!registry.path().join(pid.to_string()).exists());

    let (pid, output) = launch(true)?;
    assert!(
        registry.path().join(pid.to_string()).is_file(),
        "the MCP did not record group {pid}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

fn authorized_native_search(scenario: &str) -> bool {
    matches!(
        scenario,
        "native_search_authorized"
            | "native_search_custom_provider"
            | "native_search_managed"
            | "native_search_managed_allowance"
    )
}

fn has_native_search_grant(scenario: &str) -> bool {
    matches!(
        scenario,
        "native_search_authorized"
            | "native_search_custom_provider"
            | "native_search_routing"
            | "native_search_managed"
            | "native_search_managed_allowance"
            | "native_search_managed_routing"
            | "native_search_managed_finalization"
            | "personal_browser_native_search"
    )
}

/// A managed (Instafy AI) run's grant: on a run, with no credential of its own.
fn managed_native_search_grant(scenario: &str) -> bool {
    matches!(
        scenario,
        "native_search_managed"
            | "native_search_managed_allowance"
            | "native_search_managed_routing"
            | "native_search_managed_finalization"
    )
}

// An inert controller grant used only against this test's loopback model endpoint. The proxy's
// signature and stored-credential checks have their own tests; this proves runtime wiring. A
// managed run's grant names no credential, as the controller mints it for Instafy AI.
fn native_search_job_auth(
    managed: bool,
) -> Result<(
    Arc<runtime_agent::job_proxy_auth::JobProxyAuth>,
    runtime_agent::job_proxy_auth::JobProxyAuthGuard,
)> {
    use runtime_agent::controller::{ControllerClient, LeaseJob};
    let config = runtime_agent::config::Config::from_env()?;
    let registration = local_registration(config.controller_base_url.clone());
    let mut job: LeaseJob = serde_json::from_value(json!({
        "id": Uuid::new_v4(), "project_id": config.project_id,
        "run_id": Uuid::new_v4(),
        "credential_id": if managed { None } else { Some(Uuid::new_v4()) },
        "lease_attempts": 1
    }))?;
    let expires = chrono::Utc::now() + chrono::Duration::minutes(30);
    let claims = json!({
        "aud": "proxy", "iss": "runtime-controller",
        "sub": format!("proxy:{}:{}", config.project_id, registration.runtime_id),
        "project_id": config.project_id, "runtime_id": registration.runtime_id,
        "job_id": job.id, "run_id": job.run_id, "credential_id": job.credential_id,
        "lease_attempt": 1, "native_web_search": true, "exp": expires.timestamp()
    });
    job.proxy = Some(runtime_contracts::ProxyEnvelopePayload {
        url: std::env::var("OPENAI_BASE_URL")?,
        token: format!(
            "e30.{}.inert-test-signature",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?)
        ),
        expires_at: Some(expires.to_rfc3339()),
    });
    Ok(runtime_agent::job_proxy_auth::JobProxyAuth::new(
        Arc::new(ControllerClient::new(&config)?),
        &registration,
        &job,
        None,
    )?)
}

fn local_registration(origin: reqwest::Url) -> runtime_agent::controller::Registration {
    runtime_agent::controller::Registration {
        runtime_id: Uuid::new_v4(),
        agent_token: "inert-local-agent-token".into(),
        runtime_token: None,
        lease_url: origin.clone(),
        heartbeat_url: origin,
        stop_url: None,
        lease_id: None,
        proxy: None,
        lease_scope: None,
        tenant_projects: Vec::new(),
        workspace_manifest: None,
        parent_lease_id: None,
        agent_token_scopes: Vec::new(),
        agent_token_issued_at: None,
        agent_token_expires_at: None,
        agent_token_ttl: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "Child entrypoint; outer tests supply an isolated environment and loopback proxy"]
async fn isolated_retry_child() -> Result<()> {
    let scenario = std::env::var(CHILD_MARKER).context("requires isolated parent harness")?;
    let home = std::env::var("HOME")?;
    let codex_home = std::env::var("CODEX_HOME")?;
    assert!(Path::new(&codex_home).starts_with(&home));
    assert_eq!(
        fs::read_to_string(Path::new(&codex_home).join("auth.json"))?,
        json!({"OPENAI_API_KEY":API_KEY}).to_string()
    );
    let workspace = std::env::var("INSTAFY_RETRY_TEST_WORKSPACE")?;
    if matches!(
        scenario.as_str(),
        "routing"
            | "ambient_decline"
            | "direct_decline"
            | "direct_decline_twice"
            | "retry_usage"
            | "direct_usage"
            | "finalization_usage"
            | "failed_recovery_usage"
            | "skill_setup_write_guess"
            | "chat_write_guess"
            | "chat_write_blocked"
            | "chat_write_blocked_lookup"
            | "chat_write_claimed_files"
            | "chat_write_hook_setup"
            | "chat_write_hook_claimed_first"
            | "chat_write_hook_looked_at"
            | "chat_write_hook_no_reply"
            | "chat_write_file_and_hook"
            | "chat_write_file_and_hook_again"
            | "chat_write_through_a_link"
            | "chat_write_unmade_change"
            | "chat_write_already_there"
            | "chat_write_no_reply_reasoning"
            | "chat_write_no_reply_progress_note"
            | "tool_write_on_no_change_turn"
    ) {
        return run_routing_job(&scenario).await;
    }
    let client = CodexClient::new(CodexConfig {
        workspace_dir: workspace.clone().into(),
    });
    if scenario == "per_turn_usage" {
        return run_per_turn_usage_jobs(&client).await;
    }
    if scenario == "resume_waits_for_writer" {
        return run_resume_after_writer_release(&client).await;
    }
    if scenario == "browser_run_starts_over" {
        return run_that_starts_over(&client).await;
    }
    let personal_browser = scenario.starts_with("personal_browser_");
    let native_grant = if has_native_search_grant(&scenario) {
        Some(native_search_job_auth(managed_native_search_grant(
            &scenario,
        ))?)
    } else {
        None
    };
    let cancel = JobCancelSignal::new();
    let cancel_on_request = scenario == "cancel";
    let signal = cancel.clone();
    let request_ready = PathBuf::from(std::env::var("INSTAFY_RETRY_TEST_REQUEST_READY")?);
    let canceller = cancel_on_request.then(|| {
        tokio::spawn(async move {
            // Cancel only after the server observes inference, avoiding startup races.
            while !request_ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            signal.cancel();
        })
    });
    let started = Instant::now();
    let task_usage = TaskUsage::default();
    let allowance = (scenario == "native_search_managed_allowance")
        .then(|| Arc::new(runtime_agent::managed_web_search::ManagedWebSearch::new(2)));
    let mut retry_started = None;
    let mut observe_retry = |event: &Value| -> Result<()> {
        if event["type"] == "stream.retry" {
            assert!(retry_started.is_none(), "more than one retry scheduled");
            assert!(
                event["message"].as_str().is_some_and(|message| message
                    .contains(&format!("Please try again in {LONG_RETRY_WAIT_SECONDS}s."))),
                "expected the long rate-limit wait: {event}"
            );
            retry_started = Some(Instant::now());
        }
        Ok(())
    };
    let result = client
        .execute_with_options(
            "Run the supplied local diagnostic and finish with its result.",
            if scenario == "timeout_during_429_wait" {
                Some(&mut observe_retry)
            } else {
                None
            },
            CodexRunOptions {
                proxy_auth: native_grant.as_ref().map(|(auth, _guard)| auth.clone()),
                final_output_schema: if matches!(
                    scenario.as_str(),
                    "native_search_routing" | "native_search_managed_routing"
                ) {
                    runtime_agent::codex::CodexFinalOutputSchema::RoutingPreflight
                } else {
                    Default::default()
                },
                disable_native_web_search: scenario == "native_search_managed_finalization",
                // Its message's allowance, as the job processor gives a managed run's turn.
                managed_web_search: allowance.clone(),
                disable_final_output_json_schema: true,
                allow_plain_text_final_fallback: true,
                suppress_contextual_instructions: true,
                cancel_signal: Some(cancel),
                // A browser session keeps Codex's default retries and the runtime's own
                // stream-error cap instead of the bounded proxy policy.
                expect_browser_session: scenario.starts_with("browser_step_429s")
                    || personal_browser,
                personal_browser,
                // Ordinary reply-only research may search without a shell; routing may not.
                disable_shell_tool: personal_browser || has_native_search_grant(&scenario),
                // The first request must require a tool; once the tool runs, the next may not.
                require_first_tool_call: scenario == "tool_once",
                usage_observer: Some(task_usage.call(UsagePhase::Main)),
                ..Default::default()
            },
        )
        .await;
    if let Some(task) = canceller {
        task.abort();
    }
    // These are root-turn receipts, not HTTP-attempt bills. The two requests in a
    // streamed 429 recovery remain one turn; a raw 429 has no reported count.
    if matches!(
        scenario.as_str(),
        "http_429"
            | "transient_429_sse"
            | "incomplete_max_output_tokens"
            | "incomplete_content_filter"
            | "tool_once"
    ) {
        let artifact = task_usage.artifact().context("root usage receipt")?;
        let calls = usage_calls(std::slice::from_ref(&artifact));
        assert_eq!(calls.len(), 1, "{calls:?}");
        let (status, outcome) = match scenario.as_str() {
            "http_429" => ("unknown", "error"),
            "tool_once" => ("partial", "error"),
            _ => ("reported", "success"),
        };
        assert_eq!(calls[0]["phase"], "main");
        assert_eq!(calls[0]["usageStatus"], status, "{calls:?}");
        assert_eq!(calls[0]["outcome"], outcome, "{calls:?}");
        if status == "unknown" {
            assert!(calls[0].get("usage").is_none(), "{calls:?}");
        } else {
            assert_eq!(calls[0]["usage"]["input_tokens"], 10, "{calls:?}");
            assert_eq!(calls[0]["usage"]["output_tokens"], 5, "{calls:?}");
        }
    }
    if let Some(reason) = scenario
        .strip_prefix("incomplete_")
        .filter(|reason| *reason != "after_tool_call")
    {
        // The turn ends normally, its final answer the text that arrived and then the proxy's
        // notice, and reports its usage as any completed turn does, so the controller reconciles
        // it on its tokens.
        let output = result.context("a cut-short answer must end the turn normally")?;
        let answer = format!("{PARTIAL_TEXT}\n\n{}", cut_short_notice(reason));
        assert_eq!(output.final_json["summary"], answer);
        let agent_messages = output
            .events
            .iter()
            .filter(|event| {
                event["type"] == "item.completed" && event["item"]["type"] == "agent_message"
            })
            .filter_map(|event| event["item"]["text"].as_str())
            .collect::<Vec<_>>();
        assert!(
            !agent_messages.is_empty() && agent_messages.iter().all(|text| *text == answer),
            "one answer, the text that arrived and then the notice: {agent_messages:?}"
        );
        let completed = output
            .events
            .iter()
            .filter(|event| event["type"] == "turn.completed")
            .collect::<Vec<_>>();
        assert_eq!(completed.len(), 1, "{completed:?}");
        assert_eq!(completed[0]["usageScope"], "turn", "{completed:?}");
        assert_eq!(completed[0]["usage"]["input_tokens"], 10, "{completed:?}");
        assert_eq!(completed[0]["usage"]["output_tokens"], 5, "{completed:?}");
        // Keep the process alive beyond Codex's initial stream-retry backoff: nothing may be
        // sent again after the turn ended.
        tokio::time::sleep(Duration::from_millis(1200)).await;
    } else if matches!(
        scenario.as_str(),
        "transient"
            | "transient_429_sse"
            | "browser_step_429s_sse"
            | "incomplete_after_tool_call"
            | "personal_browser_tools"
            | "personal_browser_behind_proxy"
            | "personal_browser_mac_window"
            | "personal_browser_denial"
            | "web_search_requested"
            | "native_search_authorized"
            | "native_search_custom_provider"
            | "native_search_routing"
            | "native_search_managed"
            | "native_search_managed_allowance"
            | "native_search_managed_routing"
            | "native_search_managed_finalization"
            | "personal_browser_native_search"
            | "whole_reads"
    ) {
        let output = result?;
        assert_eq!(output.final_json["summary"], FINAL_TEXT);
        assert_eq!(
            output.personal_browser_denied,
            scenario == "personal_browser_denial"
        );
        // What the message's two searches cost, as the bridge reported it, for the third that
        // did not run nothing: the allowance holds it for the job's completion, which reports
        // it to the controller (`ai/web-search-usage`). The turn's own events carry none of it.
        let searched = allowance.is_some()
            && output
                .events
                .iter()
                .any(|event| event["item"]["type"] == "web_search");
        assert_eq!(
            allowance
                .as_ref()
                .and_then(|allowance| allowance.take_unreported())
                .map(|cost| (
                    cost.searches,
                    cost.input_tokens,
                    cost.cached_input_tokens,
                    cost.output_tokens
                )),
            searched.then_some((2, 2000, 0, 20)),
            "{scenario}"
        );
        assert!(
            output
                .events
                .iter()
                .all(|event| event.get("webSearch").is_none()),
            "{scenario}"
        );
        // The room's search steps (a search that ended with words), for the parent to hold
        // against the searches the proxy saw.
        let steps = output
            .events
            .iter()
            .filter(|event| {
                event["type"] == "item.completed"
                    && event["item"]["type"] == "web_search"
                    && event["item"].get("query").is_some()
            })
            .map(|event| event["item"].clone())
            .collect::<Vec<_>>();
        fs::write(
            Path::new(&workspace).join(SEARCH_STEPS_FILE),
            serde_json::to_vec(&steps)?,
        )?;
    } else {
        let error = result.expect_err("scripted failure must remain an error");
        let message = format!("{error:#}").to_ascii_lowercase();
        if scenario == "persistent_429_sse" {
            // The final error must still say it was a rate limit so it can be classified.
            assert!(message.contains("429"), "{message}");
            assert!(message.contains("rate limit was reached"), "{message}");
        }
        if scenario == "http_429" {
            // Codex names the status it stopped on, in the words the Studio classifies as a
            // rate limit.
            assert!(
                message.contains("exceeded retry limit, last status: 429"),
                "{message}"
            );
        }
        if scenario == "usage_limit_429" {
            assert!(message.contains("usage limit"), "{message}");
        }
        if scenario == "personal_browser_proxied" {
            assert!(
                message.contains("refusing the personal browser turn"),
                "{message}"
            );
            assert!(message.contains("no_proxy"), "{message}");
            assert!(!message.contains(PERSONAL_BROWSER_TOKEN), "{message}");
        }
        if scenario == "cancel" {
            assert!(message.contains("lease lost"), "{message}");
        }
        if scenario == "proxy_unreachable" {
            // The bounded budget (one stream retry), not the 20 s run timeout, ends the run.
            assert!(!message.contains("timed out"), "{message}");
            assert!(message.contains("error sending request"), "{message}");
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "an unreachable proxy held the run for {:?}: {message}",
                started.elapsed()
            );
        }
        if matches!(scenario.as_str(), "timeout" | "timeout_during_429_wait") {
            assert!(message.contains("timed out"), "{message}");
        }
        if scenario == "timeout_during_429_wait" {
            let retry_started = retry_started.context("Codex must schedule the rate-limit wait")?;
            let wait = Duration::from_secs(LONG_RETRY_WAIT_SECONDS);
            assert!(
                retry_started.elapsed() < wait,
                "the run deadline must end the run before the retry is due"
            );
            // Keep the child and mock alive past the scheduled retry. The parent's exact
            // request count then detects an orphan retry or an outer whole-run replay.
            tokio::time::sleep_until((retry_started + wait + Duration::from_millis(250)).into())
                .await;
        }
        if scenario.starts_with("terminal_") || scenario == "cancel" {
            // Keep the process alive beyond Codex's initial stream-retry backoff:
            // returning an error must not leave a scheduled request running behind it.
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    }
    Ok(())
}

/// A run whose first attempt's stream keeps dropping starts over, and its caller reads so before
/// anything of the next attempt: the dropped one ends with its retry notices alone, with no error
/// of its own to tell them apart by.
async fn run_that_starts_over(client: &CodexClient) -> Result<()> {
    let mut read = Vec::new();
    let mut on_event = |event: &Value| -> Result<()> {
        read.push(event["type"].as_str().unwrap_or_default().to_string());
        Ok(())
    };
    let output = client
        .execute_with_options(
            "Run the supplied local diagnostic and finish with its result.",
            Some(&mut on_event),
            CodexRunOptions {
                expect_browser_session: true,
                disable_final_output_json_schema: true,
                allow_plain_text_final_fallback: true,
                suppress_contextual_instructions: true,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(output.final_json["summary"], FINAL_TEXT);
    let attempts = read
        .split(|kind| kind == "runtime.run_starts_over")
        .collect::<Vec<_>>();
    assert_eq!(attempts.len(), 2, "{read:?}");
    assert_eq!(attempts[0], ["stream.retry", "stream.retry"], "{read:?}");
    assert!(
        attempts[1].iter().any(|kind| kind == "item.completed"),
        "{read:?}"
    );
    // The run's own events are the last attempt's alone.
    let kept = output
        .events
        .iter()
        .map(|event| event["type"].as_str().unwrap_or_default())
        .collect::<Vec<_>>();
    assert_eq!(kept, attempts[1], "{read:?}");
    Ok(())
}

/// Runs five jobs on one persisted thread. Each job builds a fresh thread manager, so the
/// later ones resume the thread from the rollout, restoring Codex's running total.
async fn run_per_turn_usage_jobs(client: &CodexClient) -> Result<()> {
    let mut provider_conversation_state = None;
    let mut reported = Vec::new();
    for index in 0..5 {
        let task_usage = TaskUsage::default();
        let output = client
            .execute_with_options(
                "Run the supplied local diagnostic and finish with its result.",
                None,
                CodexRunOptions {
                    disable_final_output_json_schema: true,
                    allow_plain_text_final_fallback: true,
                    suppress_contextual_instructions: true,
                    persist_conversation_thread: true,
                    provider_conversation_state: provider_conversation_state.take(),
                    usage_observer: Some(task_usage.call(UsagePhase::Main)),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(output.final_json["summary"], FINAL_TEXT);
        let artifact = task_usage
            .artifact()
            .context("resumed turn usage receipt")?;
        let calls = usage_calls(std::slice::from_ref(&artifact));
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["outcome"], "success");
        if index == 3 {
            assert_eq!(calls[0]["usageStatus"], "unknown");
            assert!(calls[0].get("usage").is_none());
        } else {
            // A completed but unmeasured response makes this turn partial even when another
            // response supplied a count. Restored totals must not conceal either omission.
            assert_eq!(
                calls[0]["usageStatus"],
                if matches!(index, 1 | 4) {
                    "partial"
                } else {
                    "reported"
                }
            );
            assert_eq!(calls[0]["usage"]["input_tokens"], 50_000);
            assert_eq!(calls[0]["usage"]["cached_input_tokens"], 45_000);
            assert_eq!(calls[0]["usage"]["output_tokens"], 1_000);
            assert_eq!(calls[0]["usage"]["reasoning_output_tokens"], 250);
        }
        let state = output
            .provider_conversation_state
            .context("a persisted thread returns its state")?;
        // The next job resumes this thread from its rollout at once, as a queued follow-up does.
        assert!(
            thread_writer_lock(&state)?.is_some(),
            "job {} returned before its kept thread released the writer",
            index + 1
        );
        let completed: Vec<&Value> = output
            .events
            .iter()
            .filter(|event| event["type"] == "turn.completed")
            .collect();
        assert_eq!(completed.len(), 1, "{completed:?}");
        reported.push(json!({
            "restoredFrom": state["defaultThreadRestoreSource"],
            "hasUsage": completed[0].get("usage").is_some(),
            "usageScope": completed[0]["usageScope"],
            "input": completed[0]["usage"]["input_tokens"],
            "cached": completed[0]["usage"]["cached_input_tokens"],
            "output": completed[0]["usage"]["output_tokens"],
            "threadInput": completed[0]["threadTotalUsage"]["input_tokens"],
        }));
        provider_conversation_state = Some(state);
    }
    let turn = |restored_from: &str, thread_input: u64| {
        json!({"restoredFrom":restored_from, "hasUsage":true, "usageScope":"turn",
            "input":50_000, "cached":45_000, "output":1_000, "threadInput":thread_input})
    };
    // A turn that reported no usage has no `usage`, which the controller reads as none
    // reported and keeps the flat reserve. A zero would refund it.
    let unreported = json!({"restoredFrom":"rollout", "hasUsage":false, "usageScope":null,
        "input":null, "cached":null, "output":null, "threadInput":150_000});
    assert_eq!(
        reported,
        [
            turn("new", 50_000),
            turn("rollout", 100_000),
            turn("rollout", 150_000),
            unreported,
            turn("rollout", 200_000)
        ]
    );
    Ok(())
}

/// Takes the writer lock Codex holds for the state's default thread while it writes the
/// rollout, or returns `None` while another writer still holds it.
fn thread_writer_lock(state: &Value) -> Result<Option<fs::File>> {
    let thread_id = state["defaultThreadId"]
        .as_str()
        .context("a persisted thread names its id")?;
    let locks = Path::new(&std::env::var("CODEX_HOME")?).join("thread-writer-locks");
    fs::create_dir_all(&locks)?;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(locks.join(format!("{thread_id}.lock")))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Raises its flag when the runtime logs that a rollout restore found the thread's writer held
/// and will retry, so the cold-resume scenario can prove the retry ran.
struct WriterRetryObserver(Arc<std::sync::atomic::AtomicBool>);

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for WriterRetryObserver {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        struct Message(bool);
        impl tracing::field::Visit for Message {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "message" {
                    self.0 |= format!("{value:?}").contains("still has an active writer");
                }
            }
        }
        let mut message = Message(false);
        event.record(&mut message);
        if message.0 {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

/// A follow-up job can start while an earlier run of the conversation still owns the thread,
/// for example one whose shutdown overran its bound. It must resume that same thread once the
/// writer is released rather than start an empty one.
async fn run_resume_after_writer_release(client: &CodexClient) -> Result<()> {
    use tracing_subscriber::layer::SubscriberExt;
    let retried = Arc::new(std::sync::atomic::AtomicBool::new(false));
    tracing::subscriber::set_global_default(
        tracing_subscriber::registry().with(WriterRetryObserver(Arc::clone(&retried))),
    )
    .context("the isolated child installs the only tracing subscriber")?;
    let run = |state: Option<Value>| {
        client.execute_with_options(
            "Run the supplied local diagnostic and finish with its result.",
            None,
            CodexRunOptions {
                disable_final_output_json_schema: true,
                allow_plain_text_final_fallback: true,
                suppress_contextual_instructions: true,
                persist_conversation_thread: true,
                provider_conversation_state: state,
                ..Default::default()
            },
        )
    };
    let saved = run(None)
        .await?
        .provider_conversation_state
        .context("a persisted thread returns its state")?;
    assert_eq!(saved["defaultThreadRestoreSource"], "new");
    let held = thread_writer_lock(&saved)?.context("the first job released its writer")?;
    // Held until the runtime has been refused the thread and is waiting for its writer. The
    // fallback bound only keeps a broken run from hanging; the assertion below then fails.
    let retried_while_held = Arc::clone(&retried);
    let release = std::thread::spawn(move || {
        let give_up = Instant::now() + Duration::from_secs(10);
        while !retried_while_held.load(std::sync::atomic::Ordering::SeqCst)
            && Instant::now() < give_up
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        drop(held);
    });
    let output = run(Some(saved.clone())).await?;
    release.join().expect("writer release thread");
    assert!(
        retried.load(std::sync::atomic::Ordering::SeqCst),
        "the resume never met the held writer"
    );
    assert_eq!(output.final_json["summary"], FINAL_TEXT);
    let restored = output
        .provider_conversation_state
        .context("a resumed thread returns its state")?;
    assert_eq!(restored["defaultThreadRestoreSource"], "rollout");
    assert_eq!(restored["defaultThreadId"], saved["defaultThreadId"]);
    assert_eq!(restored["defaultThreadRestoreFailed"], false);
    Ok(())
}

async fn run_routing_job(scenario: &str) -> Result<()> {
    use runtime_agent::config::Config;
    use runtime_agent::controller::LeaseJob;
    use runtime_agent::jobs::{JobMessage, JobProcessor, JobProgress};
    use std::sync::atomic::AtomicBool;
    let config = Arc::new(Config::from_env()?);
    let origin = config.controller_base_url.clone();
    let registration = local_registration(origin);
    let mut payload = json!({"prompt_text":"What is 3 plus 4?", "metadata":{}});
    if scenario == "ambient_decline" {
        payload = json!({
            "prompt_text":"Morgan, please update the project file later; I will coordinate with you.",
            "conversation_history":[{"role":"user", "content":"Earlier human context for the local decline fixture."}],
            "metadata":{"agent":{"handle":"fixture-agent", "displayName":"Fixture Agent"},
                "groupParticipation":{"decision":"agent_evaluation", "reason":"skill_mode_ambient", "enforcedBy":"runtime-controller"}}
        });
    }
    // A one-on-one chat's message as the controller dispatches it: Octo answers it.
    if scenario.starts_with("direct_decline") {
        payload = json!({
            "prompt_text":"hello",
            "metadata":{"groupParticipation":{"decision":"respond",
                "reason":"single_human_conversation", "domain":"direct", "participantCount":1,
                "confidence":100, "enforcedBy":"runtime-controller"}}
        });
    }
    // A chat message as the controller leases it: the Studio grants write
    // access and sends no file-change expectation of its own. Only the
    // conversation's opener differs between the two scenarios.
    let write_guess = matches!(scenario, "skill_setup_write_guess" | "chat_write_guess");
    if write_guess {
        let opener = if scenario == "skill_setup_write_guess" {
            SKILL_SETUP_OPENER
        } else {
            "Help me keep the books for my company."
        };
        payload = json!({
            "prompt_text":SET_IT_UP_REQUEST,
            "conversation_history":[
                {"role":"user", "content":opener},
                {"role":"assistant", "content":"FreeFinance needs a connection to this space first.",
                    "metadata":{"source":"agent", "provider":"codex-embedded"}}
            ],
            "metadata":{"writeIntent":true}
        });
    }
    let request = match scenario {
        "chat_write_blocked" | "chat_write_blocked_lookup" => Some(BLOCKED_REQUEST),
        "chat_write_claimed_files" => Some("Write the plan to notes/plan.md."),
        "chat_write_hook_setup"
        | "chat_write_hook_claimed_first"
        | "chat_write_hook_looked_at"
        | "chat_write_hook_no_reply" => Some("Set up a pre-commit hook."),
        "chat_write_file_and_hook" | "chat_write_file_and_hook_again" => {
            Some("Write the notes and set up a pre-commit hook.")
        }
        "chat_write_through_a_link" => Some("Write the notes."),
        "chat_write_unmade_change" => Some("Build the comparison page."),
        "chat_write_already_there"
        | "chat_write_no_reply_reasoning"
        | "chat_write_no_reply_progress_note" => Some(ALREADY_THERE_REQUEST),
        "tool_write_on_no_change_turn" => Some("Make me a trip map of Lisbon."),
        _ => None,
    };
    if let Some(request) = request {
        payload = json!({"prompt_text":request, "metadata":{"writeIntent":true}});
    }
    let job: LeaseJob = serde_json::from_value(json!({
        "id":Uuid::new_v4(), "intent":"feature", "project_id":config.project_id,
        "run_id":Uuid::new_v4(), "conversation_id":Uuid::new_v4(), "payload":payload
    }))?;
    let processor = JobProcessor::new(config);
    // The retry scenarios stream, so the retry's rows also take the streamed path.
    let (sender, mut progress_messages) = tokio::sync::mpsc::unbounded_channel();
    let progress =
        (scenario == "retry_usage" || scenario.starts_with("direct_decline")).then(|| {
            JobProgress {
                sender,
                status: Arc::new(AtomicBool::new(true)),
                reply_draft: None,
            }
        });
    // These scenarios commit to the workspace, as a chat turn does: only then
    // does a turn expected to change files retry without one, and only then
    // does a turn list the files it changed.
    let commits = write_guess || request.is_some();
    let result = processor
        .run_apply_job(&registration, &job, commits, progress, None, None)
        .await;
    // Count from completed artifacts and from failed-job artifacts through the same public
    // API. A later failure must not discard earlier completed calls or turn absent usage
    // into a zero. Content and credentials never belong in this diagnostic artifact.
    let artifacts = match &result {
        Ok(execution) => execution.artifacts.as_slice(),
        Err(error) => runtime_agent::jobs::extract_job_failure_artifacts(error)
            .context("failed job must retain its usage artifact")?,
    };
    let calls = usage_calls(artifacts);
    let phases: Vec<_> = calls.iter().map(|call| call["phase"].as_str()).collect();
    let expected_phases = match scenario {
        "routing" => vec![Some("routing")],
        "retry_usage"
        | "direct_decline"
        | "direct_decline_twice"
        | "failed_recovery_usage"
        | "chat_write_guess"
        | "chat_write_blocked"
        | "chat_write_blocked_lookup"
        | "chat_write_claimed_files"
        | "chat_write_hook_claimed_first"
        | "chat_write_hook_looked_at"
        | "chat_write_hook_no_reply"
        | "chat_write_file_and_hook_again"
        | "chat_write_unmade_change"
        | "chat_write_already_there"
        | "chat_write_no_reply_reasoning"
        | "chat_write_no_reply_progress_note" => {
            vec![Some("routing"), Some("main"), Some("recovery")]
        }
        "finalization_usage" => vec![
            Some("routing"),
            Some("main"),
            Some("recovery"),
            Some("finalization"),
        ],
        _ => vec![Some("routing"), Some("main")],
    };
    assert_eq!(phases, expected_phases, "{calls:?}");
    for (index, call) in calls.iter().enumerate() {
        let failed = scenario == "routing" || (scenario == "failed_recovery_usage" && index == 2);
        assert_eq!(
            call["usageStatus"],
            if failed { "unknown" } else { "reported" },
            "{calls:?}"
        );
        assert_eq!(
            call["outcome"],
            if failed { "error" } else { "success" },
            "{calls:?}"
        );
        if failed {
            assert!(call.get("usage").is_none(), "{calls:?}");
        }
    }
    if matches!(
        scenario,
        "retry_usage" | "finalization_usage" | "failed_recovery_usage"
    ) {
        assert_eq!(calls[0]["usage"]["input_tokens"], 10);
        assert_eq!(calls[1]["usage"]["input_tokens"], 30_000);
        assert_eq!(calls[1]["usage"]["cached_input_tokens"], 27_000);
        assert_eq!(calls[1]["usage"]["output_tokens"], 600);
        if scenario != "failed_recovery_usage" {
            for call in &calls[2..] {
                assert_eq!(call["usage"]["input_tokens"], 12_000);
                assert_eq!(call["usage"]["cached_input_tokens"], 10_000);
                assert_eq!(call["usage"]["output_tokens"], 400);
            }
        }
    }
    if scenario == "ambient_decline" {
        // Both independent phases reported the same count. Equality is not duplication.
        for call in calls {
            assert_eq!(call["usage"]["input_tokens"], 10);
            assert_eq!(call["usage"]["output_tokens"], 5);
        }
    }
    if scenario == "skill_setup_write_guess" {
        // The answer stands on the first attempt: no retry, no failure.
        let execution = result?;
        assert_eq!(execution.summary, SETUP_STEP_ANSWER);
        assert!(
            !execution
                .messages
                .iter()
                .chain(execution.final_messages.iter())
                .any(|message| message
                    .metadata
                    .as_ref()
                    .is_some_and(|metadata| metadata["kind"] == "codex_retry")),
            "a skill-setup follow-up must not be retried for the preflight's write guess"
        );
        // The preflight's record still shows how it read the request.
        assert!(
            execution.artifacts.iter().any(|artifact| {
                artifact["kind"] == "agent/routing-preflight"
                    && artifact["requiresWorkspaceFileChanges"] == true
            }),
            "the routing preflight artifact must record its write reading"
        );
        return Ok(());
    }
    // The lookup the turn was to make is still missing after its recovery pass.
    if scenario == "chat_write_blocked_lookup" {
        let error = match result {
            Ok(execution) => bail!(
                "{scenario}: the turn must fail without its lookup, but its reply stood: {}",
                execution.summary
            ),
            Err(error) => error,
        };
        let message = runtime_agent::jobs::extract_job_failure_message(&error)
            .map(str::to_owned)
            .unwrap_or_else(|| error.to_string());
        assert!(
            message.contains("the accepted execution evidence required by runtime routing"),
            "{scenario}: {message}"
        );
        return Ok(());
    }
    // A required change the turn did not make, after its one recovery pass (the
    // phases above): the reply is the turn's answer, whatever it says, with the
    // runtime's line under it, and the turn records that it stood. The turn
    // completes, so the person sees no failure and no Try again, and pays for
    // one turn: the recovery pass is not billed.
    if let Some(expected) = match scenario {
        "chat_write_guess" => Some(SETUP_STEP_ANSWER),
        "chat_write_blocked" => Some(BLOCKED_ANSWER),
        "chat_write_unmade_change" => Some(UNMADE_CHANGE_ANSWER),
        "chat_write_already_there" => Some(ALREADY_THERE_ANSWER),
        _ => None,
    } {
        let execution = match result {
            Ok(execution) => execution,
            Err(error) => {
                let message = runtime_agent::jobs::extract_job_failure_message(&error)
                    .map(str::to_owned)
                    .unwrap_or_else(|| error.to_string());
                bail!("{scenario}: the reply must stand, but the turn failed: {message}");
            }
        };
        assert_eq!(
            execution.summary,
            format!("{expected}\n\nNothing was changed.")
        );
        assert!(
            execution
                .artifacts
                .iter()
                .any(|artifact| artifact["kind"] == "codex/required-changes-not-made"),
            "{scenario}: the turn must record that its reply stood without the change"
        );
        return Ok(());
    }
    // A recovery pass with no reply of its own leaves nothing to answer with:
    // the turn fails, and neither the first reply's promise nor the pass's
    // reasoning or progress note stands as its answer.
    if matches!(
        scenario,
        "chat_write_no_reply_reasoning"
            | "chat_write_no_reply_progress_note"
            | "chat_write_hook_no_reply"
    ) {
        let error = match result {
            Ok(execution) => bail!(
                "{scenario}: a recovery pass with no reply must fail the turn, but this stood: {}",
                execution.summary
            ),
            Err(error) => error,
        };
        let message = runtime_agent::jobs::extract_job_failure_message(&error)
            .map(str::to_owned)
            .unwrap_or_else(|| error.to_string());
        let expected = if scenario == "chat_write_hook_no_reply" {
            "without returning a final assistant message"
        } else {
            "did not apply any workspace changes"
        };
        assert!(message.contains(expected), "{scenario}: {message}");
        return Ok(());
    }
    // A reply that claims a file it never wrote still fails the turn.
    if scenario == "chat_write_claimed_files" {
        let error = result.expect_err("a claimed file missing from disk fails the turn");
        let message = runtime_agent::jobs::extract_job_failure_message(&error)
            .map(str::to_owned)
            .unwrap_or_else(|| error.to_string());
        assert!(
            message.contains("reported file changes but no workspace files were written"),
            "{message}"
        );
        return Ok(());
    }
    // The hook is where the turn's command put it, as the reply says: that reply
    // stands, and the runtime adds no line of its own to it.
    if scenario.starts_with("chat_write_hook") {
        let execution = result?;
        assert_eq!(execution.summary, HOOK_SETUP_ANSWER);
        return Ok(());
    }
    if scenario.starts_with("chat_write_file_and_hook") {
        let lines = if scenario == "chat_write_file_and_hook" {
            "Not changed: .git/hooks/pre-commit (only a command can change files there).\n\n\
             Kept as before: pre-commit (so that nothing is lost)."
        } else {
            "Nothing was changed.\n\n\
             Not changed: .git/hooks/pre-push, .git/hooks/pre-commit (only a command can change \
             files there).\n\nKept as before: pre-push, pre-commit (so that nothing is lost)."
        };
        assert_eq!(result?.summary, format!("{HOOK_SETUP_ANSWER}\n\n{lines}"));
        return Ok(());
    }
    if scenario == "chat_write_through_a_link" {
        assert_eq!(result?.summary, FINAL_TEXT);
        return Ok(());
    }
    // The files a command wrote are the turn's, though no change was expected.
    if scenario == "tool_write_on_no_change_turn" {
        let execution = result?;
        assert_eq!(execution.summary, FINAL_TEXT);
        let listed: Vec<&str> = execution
            .artifacts
            .iter()
            .filter(|artifact| artifact["kind"] == "apply/files")
            .flat_map(|artifact| artifact["files"].as_array().into_iter().flatten())
            .filter_map(|file| file["workspacePath"].as_str())
            .collect();
        for path in ["trip-map/index.html", "trip-map/data/sights.geojson"] {
            assert!(
                listed.contains(&path),
                "the turn must list {path} its command wrote; listed {listed:?}"
            );
        }
        return Ok(());
    }
    // The retry's answer is the turn's, and the decline word is in none of its rows.
    if scenario == "direct_decline" {
        let execution = result?;
        assert_eq!(execution.summary, FINAL_TEXT);
        let mut streamed = Vec::new();
        while let Ok(message) = progress_messages.try_recv() {
            streamed.push(message);
        }
        assert!(
            streamed.iter().any(|message| message
                .metadata
                .as_ref()
                .is_some_and(|metadata| metadata["kind"] == "codex_retry"
                    && metadata["reason"] == "declined_a_turn_that_needs_an_answer")),
            "{streamed:?}"
        );
        assert!(
            !streamed
                .iter()
                .chain(execution.messages.iter())
                .chain(execution.final_messages.iter())
                .any(|message| message.content.contains("NO_RESPONSE")),
            "{streamed:?}"
        );
        return Ok(());
    }
    // The word again after the retry fails the turn: it is never the reply.
    if scenario == "direct_decline_twice" {
        let error = match result {
            Ok(execution) => bail!(
                "a second decline must fail the turn, but this stood: {}",
                execution.summary
            ),
            Err(error) => error,
        };
        let message = runtime_agent::jobs::extract_job_failure_message(&error)
            .map(str::to_owned)
            .unwrap_or_else(|| error.to_string());
        assert!(message.contains("again after retry"), "{message}");
        return Ok(());
    }
    if matches!(scenario, "direct_usage" | "finalization_usage") {
        assert_eq!(result?.summary, FINAL_TEXT);
        return Ok(());
    }
    if scenario == "retry_usage" {
        let execution = result?;
        assert_eq!(execution.summary, FINAL_TEXT);
        let usage_rows = |messages: &[JobMessage]| {
            messages
                .iter()
                .filter(|message| message.message_type.as_deref() == Some("token_usage"))
                .map(|message| {
                    let metadata = message.metadata.clone().unwrap_or_default();
                    json!({"attempt":metadata.get("attempt"), "usageScope":metadata["usageScope"],
                        "input":metadata["usage"]["input_tokens"]})
                })
                .collect::<Vec<_>>()
        };
        let mut streamed = Vec::new();
        while let Ok(message) = progress_messages.try_recv() {
            streamed.push(message);
        }
        // Each attempt streams its own per-turn row. The completion row and the ledger repeat
        // only the first, so the retry's row says which attempt it counts.
        let retry = json!({"attempt":2, "usageScope":"turn", "input":12_000});
        assert_eq!(
            usage_rows(&streamed),
            [
                json!({"attempt":null, "usageScope":"turn", "input":30_000}),
                retry.clone()
            ]
        );
        // A retried job delivers only the retry's messages.
        assert_eq!(usage_rows(&execution.messages), [retry]);
        return Ok(());
    }
    if scenario == "ambient_decline" {
        let execution = result?;
        assert_eq!(execution.summary, "NO_RESPONSE");
        assert!(
            !execution
                .artifacts
                .iter()
                .any(|artifact| artifact["kind"] == "routing/pre-observation"),
            "host work must wait for the ambient participation decision"
        );
        assert!(
            !execution
                .messages
                .iter()
                .chain(execution.final_messages.iter())
                .any(|message| message
                    .metadata
                    .as_ref()
                    .is_some_and(|metadata| metadata["kind"] == "codex_retry")),
            "a clean ambient decline must not trigger semantic recovery"
        );
    } else {
        assert!(result.is_err(), "scripted model failure must propagate");
    }
    Ok(())
}

fn usage_calls(artifacts: &[Value]) -> &[Value] {
    let receipts: Vec<_> = artifacts
        .iter()
        .filter(|artifact| artifact["kind"] == "ai/task-usage")
        .collect();
    assert_eq!(receipts.len(), 1, "one diagnostic receipt per job");
    let receipt = receipts[0];
    assert_eq!(receipt["version"], 1);
    assert_eq!(receipt["coverage"], "root_turns_only");
    assert_eq!(receipt["truncated"], false);
    let calls = receipt["calls"].as_array().expect("usage calls");
    let mut identities = std::collections::HashSet::new();
    for call in calls {
        assert_eq!(call["usageScope"], "turn");
        let invocation = call["invocationId"].as_str().expect("invocation identity");
        Uuid::parse_str(invocation).expect("opaque invocation UUID");
        let attempt = call["attempt"].as_u64().expect("attempt index");
        if let Some(model) = call.get("model") {
            let model = model.as_str().expect("model is a string");
            assert!(
                !model.is_empty()
                    && model.len() <= 128
                    && model
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric()
                            || matches!(c, '-' | '_' | '.' | ':' | '/')),
                "model must be a plain model identifier, not request content: {model:?}"
            );
        }
        assert!(identities.insert((invocation, attempt)), "{calls:?}");
        let fields = call.as_object().unwrap();
        assert!(
            fields.keys().all(|field| matches!(
                field.as_str(),
                "invocationId"
                    | "attempt"
                    | "model"
                    | "phase"
                    | "outcome"
                    | "usageStatus"
                    | "usageScope"
                    | "usage"
            )),
            "diagnostic fields must not include request or response content: {fields:?}"
        );
    }
    calls
}
