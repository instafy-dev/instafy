//! Turns that settle their credits while a message is sent in their chat, on
//! the migrated database. A send locks the chat, asks the proxy, and only then
//! locks the team's credit balance. A turn that locked the balance first and
//! then waited for the chat deadlocked with it, and Postgres failed one of the
//! two. The order is at `crate::conversations::lock_conversations_for_writes`.

use std::fmt::Debug;
use std::future::Future;
use std::time::Duration;

use anyhow::Context;
use axum::body::Body;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{Request, StatusCode};
use tower::ServiceExt;
use uuid::Uuid;

use crate::group_participation::{
    cancel_covered_default_octo_job, ArithmeticCoverage, ArithmeticCoverageAction,
};
use crate::tests::{eventually, lease_job_to_space_runtime, sql, sql_one};
use crate::tests_managed_ai_refund::{seed_reserved_managed_ai_prompt, ReservedManagedAiPrompt};

/// The ways a turn ends without an answer, so that its reserve goes back: the
/// proxy refuses it, its machine stops, or a person stops it.
const ENDS: [(&str, &str); 5] = [
    (
        "/agent/complete",
        r#"{"job_id": "{job}", "outcome": "failed", "error_message": "unexpected status 401 Unauthorized"}"#,
    ),
    (
        "/agent/complete",
        r#"{"job_id": "{job}", "outcome": "failed", "error_message": "The machine stopped."}"#,
    ),
    ("/conversations/{thread}/stop", r#"{"jobIds": ["{job}"]}"#),
    ("/conversations/{thread}/interrupt", "{}"),
    ("/jobs/{job}/cancel", "{}"),
];

/// Runs `test` for each of `cases`, each with a turn of its own on Instafy AI:
/// a retry Instafy started by itself, in a thread of a chat. `test` gets the
/// thread, the chat and the case.
pub(crate) async fn for_each_case<C: Copy + Debug>(
    cases: impl IntoIterator<Item = C>,
    test: impl AsyncFn(&ReservedManagedAiPrompt, Uuid, Uuid, C) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    for case in cases {
        let Some(fixture) = seed_reserved_managed_ai_prompt("lock-order").await? else {
            eprintln!("skipping a lock order test: TEST_DATABASE_URL not set");
            return Ok(());
        };
        let result: anyhow::Result<()> = async {
            let (thread, chat) = move_turn_into_a_thread(&fixture).await?;
            test(&fixture, thread, chat, case).await
        }
        .await;
        let cleanup = fixture.cleanup().await;
        result.with_context(|| format!("{case:?}"))?;
        cleanup?;
    }
    Ok(())
}

async fn move_turn_into_a_thread(
    fixture: &ReservedManagedAiPrompt,
) -> anyhow::Result<(Uuid, Uuid)> {
    let pool = &fixture.pool;
    let thread = Uuid::new_v4();
    let chat: Uuid = sql_one(
        pool,
        "insert into conversations (
             id, project_id, created_by, visibility,
             parent_conversation_id, root_conversation_id, thread_kind
         )
         select $1::uuid, project_id, $2::uuid, 'public', id, id, 'thread'
           from conversations
          where id = (select conversation_id from agent_jobs where id = $3)
         returning root_conversation_id",
        &[&thread, &fixture.owner_user_id, &fixture.job_id],
    )
    .await?;
    for (table, id) in [
        ("agent_jobs", fixture.job_id),
        ("runs", fixture.run_id),
        ("prompts", fixture.prompt_id),
    ] {
        sql(
            pool,
            &format!("update {table} set conversation_id = $2 where id = $1"),
            &[&id, &thread],
        )
        .await?;
    }
    sql(
        pool,
        "update agent_jobs
            set payload = jsonb_set(
                    payload || jsonb_build_object('conversation_id', $2::uuid),
                    '{metadata,automaticRetry}', '{\"version\": 1}'::jsonb)
          where id = $1",
        &[&fixture.job_id, &thread],
    )
    .await?;
    Ok((thread, chat))
}

/// Runs `writer` while a send holds `chat`, as a dispatch does while it asks
/// the proxy. Once `writer` waits for it, the send locks the team's credit
/// balance, as its reserve does, and commits.
pub(crate) async fn beside_a_send<T>(
    fixture: &ReservedManagedAiPrompt,
    chat: Uuid,
    writer: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    let mut connection = fixture.pool.get().await?;
    let send = connection.transaction().await?;
    let pid: i32 = send.query_one("select pg_backend_pid()", &[]).await?.get(0);
    send.query_one(
        "select 1 from conversations where id = $1 for update",
        &[&chat],
    )
    .await?;
    let finish_send = async {
        eventually("the turn to wait for the send", || async {
            let waiting: bool = sql_one(
                &fixture.pool,
                "select exists(select 1 from pg_stat_activity
                                where $1 = any(pg_blocking_pids(pid)))",
                &[&pid],
            )
            .await?;
            Ok(waiting.then_some(()))
        })
        .await?;
        send.query_one(
            "select 1 from org_credit_balances where org_id = $1 for update",
            &[&fixture.org_id],
        )
        .await?;
        send.commit().await?;
        anyhow::Ok(())
    };
    let (written, ()) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::try_join!(writer, finish_send)
    })
    .await??;
    Ok(written)
}

/// Posts `body` to `uri`, where `{thread}` and `{job}` stand for the turn's: to
/// an agent route as the runtime that holds the turn, else as the chat's owner.
async fn post(
    fixture: &ReservedManagedAiPrompt,
    thread: Uuid,
    (uri, body): (&str, &str),
) -> anyhow::Result<()> {
    let fill = |template: &str| {
        template
            .replace("{thread}", &thread.to_string())
            .replace("{job}", &fixture.job_id.to_string())
    };
    let runtime_token = lease_job_to_space_runtime(
        &fixture.pool,
        &fixture.config,
        &fixture.project_id,
        &fixture.job_id,
    )
    .await?;
    let (routes, token) = if uri.starts_with("/agent/") {
        (crate::agent::router(), runtime_token)
    } else {
        let owner = crate::auth::issue_controller_token(&fixture.config, &fixture.owner_user_id)
            .map_err(|(status, _)| anyhow::anyhow!("no token for the owner: {status}"))?;
        (crate::conversations::router(), owner.token)
    };
    let request = Request::post(fill(uri))
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::from(fill(body)))?;
    let status = routes
        .with_state(fixture.state.clone())
        .oneshot(request)
        .await?
        .status();
    anyhow::ensure!(status == StatusCode::OK, "answered {status}");
    Ok(())
}

/// Checks that the ledger has the turn's `kind` row: `managed-ai-prompt` is its
/// reserve, `managed-ai-refund` the reserve given back.
pub(crate) async fn ensure_on_the_ledger(
    fixture: &ReservedManagedAiPrompt,
    kind: &str,
) -> anyhow::Result<()> {
    let key = format!("{kind}:{}", fixture.prompt_id);
    let found: bool = sql_one(
        &fixture.pool,
        "select exists(select 1 from org_credit_ledger where idempotency_key = $1)",
        &[&key],
    )
    .await?;
    anyhow::ensure!(found, "no {key} on the ledger");
    Ok(())
}

#[tokio::test]
async fn a_turn_that_gives_its_reserve_back_finishes_beside_a_send_in_its_chat(
) -> anyhow::Result<()> {
    for_each_case(ENDS, async |fixture, thread, chat, end| {
        beside_a_send(fixture, chat, post(fixture, thread, end)).await?;
        ensure_on_the_ledger(fixture, "managed-ai-refund").await
    })
    .await
}

/// A message or a worker that names a turn holds a key-share lock on its run,
/// prompt and job, and can itself be waiting for the chat. The turn's end locks
/// the chat, so it must not wait for the other.
#[tokio::test]
async fn a_turns_end_does_not_wait_for_rows_that_only_name_the_turn() -> anyhow::Result<()> {
    for_each_case(ENDS, async |fixture, thread, _, end| {
        let mut connection = fixture.pool.get().await?;
        let naming = connection.transaction().await?;
        naming
            .query_one(
                "select 1 from agent_jobs, runs, prompts
                  where agent_jobs.id = $1 and runs.id = $2 and prompts.id = $3
                    for key share",
                &[&fixture.job_id, &fixture.run_id, &fixture.prompt_id],
            )
            .await?;
        tokio::time::timeout(Duration::from_secs(10), post(fixture, thread, end))
            .await
            .context("the end waited for a row that only names its turn")??;
        naming.commit().await?;
        ensure_on_the_ledger(fixture, "managed-ai-refund").await
    })
    .await
}

/// An evaluation reserves nothing until it answers, with a message or at its
/// end.
#[tokio::test]
async fn an_evaluations_first_answer_finishes_beside_a_send_in_its_chat() -> anyhow::Result<()> {
    let answers = [
        (
            "/agent/message",
            r#"{"job_id": "{job}", "content": "Keep it.", "message_type": "status", "metadata": {"kind": "agent_message"}}"#,
        ),
        (
            "/agent/complete",
            r#"{"job_id": "{job}", "outcome": "succeeded", "summary": "Keep it."}"#,
        ),
    ];
    for_each_case(answers, async |fixture, thread, chat, answer| {
        sql(
            &fixture.pool,
            "update agent_jobs
                set payload = jsonb_set(payload, '{metadata}',
                        (payload -> 'metadata') - 'automaticRetry'
                            || '{\"managedAiUsed\": false, \"managedAiBillingDeferred\": true}'::jsonb)
              where id = $1",
            &[&fixture.job_id],
        )
        .await?;
        sql(
            &fixture.pool,
            "delete from org_credit_ledger where idempotency_key = $1",
            &[&format!("managed-ai-prompt:{}", fixture.prompt_id)],
        )
        .await?;
        beside_a_send(fixture, chat, post(fixture, thread, answer)).await?;
        ensure_on_the_ledger(fixture, "managed-ai-prompt").await
    })
    .await
}

/// A person's answer to the question Octo is on cancels Octo's turn before it
/// is written into the chat itself.
#[tokio::test]
async fn an_answer_that_covers_octos_turn_finishes_beside_a_send_in_its_chat() -> anyhow::Result<()>
{
    for_each_case([()], async |fixture, thread, chat, ()| {
        sql(
            &fixture.pool,
            "update agent_jobs
                set payload = jsonb_set(payload, '{metadata,agent}', '{\"handle\": \"octo\"}'::jsonb)
              where id = $1",
            &[&fixture.job_id],
        )
        .await?;
        let answer = async {
            let mut connection = fixture.pool.get().await?;
            let transaction = connection.transaction().await?;
            transaction
                .query_one(
                    "select 1 from conversations where id = $1 for update",
                    &[&thread],
                )
                .await?;
            cancel_covered_default_octo_job(
                &transaction,
                &fixture.project_id,
                &thread,
                ArithmeticCoverage {
                    action: ArithmeticCoverageAction::CancelActiveOcto,
                    message_id: Uuid::new_v4(),
                    run_id: fixture.run_id,
                    job_id: fixture.job_id,
                },
            )
            .await
            .map_err(|(status, error)| anyhow::anyhow!("{status}: {}", error.0.message))?;
            transaction
                .execute(
                    "update conversations set updated_at = now() where id = $1",
                    &[&chat],
                )
                .await?;
            transaction.commit().await?;
            anyhow::Ok(())
        };
        beside_a_send(fixture, chat, answer).await?;
        ensure_on_the_ledger(fixture, "managed-ai-refund").await
    })
    .await
}
