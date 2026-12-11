//! Local-engine turns ("the lane", docs/Local-Engine-Turns.md): the codes the runtime writes,
//! the controller keeps and Studio words, named once.
//!
//! runtime-agent's `NotReadyReason` and `FailureCode`, the controller's lists and Studio's
//! sentence tables are each a copy of these lists. `claude_code_lane_fixtures.json` holds the
//! same lists and one lane job's payload as the controller builds it, and each side's tests
//! compare their copy with it: the controller's payload builder and runtime-agent's
//! `LaneJob::of` with the payload, Studio's tables (`runtimes.ts`, `claudeCodeCopy.ts`,
//! `claudeCodeTurnPresentation.ts`) with the lists. A code or a payload key changed on one
//! side fails a test there instead of every turn.

/// Why a runtime's Claude Code cannot take a turn: the `reason` of a not-ready `claudeCode`
/// capability (3.2, 2.10). The controller keeps only these, and Studio has a sentence for each.
/// A turn whose own probe finds one fails with it as its code, so each is also one of
/// [`RUNTIME_FAILURE_CODES`]. `plan_limit` is no probe's: a turn failed at the Claude plan's
/// usage limit, and the runtime holds its lane until the limit resets, its capability carrying
/// the reset time as `resetsAt` (11.11).
pub const NOT_READY_REASONS: [&str; 6] = [
    "binary_missing",
    "binary_unsafe",
    "probe_failed",
    "unsupported_version",
    "bare_default",
    "plan_limit",
];

/// The reasons that belong to the `claude` program itself, the top-level `reason` of a not-ready
/// version 2 capability: every reason a probe gives, so [`NOT_READY_REASONS`] without
/// `plan_limit`, which belongs to one login (docs/Local-Engine-Turns.md 11.19). A login's own
/// `reason` is any of [`NOT_READY_REASONS`]: the program's while the program is not ready,
/// otherwise `binary_unsafe` for a folder that fails its checks, or `plan_limit` while its hold
/// lasts.
pub const PROGRAM_NOT_READY_REASONS: [&str; 5] = [
    "binary_missing",
    "binary_unsafe",
    "probe_failed",
    "unsupported_version",
    "bare_default",
];

/// The version of the `claudeCode` capability (11.19, D52): the program once, and each Claude
/// Code login of the grant apart, under `logins`, keyed by the login's id. A runtime that
/// reports another version takes no lane turn.
pub const CAPABILITY_VERSION: u64 = 2;

/// The most Claude Code logins a person has, a grant carries and a capability lists (11.19).
pub const MAX_LOGINS: usize = 10;

/// The most Claude Code turns a runtime runs at once, each in a folder of its
/// own (docs/Local-Engine-Turns.md 11.23, D54): the capability's
/// `turnsAtOnce` is 1 to this, and 1 when the runtime cannot give each turn a
/// folder of its own. The controller's lease clause reads the same bound.
pub const MAX_TURNS_AT_ONCE: u64 = 3;

/// The codes of a lane turn's `claude-code/failure` artifact that the controller copies onto
/// its failure message as `claudeCodeFailure` (2.6): the rows of 5.5's table above
/// `claude_code_turn_not_allowed`, in its order. The controller leaves any other code off, and
/// Studio words such a failure as one with no code.
pub const RUNTIME_FAILURE_CODES: [&str; 15] = [
    "not_signed_in",
    "plan_limit",
    "subscription_unusable",
    "binary_missing",
    "binary_unsafe",
    "unsupported_version",
    "probe_failed",
    "bare_default",
    "turn_timeout",
    "stalled",
    "crashed",
    "unexpected_configuration",
    "unsafe_import",
    "unsafe_link",
    "preflight_failed",
];

/// The `claudeCodeFailure` of a lane turn that a runtime stop failed: the computer's Instafy
/// stopped while the turn ran or before it started (2.9).
pub const MACHINE_STOPPED: &str = "claude_code_machine_stopped";
/// The `claudeCodeFailure` of a lane turn whose lease ended while it ran, which never runs again
/// (2.9). The sweeps give every run-once job they fail so this `kind`.
pub const RUN_ONCE_INTERRUPTED: &str = "run_once_interrupted";
/// The codes the controller itself writes as a lane turn's `claudeCodeFailure`, a runtime
/// stop's and the sweeps' (2.9, 5.5). None of them is copied from a runtime's artifact. A lane
/// turn has no start window in version 2, so no sweep fails one for not starting in time (11.7).
pub const STOP_AND_SWEEP_FAILURE_CODES: [&str; 2] = [MACHINE_STOPPED, RUN_ONCE_INTERRUPTED];

#[cfg(test)]
mod tests {
    use super::{
        CAPABILITY_VERSION, MAX_LOGINS, NOT_READY_REASONS, PROGRAM_NOT_READY_REASONS,
        RUNTIME_FAILURE_CODES, STOP_AND_SWEEP_FAILURE_CODES,
    };
    use serde_json::Value;

    fn fixtures() -> Value {
        serde_json::from_str(include_str!("claude_code_lane_fixtures.json")).expect("fixtures")
    }

    fn codes<'a>(fixtures: &'a Value, key: &str) -> Vec<&'a str> {
        fixtures[key]
            .as_array()
            .unwrap_or_else(|| panic!("fixtures list {key}"))
            .iter()
            .map(|code| code.as_str().expect("a code"))
            .collect()
    }

    #[test]
    fn the_lists_are_the_fixtures() {
        let fixtures = fixtures();
        assert_eq!(codes(&fixtures, "notReadyReasons"), NOT_READY_REASONS);
        assert_eq!(
            codes(&fixtures, "programNotReadyReasons"),
            PROGRAM_NOT_READY_REASONS
        );
        assert_eq!(
            fixtures["capabilityVersion"].as_u64(),
            Some(CAPABILITY_VERSION)
        );
        assert_eq!(
            fixtures["maxLogins"].as_u64(),
            u64::try_from(MAX_LOGINS).ok()
        );
        assert_eq!(
            codes(&fixtures, "runtimeFailureCodes"),
            RUNTIME_FAILURE_CODES
        );
        assert_eq!(
            codes(&fixtures, "stopAndSweepFailureCodes"),
            STOP_AND_SWEEP_FAILURE_CODES
        );
    }

    #[test]
    fn a_not_ready_reason_is_a_runtime_failure_code_and_no_code_is_listed_twice() {
        // A turn whose own probe says not ready fails with the reason as its code.
        for reason in NOT_READY_REASONS {
            assert!(RUNTIME_FAILURE_CODES.contains(&reason), "{reason}");
        }
        // A runtime's code is never one only the controller writes, so a runtime cannot make
        // its failure read as a stop or a sweep.
        let mut every: Vec<&str> = RUNTIME_FAILURE_CODES
            .iter()
            .chain(STOP_AND_SWEEP_FAILURE_CODES.iter())
            .copied()
            .collect();
        let listed = every.len();
        every.sort_unstable();
        every.dedup();
        assert_eq!(every.len(), listed, "a code is listed twice");
    }

    #[test]
    fn the_program_has_every_reason_but_a_logins_plan_limit() {
        let mut program: Vec<&str> = PROGRAM_NOT_READY_REASONS.to_vec();
        program.push("plan_limit");
        assert_eq!(program, NOT_READY_REASONS);
    }

    #[test]
    fn the_capability_fixture_is_a_version_2_capability_with_two_logins() {
        let fixtures = fixtures();
        let capability = &fixtures["capability"];
        assert_eq!(capability["version"].as_u64(), Some(CAPABILITY_VERSION));
        assert_eq!(capability["ready"], Value::Bool(true));
        let logins = capability["logins"].as_object().expect("logins");
        assert_eq!(logins.len(), 2);
        for (id, login) in logins {
            assert!(
                id.len() == 36 && id.chars().all(|c| c == '-' || c.is_ascii_hexdigit()),
                "{id}"
            );
            assert!(login["ready"].is_boolean(), "{id}");
            if login["ready"] == Value::Bool(false) {
                assert_eq!(login["reason"].as_str(), Some("plan_limit"));
                assert!(login["resetsAt"].is_string());
            }
        }
    }

    #[test]
    fn the_lane_job_payload_carries_placeholders_for_its_ids() {
        let fixtures = fixtures();
        let payload = &fixtures["laneJobPayload"];
        for (pointer, placeholder) in [
            ("/project_id", "<project_id>"),
            ("/user_id", "<user_id>"),
            ("/conversation_id", "<conversation_id>"),
            ("/targetThreadId", "<conversation_id>"),
            ("/prompt_id", "<prompt_id>"),
            ("/run_id", "<run_id>"),
            ("/metadata/agent/id", "<agent_id>"),
        ] {
            assert_eq!(
                payload.pointer(pointer).and_then(Value::as_str),
                Some(placeholder),
                "{pointer}"
            );
        }
        // A send whose every target is a Claude Code agent names no runtime:
        // its job waits for its person's own computer
        // (docs/Local-Engine-Turns.md 11.7).
        assert_eq!(payload.pointer("/metadata/runtimePreference"), None);
    }
}
