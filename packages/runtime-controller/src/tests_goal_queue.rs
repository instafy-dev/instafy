// The turn a `/goal` command starts, while it waits in its person's send queue
// for an agent at work, on the migrated database (docs/Architecture.md,
// "Conversation goals"). It goes with the goal it is to start: out of the
// queue once that goal is another one, and the goal pauses once the turn is
// taken out. A child of the lane tests, whose space and harness it shares: the
// goal is the owner's @helper's.

use super::backup_ais::send_to;
use super::*;

/// A goal as Studio saves it for `/goal`, before it sends the turn.
fn goal(objective: &str) -> JsonValue {
    let now = Utc::now().to_rfc3339();
    json!({
        "id": Uuid::new_v4().to_string(),
        "objective": objective,
        "status": "active",
        "createdAt": now,
        "updatedAt": now,
    })
}

/// `token`'s holder saves `goal` in `chat`; null clears the one there.
async fn save(lane: &Lane, token: &str, chat: Uuid, goal: &JsonValue) -> anyhow::Result<()> {
    let (status, saved) = lane
        .harness
        .call(
            "PATCH",
            format!("/conversations/{chat}"),
            Some(token),
            Some(json!({ "metadata": { "instafyGoal": goal } })),
        )
        .await?;
    anyhow::ensure!(status == StatusCode::OK, "goal: {status} {saved}");
    Ok(())
}

async fn goal_in(lane: &Lane, chat: Uuid) -> anyhow::Result<JsonValue> {
    Ok(lane
        .metadata_of("select metadata from conversations where id = $1", chat)
        .await?["instafyGoal"]
        .clone())
}

/// A new chat where the owner's @helper is at work, and that turn.
async fn busy_chat(lane: &Lane) -> anyhow::Result<(Uuid, Uuid)> {
    let runtime = lane.space().runtime;
    let chat = lane.chat().await?;
    let turn = lane.admitted(chat, &send_to("helper", runtime)).await?;
    lane.lease_one(runtime, turn).await?;
    Ok((chat, turn))
}

/// The owner sends @helper a message with `extra` metadata, which waits for the
/// turn at work: its entry in the queue.
async fn waits(lane: &Lane, chat: Uuid, words: &str, extra: JsonValue) -> anyhow::Result<Uuid> {
    let send = with(
        send_to("helper", lane.space().runtime),
        json!({
            "promptText": words,
            "expectedLaneIdle": true,
            "metadata": metadata_for(&["helper"], extra),
        }),
    );
    let (status, response) = lane.send(&lane.owner(), chat, &send).await?;
    anyhow::ensure!(
        status == StatusCode::OK && response["status"] == "queued",
        "{words}: {status} {response}"
    );
    Ok(lane
        .pool()
        .get()
        .await?
        .query_one(
            "select id from conversation_send_queue
             where conversation_id = $1 and request ->> 'promptText' = $2",
            &[&chat, &words],
        )
        .await?
        .get("id"))
}

/// The owner's `/goal` saves `goal` in `chat` and sends its turn, which waits.
async fn start(lane: &Lane, chat: Uuid, goal: &JsonValue) -> anyhow::Result<Uuid> {
    save(lane, &lane.owner(), chat, goal).await?;
    let objective = goal["objective"].as_str().unwrap_or_default();
    waits(
        lane,
        chat,
        &format!("Start the active goal: {objective}"),
        json!({
            "command": { "type": "goal" },
            "displayContent": format!("/goal {objective}"),
            "goal": goal,
        }),
    )
    .await
}

/// What has become of the queue's `entry`: its status, and what it says went
/// wrong.
async fn fate(lane: &Lane, entry: Uuid) -> anyhow::Result<(String, Option<String>)> {
    let row = lane
        .pool()
        .get()
        .await?
        .query_one(
            "select status, error_message from conversation_send_queue where id = $1",
            &[&entry],
        )
        .await?;
    Ok((row.get("status"), row.get("error_message")))
}

/// How often `events` told the owner, and nobody else, that `entry` left the
/// queue; and the statuses a goal changed to meanwhile.
fn told(
    lane: &Lane,
    events: &mut tokio::sync::broadcast::Receiver<crate::state::ControllerEvent>,
    entry: Uuid,
) -> anyhow::Result<(usize, Vec<JsonValue>)> {
    let (mut left, mut goals) = (0, Vec::new());
    loop {
        match events.try_recv() {
            Ok(event) if event.kind == "conversation.sendQueue" => {
                if event.data["action"] == "canceled" && event.data["entry"]["id"] == json!(entry) {
                    assert_eq!(event.target_user_id, Some(lane.space().owner));
                    left += 1;
                }
            }
            Ok(event) if event.kind == "conversation.updated" => {
                goals.push(event.data["metadata"]["instafyGoal"]["status"].clone());
            }
            Ok(_) => {}
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => return Ok((left, goals)),
            Err(error) => anyhow::bail!("reading events: {error}"),
        }
    }
}

/// A goal's waiting turn leaves the queue as soon as the goal is paused,
/// cleared, set anew or stopped, whoever does it, and nothing says it failed:
/// it would only be refused once @helper is free. Other messages stay.
#[tokio::test]
async fn a_goals_waiting_turn_leaves_the_queue_once_its_goal_changes() -> anyhow::Result<()> {
    with_lane(
        "goal-queue-follows",
        |_, _| {},
        |lane| async move {
            let owner = lane.owner();
            let teammate = lane.token(lane.space().member);
            for what in [
                "paused",
                "a teammate paused",
                "cleared",
                "set anew",
                "stopped",
            ] {
                let (chat, turn) = busy_chat(&lane).await?;
                let words = waits(&lane, chat, "And the footer?", json!({})).await?;
                let first = goal("Tidy up the header");
                let waiting = start(&lane, chat, &first).await?;
                assert_eq!(fate(&lane, waiting).await?.0, "queued", "{what}");
                let mut events = lane.harness.state.events.subscribe();
                let paused = with(
                    first,
                    json!({ "status": "paused", "updatedAt": Utc::now().to_rfc3339() }),
                );
                let mut newer = None;
                match what {
                    "paused" => save(&lane, &owner, chat, &paused).await?,
                    "a teammate paused" => save(&lane, &teammate, chat, &paused).await?,
                    "cleared" => save(&lane, &owner, chat, &JsonValue::Null).await?,
                    "set anew" => {
                        newer = Some(start(&lane, chat, &goal("Tidy up the menu")).await?);
                    }
                    _ => {
                        let (status, response) = lane
                            .harness
                            .call(
                                "POST",
                                format!("/conversations/{chat}/stop"),
                                Some(&owner),
                                Some(json!({ "jobIds": [turn] })),
                            )
                            .await?;
                        anyhow::ensure!(status == StatusCode::OK, "Stop: {status} {response}");
                    }
                }
                assert_eq!(
                    fate(&lane, waiting).await?,
                    ("canceled".to_string(), None),
                    "{what}"
                );
                assert_eq!(told(&lane, &mut events, waiting)?.0, 1, "{what}");
                for stays in [Some(words), newer].into_iter().flatten() {
                    assert_eq!(fate(&lane, stays).await?.0, "queued", "{what}");
                }
                lane.end_job(turn).await?;
            }
            Ok(())
        },
    )
    .await
}

/// The owner takes `entry` out of the queue.
async fn take_out(lane: &Lane, chat: Uuid, entry: Uuid) -> anyhow::Result<()> {
    let (status, response) = lane
        .harness
        .call(
            "DELETE",
            format!("/conversations/{chat}/send-queue/{entry}"),
            Some(&lane.owner()),
            None,
        )
        .await?;
    anyhow::ensure!(status == StatusCode::OK, "{status} {response}");
    assert_eq!(fate(lane, entry).await?.0, "canceled");
    Ok(())
}

/// A goal whose waiting turn is taken out of the queue pauses, as Stop would
/// pause it: it said that an agent worked on it with nothing going on. Taking
/// out any other message leaves the goal alone, and so does taking out the turn
/// of a goal that another message's turn works on by now.
#[tokio::test]
async fn taking_a_goals_waiting_turn_out_pauses_the_goal() -> anyhow::Result<()> {
    with_lane(
        "goal-queue-taken-out",
        |_, _| {},
        |lane| async move {
            let owner = lane.space().owner;
            let (chat, _turn) = busy_chat(&lane).await?;
            let words = waits(&lane, chat, "And the footer?", json!({})).await?;
            let waiting = start(&lane, chat, &goal("Tidy up the header")).await?;
            for (entry, status) in [(words, "active"), (waiting, "paused")] {
                let mut events = lane.harness.state.events.subscribe();
                take_out(&lane, chat, entry).await?;
                let goal = goal_in(&lane, chat).await?;
                assert_eq!(goal["status"], status, "{goal}");
                assert_eq!(goal["objective"], "Tidy up the header");
                let (left, goals) = told(&lane, &mut events, entry)?;
                assert_eq!(left, 1);
                if status == "paused" {
                    assert_eq!(goals, [json!("paused")]);
                    assert_eq!(goal["updatedBy"], json!(owner));
                } else {
                    assert!(goals.is_empty(), "{goals:?}");
                }
            }

            let waiting = start(&lane, chat, &goal("Tidy up the menu")).await?;
            lane.admitted(chat, &send_to("octo", lane.space().runtime))
                .await?;
            take_out(&lane, chat, waiting).await?;
            assert_eq!(goal_in(&lane, chat).await?["status"], "active");
            Ok(())
        },
    )
    .await
}

/// A goal can still change while its waiting turn is on its way out. Nothing
/// failed then either, and Send now says why nothing went out.
#[tokio::test]
async fn a_goals_turn_whose_goal_changed_on_the_way_out_is_no_failure() -> anyhow::Result<()> {
    with_lane(
        "goal-queue-race",
        |_, _| {},
        |lane| async move {
            for send_now in [false, true] {
                let (chat, turn) = busy_chat(&lane).await?;
                let waiting = start(&lane, chat, &goal("Tidy up the header")).await?;
                if send_now {
                    // One that failed earlier: only its owner sends it now.
                    sql(
                        lane.pool(),
                        "update conversation_send_queue
                         set status = 'failed', error_message = 'No connection (503)'
                         where id = $1",
                        &[&waiting],
                    )
                    .await?;
                }
                sql(
                    lane.pool(),
                    "update conversations
                     set metadata = jsonb_set(metadata, '{instafyGoal,status}', '\"paused\"')
                     where id = $1",
                    &[&chat],
                )
                .await?;
                let mut events = lane.harness.state.events.subscribe();
                lane.end_job(turn).await?;
                if send_now {
                    let (status, response) = lane
                        .harness
                        .call(
                            "POST",
                            format!("/conversations/{chat}/send-queue/{waiting}/dispatch"),
                            Some(&lane.owner()),
                            None,
                        )
                        .await?;
                    assert_eq!(status, StatusCode::CONFLICT, "{response}");
                    assert_eq!(response["code"], "goal_changed", "{response}");
                } else {
                    lane.drain().await?;
                }
                // The queue's own pass may have taken it first.
                let ended = eventually("the turn to leave the queue", || async {
                    let fate = fate(&lane, waiting).await?;
                    Ok(Some(fate).filter(|fate| fate.0 != "queued" && fate.0 != "dispatched"))
                })
                .await?;
                assert_eq!(
                    ended,
                    ("canceled".to_string(), None),
                    "send now: {send_now}"
                );
                let left = eventually("its owner to be told", || {
                    let left = told(&lane, &mut events, waiting).map(|(left, _)| left);
                    async move { left.map(|left| Some(left).filter(|left| *left > 0)) }
                })
                .await?;
                assert_eq!(left, 1, "send now: {send_now}");
            }
            Ok(())
        },
    )
    .await
}
