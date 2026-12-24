//! A chat's events for the people who share it. A message written, and a
//! turn run, on someone's own computer names that computer, which no one else
//! may see. Its teammates still get the message, the step or the chat's change
//! as it happens, without the computer: the chat's history gives them the same
//! words. These tests read `/events` as the computer's owner and as a teammate.

use super::controller_event_fanout_tests::next_stream_event;
use super::event_stream_burst_tests::{
    burst_config, insert_space, open_stream, remove_space, Space,
};
use super::*;
use crate::conversations::{publish_conversation_message_event, ConversationMessageRow};
use crate::state::publish_controller_event_with_conversation;

/// What the owner calls their computer.
const COMPUTER_NAME: &str = "Workshop laptop";

/// A space its owner shares with a teammate, and the owner's own computer.
struct SharedSpace {
    space: Space,
    teammate_user_id: Uuid,
    computer_id: Uuid,
}

async fn insert_shared_space(pool: &PgPool) -> anyhow::Result<SharedSpace> {
    let shared = SharedSpace {
        space: insert_space(pool).await?,
        teammate_user_id: Uuid::new_v4(),
        computer_id: Uuid::new_v4(),
    };
    ensure_test_user(pool, &shared.teammate_user_id).await?;
    let connection = pool.get().await?;
    connection
        .execute(
            "insert into project_memberships (project_id, user_id, role)
             values ($1, $2, 'builder')",
            &[&shared.space.project_id, &shared.teammate_user_id],
        )
        .await?;
    connection
        .execute(
            "insert into runtimes
               (id, project_id, provider, status, display_name, capabilities,
                idle_ttl_seconds, last_seen_at)
             values ($1, $2, 'self-hosted', 'ready', $3, $4, 600, now())",
            &[
                &shared.computer_id,
                &shared.space.project_id,
                &COMPUTER_NAME,
                &PgJson(json!({
                    "_instafySelfHostedAccess": {
                        "mode": "private",
                        "ownerUserId": shared.space.owner_user_id.to_string(),
                    }
                })),
            ],
        )
        .await?;
    Ok(shared)
}

impl SharedSpace {
    async fn remove(&self, pool: &PgPool) -> anyhow::Result<()> {
        remove_space(pool, &self.space).await?;
        cleanup_test_user(pool, &self.teammate_user_id).await
    }

    fn message(
        &self,
        role: &str,
        content: &str,
        metadata: serde_json::Value,
    ) -> ConversationMessageRow {
        ConversationMessageRow {
            id: Uuid::new_v4(),
            conversation_id: self.space.conversation_id,
            project_id: self.space.project_id,
            session_id: None,
            created_by: (role == "user").then_some(self.space.owner_user_id),
            prompt_id: None,
            run_id: None,
            role: role.to_string(),
            content: content.to_string(),
            metadata,
            created_at: Utc::now(),
        }
    }

    /// What dispatch writes on a message sent from the owner's computer.
    fn runs_on_the_computer(&self) -> serde_json::Value {
        json!({
            "runtimeId": self.computer_id,
            "source": "conversation",
            "displayName": COMPUTER_NAME,
        })
    }

    fn update_chat(&self, state: &AppState, conversation_id: Uuid, metadata: serde_json::Value) {
        publish_controller_event_with_conversation(
            &state.events,
            "conversation.updated",
            Some(self.space.project_id),
            None,
            Some(conversation_id),
            None,
            None,
            json!({
                "conversationId": conversation_id,
                "projectId": self.space.project_id,
                "metadata": metadata,
            }),
        );
    }
}

/// The two streams of a shared space, read to the same event.
struct Readers {
    owner: Reader,
    teammate: Reader,
}

struct Reader {
    body: axum::body::BodyDataStream,
    buffer: String,
    seen: Vec<serde_json::Value>,
}

impl Reader {
    async fn open(state: &AppState, shared: &SharedSpace, user_id: &Uuid) -> anyhow::Result<Self> {
        let query = format!("projectId={}", shared.space.project_id);
        Ok(Self {
            body: open_stream(state, &query, user_id).await?,
            buffer: String::new(),
            seen: Vec::new(),
        })
    }

    async fn next(&mut self, kind: &str) -> anyhow::Result<serde_json::Value> {
        next_stream_event(&mut self.body, &mut self.buffer, &mut self.seen, kind).await
    }
}

impl Readers {
    async fn open(state: &AppState, shared: &SharedSpace) -> anyhow::Result<Self> {
        Ok(Self {
            owner: Reader::open(state, shared, &shared.space.owner_user_id).await?,
            teammate: Reader::open(state, shared, &shared.teammate_user_id).await?,
        })
    }
}

/// A person's message, their agent's step and a change to the chat each name
/// the computer they happened on. The owner gets them whole; a teammate gets
/// everything but the computer.
#[tokio::test]
async fn teammates_get_a_chats_events_without_the_computer_they_name() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping shared chat event test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    ensure_conversation_event_test_tables(&pool).await?;
    let shared = insert_shared_space(&pool).await?;
    let state = build_test_state(pool.clone(), burst_config("shared-chat-events"));
    let mut readers = Readers::open(&state, &shared).await?;

    let mut selection = shared.runs_on_the_computer();
    selection["kind"] = json!("runtime_selection");
    let sent = shared.message(
        "user",
        "Dana, can you check the header too?",
        json!({
            "clientMessageId": "sent-from-the-computer",
            "mentionedUserIds": [shared.teammate_user_id],
            "details": selection,
            "runtimePreference": shared.runs_on_the_computer(),
        }),
    );
    let step = shared.message(
        "assistant",
        "npm test",
        json!({
            "messageType": "command",
            "agent": { "handle": "octo", "displayName": "Octo" },
            "details": {
                "kind": "codex_command",
                "runtimeId": shared.computer_id,
                "runtime_id": shared.computer_id,
                "event": { "item": { "command": "npm test", "exitCode": 0 } },
                "files": [{ "path": "README.md", "originRuntimeId": shared.computer_id }],
            },
            "leaseMetrics": { "leasedByRuntimeId": shared.computer_id, "leaseAttempts": 1 },
        }),
    );
    let for_a_teammate = [
        json!({
            "clientMessageId": "sent-from-the-computer",
            "mentionedUserIds": [shared.teammate_user_id],
            "details": { "kind": "runtime_selection", "source": "conversation" },
        }),
        json!({
            "messageType": "command",
            "agent": { "handle": "octo", "displayName": "Octo" },
            "details": {
                "kind": "codex_command",
                "event": { "item": { "command": "npm test", "exitCode": 0 } },
                "files": [{ "path": "README.md" }],
            },
            "leaseMetrics": { "leaseAttempts": 1 },
        }),
    ];
    for (message, expected) in [&sent, &step].into_iter().zip(for_a_teammate) {
        publish_conversation_message_event(&state.events, message);
        let whole = readers.owner.next("conversation.message_created").await?;
        assert_eq!(whole["data"]["metadata"], message.metadata);

        let shown = readers
            .teammate
            .next("conversation.message_created")
            .await?;
        assert_eq!(shown["data"]["metadata"], expected);
        assert_eq!(shown["conversation_id"], whole["conversation_id"]);
        for part in ["id", "role", "content", "createdBy", "createdAt"] {
            assert_eq!(shown["data"][part], whole["data"][part], "{part}");
        }
    }

    let renamed = json!({
        "title": "Header work",
        "runtimePreference": shared.runs_on_the_computer(),
    });
    shared.update_chat(&state, shared.space.conversation_id, renamed.clone());
    let whole = readers.owner.next("conversation.updated").await?;
    assert_eq!(whole["data"]["metadata"], renamed);
    let shown = readers.teammate.next("conversation.updated").await?;
    assert_eq!(shown["data"]["metadata"], json!({ "title": "Header work" }));

    let received = serde_json::to_string(&readers.teammate.seen)?;
    assert!(!received.contains(&shared.computer_id.to_string()));
    assert!(!received.contains(COMPUTER_NAME));

    drop(readers);
    shared.remove(&pool).await
}

/// Leaving out the computer lets no one past the chat's own access, and says
/// nothing of an event that is about the computer rather than the chat. The
/// owner of a chat that remembers a computer since removed gets its changes
/// too.
#[tokio::test]
async fn leaving_out_the_computer_opens_nothing_else() -> anyhow::Result<()> {
    let Some(pool) = setup_origin_test_pool().await? else {
        eprintln!("skipping shared chat event access test: TEST_DATABASE_URL not set");
        return Ok(());
    };
    ensure_conversation_event_test_tables(&pool).await?;
    let shared = insert_shared_space(&pool).await?;
    let private_conversation_id = Uuid::new_v4();
    pool.get()
        .await?
        .execute(
            "insert into conversations (id, project_id, created_by, metadata, visibility)
             values ($1, $2, $3, '{}'::jsonb, 'private')",
            &[
                &private_conversation_id,
                &shared.space.project_id,
                &shared.space.owner_user_id,
            ],
        )
        .await?;
    let state = build_test_state(pool.clone(), burst_config("shared-chat-event-access"));
    let mut readers = Readers::open(&state, &shared).await?;

    let mut private = shared.message(
        "user",
        "Only for me",
        json!({ "runtimePreference": shared.runs_on_the_computer() }),
    );
    private.conversation_id = private_conversation_id;
    publish_conversation_message_event(&state.events, &private);
    shared.update_chat(
        &state,
        private_conversation_id,
        json!({ "runtimePreference": shared.runs_on_the_computer() }),
    );
    for kind in ["runtime.preference_updated", "preview.session"] {
        publish_controller_event_with_conversation(
            &state.events,
            kind,
            Some(shared.space.project_id),
            None,
            Some(shared.space.conversation_id),
            None,
            None,
            shared.runs_on_the_computer(),
        );
    }
    let removed = json!({ "runtimeId": Uuid::new_v4(), "displayName": "Old laptop" });
    shared.update_chat(
        &state,
        shared.space.conversation_id,
        json!({ "title": "After the move", "runtimePreference": removed }),
    );

    for (reader, before) in [
        (
            &mut readers.owner,
            vec![
                "conversation.message_created",
                "conversation.updated",
                "runtime.preference_updated",
                "preview.session",
            ],
        ),
        (&mut readers.teammate, vec![]),
    ] {
        for kind in &before {
            reader.next(kind).await?;
        }
        let shown = reader.next("conversation.updated").await?;
        assert_eq!(
            shown["data"]["metadata"],
            json!({ "title": "After the move" })
        );
        assert_eq!(reader.seen.len(), before.len() + 1, "{:?}", reader.seen);
    }

    drop(readers);
    shared.remove(&pool).await
}
