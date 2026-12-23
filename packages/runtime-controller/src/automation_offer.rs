//! Trusted, one-shot controller provisioner. There is intentionally no HTTP
//! route for issuing offers. The runtime cannot select a provider or a target.
use super::support;
use crate::automation_github::{self, GithubTarget};
use crate::config::{database_tls, PgConnectionManager, PgPool};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::io::Read;
use tokio_postgres::Transaction;
use uuid::Uuid;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    pub(crate) request_id: Uuid,
    automation_id: Uuid,
    project_id: Uuid,
    owner_id: Uuid,
    github: GithubTarget,
}

#[derive(Debug)]
pub(crate) enum IssueError {
    Unavailable,
    CommitUnknown,
}

impl From<tokio_postgres::Error> for IssueError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable
    }
}

const ACTION: &str = "github.repository.metadata.read";

// Take the same automation lock used by owner consent. No database lock
// or connection is held across GitHub requests. Check again in a separate
// statement after taking the lock to observe any grants serialized before it.
async fn check_destination(
    tx: &Transaction<'_>,
    s: &Selection,
) -> Result<(DateTime<Utc>, DateTime<Utc>), IssueError> {
    tx.batch_execute(
        "set transaction isolation level read committed;
                      set local row_security = off;
                      set local statement_timeout = '5s';
                      set local lock_timeout = '1s'",
    )
    .await?;
    let task = tx
        .query_opt(
            "select a.updated_at, a.conversation_id, a.metadata ? 'supportSubscription' as pinned
           from public.automations a join public.projects p on p.id=a.project_id
          where a.id=$1 and a.user_id=$2 and a.project_id=$3 and a.user_id=p.owner_user_id
            and a.status='paused' and a.result_visibility='private' and a.mode='prompt'
            and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
          for update of a for share of p nowait",
            &[&s.automation_id, &s.owner_id, &s.project_id],
        )
        .await?
        .ok_or(IssueError::Unavailable)?;
    if task.get::<_, bool>("pinned")
        || support::is_bound(tx, s.automation_id)
            .await
            .map_err(|_| IssueError::Unavailable)?
    {
        let thread = task
            .get::<_, Option<Uuid>>("conversation_id")
            .ok_or(IssueError::Unavailable)?;
        support::require_private_thread(tx, s.project_id, s.owner_id, thread)
            .await
            .map_err(|_| IssueError::Unavailable)?;
    }
    let clock = tx
        .query_opt(
            "select clock_timestamp() where
             not exists (select from public.support_automation_routes
                          where automation_id=$1 and retired_at is not null)
         and not exists (select from public.automation_connections
                          where automation_id=$1 and action=$2 and revoked_at is null)
         and not exists (select from public.automation_connection_offers
                          where id=$3 or (automation_id=$1 and action=$2 and connection_id is null
                            and revoked_at is null and expires_at>clock_timestamp()))",
            &[&s.automation_id, &ACTION, &s.request_id],
        )
        .await?
        .ok_or(IssueError::Unavailable)?;
    Ok((task.get("updated_at"), clock.get(0)))
}

pub(crate) async fn issue(
    pool: &PgPool,
    s: &Selection,
    verify: impl AsyncFnOnce(&GithubTarget) -> Result<(), ()>,
) -> Result<Uuid, IssueError> {
    if [s.request_id, s.automation_id, s.owner_id, s.project_id]
        .iter()
        .any(Uuid::is_nil)
    {
        return Err(IssueError::Unavailable);
    }
    let (version, observed) = {
        let mut client = pool.get().await.map_err(|_| IssueError::Unavailable)?;
        let tx = client.transaction().await?;
        let initial = check_destination(&tx, s).await?;
        tx.commit().await?;
        initial
    };

    let github = &s.github;
    verify(github).await.map_err(|_| IssueError::Unavailable)?;

    let mut client = pool.get().await.map_err(|_| IssueError::Unavailable)?;
    let tx = client.transaction().await?;
    if check_destination(&tx, s).await?.0 != version {
        return Err(IssueError::Unavailable);
    }
    // A revoke while we were reading GitHub must win even if the destination
    // has returned to the paused state. The original observation never slides.
    let inserted = tx.execute(
        "insert into public.automation_connection_offers
             (id, automation_id, owner_id, project_id, action, app_id, installation_id,
              account_id, repository_id, verified_at, expires_at)
         select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$10::timestamptz+interval '10 minutes'
          where $10::timestamptz between clock_timestamp()-interval '30 seconds' and clock_timestamp()
            and not exists (select from public.automation_connections
                 where automation_id=$2 and action=$5 and (revoked_at is null or revoked_at >= $10))
            and not exists (select from public.automation_connection_offers
                 where automation_id=$2 and action=$5 and revoked_at >= $10)
         on conflict do nothing",
        &[&s.request_id,&s.automation_id,&s.owner_id,&s.project_id,&ACTION,&github.app_id,
          &github.installation_id,&github.account_id,&github.repository_id,&observed],
    ).await?;
    if inserted != 1 {
        return Err(IssueError::Unavailable);
    }
    tx.commit().await.map_err(|_| IssueError::CommitUnknown)?;
    Ok(s.request_id)
}

// This runs before AppConfig (which can bootstrap a service user), tracing,
// listeners or background tasks. Only the trusted deployment supplies stdin,
// the database connection and the app key. Never pass them as process arguments.
pub(crate) async fn command() -> anyhow::Result<()> {
    let invalid = || anyhow::anyhow!("invalid GitHub metadata offer configuration");
    if std::env::args_os().count() != 2 {
        return Err(invalid());
    }
    let mut input = Vec::new();
    std::io::stdin()
        .take(8193)
        .read_to_end(&mut input)
        .map_err(|_| invalid())?;
    if input.len() > 8192 {
        return Err(invalid());
    }
    let selection: Selection = serde_json::from_slice(&input).map_err(|_| invalid())?;
    let key = std::env::var("INSTAFY_AUTOMATION_GITHUB_APP_PRIVATE_KEY").map_err(|_| invalid())?;
    if key.is_empty() || key.len() > 16384 {
        return Err(invalid());
    }
    let database = std::env::var("DATABASE_URL").map_err(|_| invalid())?;
    let manager = PgConnectionManager::new_from_stringlike(&database, database_tls())
        .map_err(|_| invalid())?;
    let pool = PgPool::builder()
        .max_size(1)
        .connection_timeout(std::time::Duration::from_secs(10))
        .build(manager)
        .await
        .map_err(|_| invalid())?;
    let id = issue(&pool, &selection, async |g| {
        automation_github::verify(g, key.as_bytes()).await
    })
    .await
    .map_err(|e| match e {
        IssueError::Unavailable => anyhow::anyhow!("GitHub metadata offer unavailable"),
        IssueError::CommitUnknown => {
            anyhow::anyhow!("offer commit outcome unknown, reconcile by request ID before retrying")
        }
    })?;
    println!("{}", serde_json::json!({"offerId":id}));
    Ok(())
}
