//! One-shot commands run before AppConfig, tracing, listeners and background
//! tasks. Only the trusted deployment supplies stdin and the database URL.
//! No operation accepts a connection string or credentials from stdin.
use crate::config::{database_tls, PgConnectionManager, PgPool};
use std::io::Read;

fn invalid() -> anyhow::Error {
    anyhow::anyhow!("invalid automation command configuration")
}

pub(super) fn input<T: serde::de::DeserializeOwned>() -> anyhow::Result<T> {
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
    serde_json::from_slice(&input).map_err(|_| invalid())
}

pub(super) async fn pool() -> anyhow::Result<PgPool> {
    let database = std::env::var("DATABASE_URL").map_err(|_| invalid())?;
    let manager = PgConnectionManager::new_from_stringlike(&database, database_tls())
        .map_err(|_| invalid())?;
    PgPool::builder()
        .max_size(1)
        .connection_timeout(std::time::Duration::from_secs(10))
        .build(manager)
        .await
        .map_err(|_| invalid())
}

pub(crate) async fn check_destination() -> anyhow::Result<()> {
    let destination = input()?;
    let pool = pool().await?;
    let current = super::assignment::destination::check(&pool, &destination).await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn check_connection() -> anyhow::Result<()> {
    let packet = input()?;
    let key = super::offer::github_app_key()?;
    let pool = pool().await?;
    let current = super::assignment::destination::check_connection(&pool, &packet, async |g| {
        crate::automation_github::verify(g, key.as_bytes()).await
    })
    .await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn check_assignment() -> anyhow::Result<()> {
    let assignment = input()?;
    let pool = pool().await?;
    let current = super::assignment::check_completed_assignment(&pool, &assignment).await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn resolve_save() -> anyhow::Result<()> {
    let submission = input()?;
    let pool = pool().await?;
    let save = super::assignment::resolve_save(&pool, submission)
        .await
        .map(|(lease_id, origin_id)| serde_json::json!({"leaseId":lease_id, "originId":origin_id}));
    println!("{}", serde_json::json!(save));
    Ok(())
}

pub(crate) async fn check_submission() -> anyhow::Result<()> {
    let submission = input()?;
    let pool = pool().await?;
    let current = super::assignment::check_single_submission(&pool, &submission).await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn pause_submission() -> anyhow::Result<()> {
    let submission = input()?;
    let pool = pool().await?;
    let current = super::assignment::pause_single_submission(&pool, &submission).await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn check_paused_submission() -> anyhow::Result<()> {
    let submission = input()?;
    let pool = pool().await?;
    let current = super::assignment::check_paused_submission(&pool, &submission).await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn check_proposal() -> anyhow::Result<()> {
    let proposal = input()?;
    let key = super::offer::github_app_key()?;
    let pool = pool().await?;
    let current = super::assignment::proposal::check(&pool, &proposal, async |g| {
        crate::automation_github::verify(g, key.as_bytes()).await
    })
    .await;
    println!("{}", serde_json::json!({"current":current}));
    Ok(())
}

pub(crate) async fn record_merge() -> anyhow::Result<()> {
    let change = input()?;
    let pool = pool().await?;
    let version = super::assignment::delivery::record_merge(&pool, &change)
        .await
        .map_err(|_| invalid())?;
    println!("{}", serde_json::json!({"linkedVersion":version}));
    Ok(())
}

pub(crate) async fn check_delivery() -> anyhow::Result<()> {
    let change = input()?;
    let pool = pool().await?;
    let version = super::assignment::delivery::check_delivery(&pool, &change)
        .await
        .map_err(|_| invalid())?;
    println!("{}", serde_json::json!({"linkedVersion":version}));
    Ok(())
}
