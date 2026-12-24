// A chat's goal while the people in it write to each other, on the migrated
// database (docs/Architecture.md, "Conversation goals"). Such a message names
// no agent and only asks its sender's own whether to join in
// (docs/Group-Conversation-Participation.md), so it is no instruction for the
// goal: the goal stays with the person whose turn works on it, unless an agent
// that joins in changes it. A child of the lane tests, whose space and harness
// it shares: the owner's goal is their @helper's, on their own connection, and
// the teammate has a @claude on Claude Code and a @helper of their own.

use super::backup_ais::{goal_chat, goals_next_step, send_to};
use super::*;

/// Who holds the goal of `chat`, and the goal.
async fn goal_of(lane: &Lane, chat: Uuid) -> anyhow::Result<(JsonValue, JsonValue)> {
    let metadata = lane
        .metadata_of("select metadata from conversations where id = $1", chat)
        .await?;
    Ok((
        metadata["_goalController"].clone(),
        metadata["instafyGoal"].clone(),
    ))
}

/// The owner's goal in a new chat, and its @helper's turn, at work on it.
async fn goal_at_work(lane: &Lane) -> anyhow::Result<(Uuid, Uuid)> {
    let runtime = lane.space().runtime;
    let chat = goal_chat(lane).await?;
    let turn = lane.admitted(chat, &send_to("helper", runtime)).await?;
    lane.lease_one(runtime, turn).await?;
    Ok((chat, turn))
}

/// A hosted machine of the space's, which runs anyone's turns in it.
async fn hosted_machine(lane: &Lane) -> anyhow::Result<Uuid> {
    lane.computer(
        "instafy-cloud",
        json!({ "agent": true, "origin": true }),
        "ready",
        600,
    )
    .await
}

/// The teammate's @helper becomes @scout: agents of one name take turns in a
/// chat, whoever's they are, and this one is to be asked during the owner's
/// @helper's.
async fn rename_teammates_helper(lane: &Lane) -> anyhow::Result<()> {
    sql(
        lane.pool(),
        "update user_agents set handle = 'scout' where id = $1",
        &[&lane.space().member_agent],
    )
    .await?;
    Ok(())
}

/// `runtime` ends its `job` well, with `reply`.
async fn finish(lane: &Lane, runtime: Uuid, job: Uuid, reply: &str) -> anyhow::Result<()> {
    lane.harness
        .complete(
            runtime,
            job,
            json!({ "outcome": "succeeded", "summary": reply }),
        )
        .await
}

/// The goal's next step after `turn` is its owner's, by the agent that works
/// on it, which may still change files.
async fn assert_goes_on(lane: &Lane, turn: Uuid, what: &str) -> anyhow::Result<Uuid> {
    let next = goals_next_step(lane, turn)
        .await
        .map_err(|error| error.context(what.to_string()))?;
    let payload = lane.job(next).await?.payload;
    let metadata = &payload["metadata"];
    assert_eq!(payload["user_id"], json!(lane.space().owner), "{what}");
    assert_eq!(metadata["agent"]["handle"], "helper", "{what}: {metadata}");
    assert_ne!(
        metadata["writeScope"]["mode"], "read_only",
        "{what}: {metadata}"
    );
    Ok(next)
}

/// A teammate's words for the others leave the goal with the turn at work,
/// whatever the teammate's own agent does with them: sit them out, let them
/// pass, or fail. Once that turn ends, the goal goes on in its owner's name.
#[tokio::test]
async fn a_teammates_message_for_people_leaves_the_goal_with_its_owner() -> anyhow::Result<()> {
    with_lane(
        "goal-beside-people",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let teammate = lane.token(space.member);
            for what in ["sits it out", "lets it pass", "fails"] {
                let (chat, turn) = goal_at_work(&lane).await?;
                let before = goal_of(&lane, chat).await?;
                assert_eq!(before.0["ownerUserId"], json!(space.owner), "{what}");
                let ready = if what == "sits it out" {
                    lane_not_ready(space.member)
                } else {
                    lane_ready(space.member)
                };
                lane.set_capabilities(lane.member_desktop, capabilities(Some(space.member), ready))
                    .await?;
                let (status, response) = lane
                    .send(&teammate, chat, &send_for_people(CLAUDE, "Lunch at noon?"))
                    .await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {response}");
                if what == "sits it out" {
                    assert!(response["jobId"].is_null(), "{what}: {response}");
                } else {
                    let asked = Uuid::parse_str(response["jobId"].as_str().unwrap_or_default())
                        .map_err(|_| anyhow::anyhow!("{what}: not asked: {response}"))?;
                    lane.lease_one(lane.member_desktop, asked).await?;
                    let report = if what == "fails" {
                        json!({ "outcome": "failed", "error_message": "Claude Code stopped." })
                    } else {
                        json!({ "outcome": "succeeded", "summary": "NO_RESPONSE" })
                    };
                    lane.harness
                        .complete(lane.member_desktop, asked, report)
                        .await?;
                }
                assert_eq!(goal_of(&lane, chat).await?, before, "{what}");

                finish(&lane, space.runtime, turn, "Fixed the build.").await?;
                let next = assert_goes_on(&lane, turn, what).await?;
                lane.end_job(next).await?;
            }
            Ok(())
        },
    )
    .await
}

/// Agents that are asked between two steps of a goal don't take it over either,
/// nor hold it up: the goal goes on from its own last turn as soon as they have
/// answered. Asked here: both the owner's agents, about the owner's own words
/// for the others, which may then not change files; and the teammate's @helper,
/// whose turn comes once the owner's, of the same name, has ended.
#[tokio::test]
async fn a_goal_goes_on_once_the_agents_asked_meanwhile_have_answered() -> anyhow::Result<()> {
    with_lane(
        "goal-between-steps",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            lane.set_capabilities(
                lane.desktop,
                capabilities(Some(space.owner), lane_ready(space.owner)),
            )
            .await?;
            let machine = hosted_machine(&lane).await?;
            for (writer, agents) in [
                (space.owner, &["helper", CLAUDE][..]),
                (space.member, &["helper"][..]),
            ] {
                let what = format!("{agents:?}");
                let (chat, turn) = goal_at_work(&lane).await?;
                let before = goal_of(&lane, chat).await?;
                let send = with(
                    lane_send(metadata_for(
                        &[],
                        json!({ "agentSelection": { "active": agents, "mentions": [] } }),
                    )),
                    json!({
                        "promptText": "Dana, can you check the header too?",
                        "expectedLaneIdle": true,
                        "runtimeId": machine,
                    }),
                );
                let (status, response) = lane.send(&lane.token(writer), chat, &send).await?;
                anyhow::ensure!(status == StatusCode::OK, "{what}: {response}");
                assert_eq!(goal_of(&lane, chat).await?, before, "{what}: {response}");

                // The goal's turn ends with everyone still to answer.
                finish(&lane, space.runtime, turn, "Fixed the build.").await?;
                let asked = eventually("the agents to be asked", || async {
                    let jobs = lane.jobs_in(chat).await?;
                    Ok(Some(jobs).filter(|jobs| jobs.len() == agents.len() + 1))
                })
                .await?;
                for job in asked.into_iter().filter(|job| *job != turn) {
                    let sent = lane.job(job).await?;
                    assert!(
                        crate::group_participation::job_payload_marks_agent_evaluation(
                            &sent.payload
                        ),
                        "{what}: {}",
                        sent.payload
                    );
                    let runtime = if sent.engine.is_some() {
                        lane.desktop
                    } else {
                        machine
                    };
                    lane.lease_one(runtime, job).await?;
                    finish(&lane, runtime, job, "NO_RESPONSE").await?;
                }
                assert_eq!(goal_of(&lane, chat).await?, before, "{what}");
                let next = assert_goes_on(&lane, turn, &what).await?;
                lane.end_job(next).await?;
            }
            Ok(())
        },
    )
    .await
}

/// An agent asked whether to join in may still change the goal when that is
/// what the message was about, and from then on it is that agent's person's,
/// as after any message to an agent: a teammate pauses the owner's goal, and
/// sets one in a chat that has none.
#[tokio::test]
async fn an_agent_that_joins_in_can_change_the_goal() -> anyhow::Result<()> {
    with_lane(
        "goal-joined",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let teammate = lane.token(space.member);
            let machine = hosted_machine(&lane).await?;
            rename_teammates_helper(&lane).await?;
            // The teammate's @scout, asked about `words`, updates the goal.
            let joins_in = |chat: Uuid, words: &'static str, update: JsonValue| {
                let (lane, teammate) = (&lane, &teammate);
                async move {
                    let send = with(
                        send_for_people("scout", words),
                        json!({ "runtimeId": machine }),
                    );
                    let asked = lane.admitted_as(teammate, chat, &send).await?;
                    lane.lease_one(machine, asked).await?;
                    let (status, body) = lane
                        .agent_call(
                            machine,
                            "/agent/message",
                            json!({
                                "job_id": asked,
                                "content": "Updated the goal.",
                                "message_type": "goal_update",
                                "metadata": update,
                            }),
                        )
                        .await?;
                    anyhow::ensure!(status == StatusCode::OK, "{words}: {status} {body}");
                    anyhow::Ok(asked)
                }
            };

            let (chat, turn) = goal_at_work(&lane).await?;
            let asked = joins_in(
                chat,
                "Let's pause this until Monday.",
                json!({ "status": "paused" }),
            )
            .await?;
            let (holder, goal) = goal_of(&lane, chat).await?;
            assert_eq!(goal["status"], "paused", "{goal}");
            assert_eq!(goal["objective"], "Ship the reviewed change", "{goal}");
            assert_eq!(holder["ownerUserId"], json!(space.member), "{holder}");
            finish(&lane, machine, asked, "Paused until Monday.").await?;
            finish(&lane, space.runtime, turn, "Fixed the build.").await?;
            let steps: i64 = sql_one(
                lane.pool(),
                "select count(*) from conversation_goal_continuations where conversation_id = $1",
                &[&chat],
            )
            .await?;
            assert_eq!(steps, 0, "a paused goal has no next step");

            // A goal of the teammate's own goes on in their name.
            let chat = lane.chat().await?;
            let asked = joins_in(
                chat,
                "Keep at the docs until every link works.",
                json!({ "objective": "Every link in the docs works", "status": "active" }),
            )
            .await?;
            let (holder, goal) = goal_of(&lane, chat).await?;
            assert_eq!(goal["objective"], "Every link in the docs works", "{goal}");
            assert_eq!(holder["ownerUserId"], json!(space.member), "{holder}");
            finish(&lane, machine, asked, "Fixed two links.").await?;
            let next = lane.job(goals_next_step(&lane, asked).await?).await?;
            assert_eq!(next.payload["user_id"], json!(space.member));
            Ok(())
        },
    )
    .await
}

/// What a person asked an agent since outranks an agent that was only asked
/// whether to join in: its update comes too late for the goal.
#[tokio::test]
async fn an_agent_that_joins_in_late_leaves_a_newer_instructions_goal() -> anyhow::Result<()> {
    with_lane(
        "goal-joined-late",
        |_, _| {},
        |lane| async move {
            let space = lane.space();
            let machine = hosted_machine(&lane).await?;
            rename_teammates_helper(&lane).await?;
            let chat = goal_chat(&lane).await?;
            let send = with(
                send_for_people("scout", "Let's pause this until Monday."),
                json!({ "runtimeId": machine }),
            );
            let asked = lane
                .admitted_as(&lane.token(space.member), chat, &send)
                .await?;
            lane.lease_one(machine, asked).await?;
            lane.admitted(chat, &send_to("helper", space.runtime))
                .await?;
            let newer = goal_of(&lane, chat).await?;
            let (status, body) = lane
                .agent_call(
                    machine,
                    "/agent/message",
                    json!({
                        "job_id": asked,
                        "content": "Paused.",
                        "message_type": "goal_update",
                        "metadata": { "status": "paused" },
                    }),
                )
                .await?;
            anyhow::ensure!(status == StatusCode::OK, "{status} {body}");
            assert_eq!(goal_of(&lane, chat).await?, newer);
            Ok(())
        },
    )
    .await
}
