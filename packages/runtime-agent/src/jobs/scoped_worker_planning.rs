//! Team plans need this runtime's worker limits even when they skip routing preflight.

use super::*;

// A spread preference alone cannot place work elsewhere when the controller
// will cap the plan at one slot. Recheck actual admission on the receiving side.
fn can_request_peer(job: &LeaseJob, plan: &JsonValue) -> bool {
    let routing = &plan["runtimeRouting"];
    let slots = routing
        .get("desiredSlots")
        .or_else(|| routing.get("desired_slots"))
        .or_else(|| routing.get("slots"))
        .and_then(JsonValue::as_u64);
    coordination_prefers_separate_runtimes(Some(routing))
        && plan["agents"]
            .as_array()
            .is_some_and(|agents| agents.len() > 1)
        && slots != Some(1)
        && job.payload["metadata"]["multiAgentSettings"]["maxConcurrentAgents"] != 1
}

impl JobProcessor {
    pub(super) fn team_worker_guidance(&self) -> String {
        let writers = if self.isolated_workers.enabled {
            "This runtime offers experimental isolated writers for exact disjoint paths. They require admission and have no browser or MCP access."
        } else {
            "Owned-file workers here have no tools. For small independent edits give each writer the exact file and input paths in backticks for excerpts, with verification by the lead. Do not assign a writer that requires tools without confirmed isolated execution, even with spread."
        };
        format!(
            "\n{writers} Spread alone never guarantees tools. \
             Set `requiresTools: true` per worker for required commands, tests or live checks. Specify the check and ask for the result. Static review of supplied files can use previews. \
             The lead checkpoint is read-only. When allowed, keep edits in the original authorized turn with available native helpers, or delegate read-only checks separately. Preserve requested roles and requirements. Explain any blocker before dispatch.\n"
        )
    }

    /// Catch a known mismatch before any sibling starts. A spread plan can land
    /// on a different runtime. Its admission checks still decide what can run.
    pub(super) fn check_team_plan_actions(&self, job: &LeaseJob, outcome: &mut CodexOutcome) {
        if is_multi_agent_worker_job(job) {
            suppress_multi_agent_plan_actions_for_worker(job, outcome);
            return;
        }
        if self.isolated_workers.enabled {
            return;
        }
        for action in &mut outcome.actions {
            if let CodexAction::MultiAgentPlan { plan, .. } = action
                && plan["mode"] == "write_scoped"
                && !can_request_peer(job, plan)
                && plan["agents"].as_array().is_some_and(|agents| {
                    agents.iter().any(|agent| {
                        agent["requiresTools"] == true
                            && matches!(
                                codex_write_scope_mode(&agent["writeScope"]).as_deref(),
                                Some("owned" | "write" | "write_scoped")
                            )
                    })
                })
            {
                *action = CodexAction::CoordinationRequired {
                    reason: "a local file writer requires tools".into(),
                };
                // The original summary can promise work that will never start.
                outcome.summary = "I couldn’t start the requested edits. File writers here can’t run tools. The lead can run checks separately, or keep the edits and checks together in a single task.".into();
            }
        }
    }
}
