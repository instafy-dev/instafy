//! A person's "then" in either direction between a connection and a
//! local engine (docs/Local-Engine-Turns.md 11.23).

use super::*;

/// Returns the two jobs in mention order.
async fn pair(
    lane: &Lane,
    chat: Uuid,
    order: [&str; 2],
    write: bool,
    then: bool,
) -> anyhow::Result<[Uuid; 2]> {
    let [a, b] = order;
    let join = if then { ", then " } else { ", " };
    let (status, response) = lane
        .send(
            &lane.owner(),
            chat,
            &json!({
                "promptText": format!("@{a} inspect totals.js{join}@{b} review totals.js"),
                "intent": "feature",
                "runtimeId": lane.desktop,
                "metadata": metadata_for(&order, json!({"writeIntent": write})),
            }),
        )
        .await?;
    assert_eq!(status, StatusCode::OK, "{response}");
    let (local, other) = lane.jobs_of(&response).await?;
    assert_eq!((local.len(), other.len()), (1, 1));
    let (first, second) = if a == CLAUDE {
        (&local[0], &other[0])
    } else {
        (&other[0], &local[0])
    };
    let (first_id, _) = lane.turn_of(first.run_id.unwrap()).await?;
    let run = second.run_id.unwrap();
    let (second_id, waits) = lane.turn_of(run).await?;
    assert_eq!(waits, (then || write).then_some(vec![first_id]));
    let metadata = lane
        .metadata_of("select metadata from runs where id=$1", run)
        .await?;
    assert_eq!(
        metadata["takesTurns"]["requiresSuccess"],
        if then { json!(true) } else { JsonValue::Null }
    );
    if !write {
        for job in [first, second] {
            assert_eq!(job.payload["metadata"]["writeScope"]["mode"], "read_only");
        }
    }
    Ok([first_id, second_id])
}

async fn assert_skipped(lane: &Lane, job_id: Uuid) -> anyhow::Result<()> {
    let job = lane.job(job_id).await?;
    assert_eq!(job.status, "failed");
    assert_eq!(job.lease_attempts, 0);
    let run = job.run_id.unwrap();
    assert_eq!(lane.run_status(run).await?, "failed");
    let (message, metadata) = lane.failure_message(run).await?;
    assert!(message.contains("Skipped this step"), "{message}");
    assert_eq!(metadata["kind"], "dependency_failed");
    assert_eq!(
        metadata["agent"]["handle"],
        job.payload["metadata"]["agent"]["handle"]
    );
    assert!(metadata.get("claudeCodeFailure").is_none());
    assert_eq!(lane.messages_of_run(run).await?, 1);
    Ok(())
}

#[tokio::test]
async fn a_single_agent_gets_one_job_for_repeated_steps() -> anyhow::Result<()> {
    with_lane(
        "ordered-solo",
        |_, _| {},
        |lane| async move {
            for handle in ["helper", CLAUDE] {
                let chat = lane.chat().await?;
                let prompt = format!("@{handle} fix, then @{handle} test");
                let id = lane
                    .admitted(
                        chat,
                        &json!({
                            "promptText": prompt,
                            "intent": "feature", "runtimeId": lane.desktop,
                            "metadata": metadata_for(&[handle], json!({})),
                        }),
                    )
                    .await?;
                assert_eq!(lane.jobs_in(chat).await?, vec![id]);
                let job = lane.job(id).await?;
                assert_eq!(lane.turn_of(job.run_id.unwrap()).await?, (id, None));
                // Claude Code drops the initial address, preserving both steps.
                let expected = if handle == CLAUDE {
                    "fix, then @claude test"
                } else {
                    &prompt
                };
                assert_eq!(job.payload["prompt_text"], expected);
                lane.end_job(id).await?;
            }
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn no_job_gets_another_agents_repeated_assignment() -> anyhow::Result<()> {
    with_lane(
        "ordered-repeat",
        |_, _| {},
        |lane| async move {
            let chat = lane.chat().await?;
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &json!({
                        "promptText": "@helper draft, then @claude review, then @helper revise",
                        "intent": "feature", "runtimeId": lane.desktop,
                        "metadata": metadata_for(&["helper", CLAUDE], json!({})),
                    }),
                )
                .await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
            assert!(
                response["message"]
                    .as_str()
                    .unwrap()
                    .contains("@helper runs once"),
                "{response}"
            );
            assert_eq!(
                sql_one::<i64>(
                    lane.pool(),
                    "select count(*) from agent_jobs where conversation_id=$1",
                    &[&chat]
                )
                .await?,
                0
            );
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn both_reviewers_wait_for_the_author_but_can_survive_a_peers_failure() -> anyhow::Result<()>
{
    with_lane("shared-review", |_, _| {}, |lane| async move {
        lane.claude_code_agent(lane.space().owner, "audit").await?;
        for (write, author_stopped) in [(false, true), (true, true), (true, false)] {
            let chat = lane.chat().await?;
            let (status, response) = lane.send(
                &lane.owner(), chat,
                &json!({
                    "promptText": "@claude draft, then @helper and @audit review",
                    "intent": "feature", "runtimeId": lane.desktop,
                    "metadata": metadata_for(&[CLAUDE, "helper", "audit"], json!({"writeIntent": write})),
                }),
            ).await?;
            assert_eq!(status, StatusCode::OK, "{response}");
            let (local, other) = lane.jobs_of(&response).await?;
            let local_run = |name: &str| local.iter()
                .find(|job| job.payload["metadata"]["agent"]["handle"] == name)
                .unwrap().run_id.unwrap();
            let author_run = local_run(CLAUDE);
            let (author, _) = lane.turn_of(author_run).await?;
            let (review, review_waits) = lane.turn_of(other[0].run_id.unwrap()).await?;
            let (audit, audit_waits) = lane.turn_of(local_run("audit")).await?;
            assert_eq!(review_waits, Some(vec![author]));
            assert_eq!(audit_waits, Some(if write { vec![author, review] } else { vec![author] }));
            lane.lease_one(lane.desktop, author).await?;
            lane.leases_nothing(lane.second_desktop, "both reviewers need the author").await?;
            if author_stopped {
                let (status, body) = lane.harness.call(
                    "POST", format!("/jobs/{author}/cancel"), Some(&lane.owner()), Some(json!({})),
                ).await?;
                assert_eq!(status, StatusCode::OK, "{body}");
                assert_skipped(&lane, review).await?;
                assert_skipped(&lane, audit).await?;
            } else {
                let stamp = lane.metadata_of("select metadata from runs where id=$1", local_run("audit")).await?;
                assert_eq!(stamp["takesTurns"]["requiresSuccessOf"], json!([author_run]));
                lane.end_job(author).await?;
                lane.lease_one(lane.desktop, review).await?;
                lane.harness.complete(lane.desktop, review, json!({
                    "outcome": "failed", "error_message": "Failed to review."
                })).await?;
                lane.lease_one(lane.desktop, audit).await?;
                lane.end_job(audit).await?;
            }
        }
        Ok(())
    }).await
}

#[tokio::test]
async fn a_conflicting_version_blocks_only_follow_ons_and_keeps_the_reply() -> anyhow::Result<()> {
    with_lane("file-conflict", |_, _| {}, |lane| async move {
        for (order, then, conflict, artifact) in [
            ([CLAUDE, "helper"], true, true, json!({"kind":"apply/files","metadata":{"fileConflict":true}})),
            (["helper", CLAUDE], true, true, json!({"kind":"origin/apply","metadata":{"gitSyncStatus":"partial","conflictedPaths":["totals.js"]}})),
            (["helper", CLAUDE], false, true, json!({"kind":"origin/apply","metadata":{"conflictedPaths":["totals.js"]}})),
            ([CLAUDE, "helper"], true, false, json!({"kind":"origin/apply","metadata":{"gitSyncStatus":"failed","conflictedPaths":[]}})),
        ] {
            let [first, second] = pair(&lane, lane.chat().await?, order, true, then).await?;
            lane.lease_one(lane.desktop, first).await?;
            lane.harness.complete(lane.desktop, first, json!({
                "outcome": "succeeded", "summary": "Finished my edit.", "artifacts": [artifact],
            })).await?;
            let job = lane.job(first).await?;
            assert_eq!(job.status, "completed");
            let run = job.run_id.unwrap();
            assert_eq!(lane.run_status(run).await?, "success");
            let stamp = lane.metadata_of("select metadata from runs where id=$1", run).await?;
            assert_eq!(stamp["fileConflict"].as_bool().unwrap_or_default(), conflict);
            if conflict && then {
                assert_skipped(&lane, second).await?;
            } else {
                lane.lease_one(lane.desktop, second).await?;
                lane.end_job(second).await?;
            }
        }
        Ok(())
    }).await
}

#[tokio::test]
async fn then_also_orders_read_only_turns_without_sharing_answers() -> anyhow::Result<()> {
    with_lane(
        "read-only-then",
        |_, _| {},
        |lane| async move {
            for order in [["helper", CLAUDE], [CLAUDE, "helper"]] {
                let [first, second] = pair(&lane, lane.chat().await?, order, false, true).await?;
                lane.lease_one(lane.desktop, first).await?;
                lane.leases_nothing(lane.second_desktop, "requires the first result")
                    .await?;
                lane.harness
                    .complete(
                        lane.desktop,
                        first,
                        json!({
                            "outcome":"succeeded", "summary":"private-first-answer-4791"
                        }),
                    )
                    .await?;
                let leased = lane.lease_one(lane.desktop, second).await?;
                assert!(!leased["payload"]
                    .to_string()
                    .contains("private-first-answer-4791"));
                if order[1] == CLAUDE {
                    assert_eq!(leased["payload"]["prompt_text"], "review totals.js");
                }
                lane.end_job(second).await?;
            }
            // An ordinary read-only pair still has no dependency.
            pair(&lane, lane.chat().await?, ["helper", CLAUDE], false, false).await?;
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn an_unsuccessful_writer_blocks_only_explicit_follow_ons() -> anyhow::Result<()> {
    with_lane(
        "failed-then",
        |_, _| {},
        |lane| async move {
            for then in [true, false] {
                let [first, second] =
                    pair(&lane, lane.chat().await?, ["helper", CLAUDE], true, then).await?;
                lane.lease_one(lane.desktop, first).await?;
                lane.harness
                    .complete(
                        lane.desktop,
                        first,
                        json!({
                            "outcome":"failed", "error_message":"Reached the request limit."
                        }),
                    )
                    .await?;
                if then {
                    assert_skipped(&lane, second).await?;
                    lane.leases_nothing(lane.desktop, "skipped review").await?;
                } else {
                    lane.lease_one(lane.desktop, second).await?;
                }
            }
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn a_chain_skips_its_dependent_steps_while_an_independent_agent_runs() -> anyhow::Result<()> {
    with_lane("chain-then", |_, _| {}, |lane| async move {
        for handle in ["reviewer", "reporter"] {
            lane.claude_code_agent(lane.space().owner, handle).await?;
        }
        let chat = lane.chat().await?;
        let (status, response) = lane.send(
            &lane.owner(),
            chat,
            &json!({
                "promptText": "@helper write totals.js, then @claude check totals.js, then @reviewer summarize, @reporter inspect README.md",
                "intent": "feature",
                "runtimeId": lane.desktop,
                "metadata": metadata_for(&["helper", CLAUDE, "reviewer", "reporter"], json!({})),
            }),
        ).await?;
        assert_eq!(status, StatusCode::OK, "{response}");
        let (local, other) = lane.jobs_of(&response).await?;
        assert_eq!((local.len(), other.len()), (3, 1));
        let first = lane.turn_of(other[0].run_id.unwrap()).await?.0;
        lane.lease_one(lane.desktop, first).await?;
        lane.harness.complete(lane.desktop, first, json!({
            "outcome": "failed", "error_message": "Failed before the edit."
        })).await?;
        for job in local {
            let id = lane.turn_of(job.run_id.unwrap()).await?.0;
            if job.payload["metadata"]["agent"]["handle"] == "reporter" {
                lane.lease_one(lane.desktop, id).await?;
            } else {
                assert_skipped(&lane, id).await?;
            }
        }
        Ok(())
    }).await
}

#[tokio::test]
async fn stopping_one_skips_the_next_but_stopping_both_cancels_both() -> anyhow::Result<()> {
    with_lane(
        "stopped-then",
        |_, _| {},
        |lane| async move {
            for (both, individual_route) in [(false, true), (false, false), (true, false)] {
                let chat = lane.chat().await?;
                let [first, second] = pair(&lane, chat, [CLAUDE, "helper"], false, true).await?;
                lane.lease_one(lane.desktop, first).await?;
                let (route, request) = if individual_route {
                    (format!("/jobs/{first}/cancel"), json!({}))
                } else {
                    let ids = if both {
                        vec![first, second]
                    } else {
                        vec![first]
                    };
                    (
                        format!("/conversations/{chat}/stop"),
                        json!({"jobIds": ids}),
                    )
                };
                let (status, body) = lane
                    .harness
                    .call("POST", route, Some(&lane.owner()), Some(request))
                    .await?;
                assert_eq!(status, StatusCode::OK, "{body}");
                assert_eq!(lane.job(first).await?.status, "canceled");
                if both {
                    assert_eq!(lane.job(second).await?.status, "canceled");
                } else {
                    assert_skipped(&lane, second).await?;
                }
            }
            Ok(())
        },
    )
    .await
}

#[tokio::test]
async fn an_expired_predecessor_blocks_a_lease_before_the_sweep_and_is_settled_once(
) -> anyhow::Result<()> {
    with_lane(
        "expired-then",
        |_, _| {},
        |lane| async move {
            let chat = lane.chat().await?;
            let [first, second] = pair(&lane, chat, [CLAUDE, "helper"], true, true).await?;
            sql(
                lane.pool(),
                "update agent_jobs set status='expired', completed_at=now() where id=$1",
                &[&first],
            )
            .await?;
            lane.leases_nothing(lane.desktop, "failed before cleanup")
                .await?;
            lane.idles(lane.desktop, "idle before cleanup").await?;

            // A retry arriving before cleanup still includes the skipped
            // step. It waits for the new prerequisite, never the failed one.
            let failure = Uuid::new_v4();
            sql(
                lane.pool(),
                "insert into conversation_messages
                     (id, conversation_id, project_id, prompt_id, run_id, role, content, metadata)
                 select $2, conversation_id, project_id, prompt_id, run_id, 'assistant', 'Expired',
                        jsonb_build_object('source', 'agent', 'outcome', 'expired', 'messageType',
                                           'error', 'agent', payload #> '{metadata,agent}')
                   from agent_jobs where id=$1",
                &[&first, &failure],
            )
            .await?;
            let handles = [CLAUDE, "helper"];
            let (status, response) = lane
                .send(
                    &lane.owner(),
                    chat,
                    &json!({
                        "promptText": "@claude inspect totals.js, then @helper review totals.js",
                        "intent": "feature",
                        "runtimeId": lane.desktop,
                        "metadata": metadata_for(&handles, json!({"retryOfMessageId": failure})),
                    }),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{response}");
            let (local, other) = lane.jobs_of(&response).await?;
            assert_eq!((local.len(), other.len()), (1, 1));
            let retry = lane.turn_of(local[0].run_id.unwrap()).await?.0;
            let (review, waits) = lane.turn_of(other[0].run_id.unwrap()).await?;
            assert_eq!(waits, Some(vec![retry]));
            let cleanup =
                || crate::runtime::skip_failed_dependencies_in_chat(&lane.harness.state, chat);
            tokio::join!(cleanup(), cleanup());
            assert_skipped(&lane, second).await?;
            lane.lease_one(lane.desktop, retry).await?;
            lane.end_job(retry).await?;
            lane.lease_one(lane.desktop, review).await?;
            Ok(())
        },
    )
    .await
}
