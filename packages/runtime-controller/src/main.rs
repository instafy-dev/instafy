use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::get;
use axum::Router;
use reqwest::Client;
use serde_json::json;
use tracing::{error, info};
use uuid::Uuid;

mod active_job_auth;
mod activity;
mod agent;
mod agent_contexts;
mod agent_write_scopes;
mod ai_agents;
mod ai_metering;
mod auth;
mod author_identity;
mod automation_github;
mod automations;
mod background_loops;
mod billing;
mod browser_hand_back;
mod browser_profile;
mod browser_shares;
mod browser_turn;
mod bug_reports;
mod change_undone;
mod chat_activity;
mod chat_attachments;
mod choice_question;
mod claude_code_lane;
mod claude_code_logins;
mod claude_material;
mod config;
mod connection_limit;
mod conversation_goals;
mod conversation_layout;
mod conversation_stop;
mod conversations;
mod cors;
mod credential_keys;
mod credential_labels;
mod credential_rotation;
mod credentials;
mod credits;
mod db_pool_headers;
mod desktop_updates;
mod dev;
mod device_auth;
mod device_grants;
mod diagnostics;
mod dispatch;
mod edge_downloads;
mod errors;
mod events;
mod geo;
mod git_events;
mod group_participation;
mod home;
mod imports;
mod integrations;
mod job_trigger;
mod jwks;
mod managed_web_search;
mod message_credits;
mod message_search;
mod message_stashes;
mod message_turns;
mod model_defaults;
mod multi_agent_plan;
mod multi_agent_settings;
mod my_profile;
mod notification_platform;
mod notifications;
mod operator_admin;
mod operator_metrics;
mod org_limits;
mod organization_deletion;
mod origins;
mod ota;
mod persistent;
mod previews;
mod project_ai_policy;
mod project_memory_origin;
mod project_work_cancellation;
mod projects;
mod provider_devices;
mod provider_identifiers;
mod provider_requests;
mod providers;
mod proxy_read;
mod rate_limit;
mod recommendations;
mod redaction;
mod redis_bus;
mod reply_references;
mod research_budget;
mod research_settings;
mod runs;
mod runtime;
mod secrets;
mod send_intents;
mod send_queue;
mod sign_in_room;
mod site_intent;
mod skills_discovery;
mod space_connections;
mod speech_proxy;
mod state;
mod system_turns;
mod task_usage;
mod telemetry;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_ai_metering_schema;
#[cfg(test)]
mod tests_browser_host;
#[cfg(test)]
mod tests_browser_view_lane;
#[cfg(test)]
mod tests_change_undone;
#[cfg(test)]
mod tests_chat_attachment_lease;
#[cfg(test)]
mod tests_chat_attachment_policies;
#[cfg(test)]
mod tests_claude_code_lane;
#[cfg(test)]
mod tests_completion_reply_first;
#[cfg(test)]
mod tests_deleted_space_fence;
#[cfg(test)]
mod tests_device_grants;
#[cfg(test)]
mod tests_hosted_runtime_billing;
#[cfg(test)]
mod tests_idle_lease_poll;
#[cfg(test)]
mod tests_job_trigger;
#[cfg(test)]
mod tests_lock_order;
#[cfg(test)]
mod tests_managed_ai_refund;
#[cfg(test)]
mod tests_managed_ai_web_search;
#[cfg(test)]
mod tests_managed_credential;
#[cfg(test)]
mod tests_message_credits;
#[cfg(test)]
mod tests_personal_org_slug;
#[cfg(test)]
mod tests_plan_claims;
#[cfg(test)]
mod tests_platform_job_record;
#[cfg(test)]
mod tests_presence_beat;
#[cfg(test)]
mod tests_provider_request_lifecycle;
#[cfg(test)]
mod tests_provider_space;
#[cfg(test)]
mod tests_round_trips;
#[cfg(test)]
mod tests_runtime_stop_fence;
#[cfg(test)]
mod tests_stopped_turn_report;
#[cfg(test)]
mod tests_tables_in_migrations;
#[cfg(test)]
mod tests_user_credential_policies;
#[cfg(test)]
mod tests_workspace_lease_after_stop;
mod tokens;
mod tunnels;
mod turn_rate_limit_retry;
mod typed_sql;
mod upstream_pacing;
mod user_input_requests;
mod utils;
mod workspace;

pub(crate) use config::AppConfig;
pub(crate) use errors::{
    bad_request, database_unavailable, forbidden, internal_error, not_found, too_many_requests,
    unauthorized, ApiError,
};
pub(crate) use projects::{
    ensure_project_access, ensure_project_write_access, load_project_record,
    parse_optional_uuid_param, resolve_scope, ProjectRecord, ScopeParams,
};
pub(crate) use state::{
    publish_controller_event, publish_controller_event_with_conversation, AppState,
    CredentialRefreshLocks, EventHub, LocalWorkspaceRegistry, RuntimeActivityTracker,
    RuntimePreferenceRegistry, RuntimeResourceUsageRegistry,
};
pub(crate) use utils::coerce_idle_ttl;

async fn lookup_service_runtime_user_id(
    pool: &crate::config::PgPool,
    email: &str,
) -> anyhow::Result<Option<Uuid>> {
    let normalized = email.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Ok(None);
    }

    let connection = pool
        .get()
        .await
        .map_err(|error| anyhow::anyhow!("failed to acquire database connection: {error}"))?;

    let row = connection
        .query_opt(
            "select id from auth.users where lower(email) = lower($1) limit 1",
            &[&normalized],
        )
        .await
        .map_err(|error| anyhow::anyhow!("failed to query auth.users: {error}"))?;

    Ok(row.map(|row| row.get(0)))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let command = std::env::args_os().nth(1);
    if command.as_deref() == Some(std::ffi::OsStr::new("--record-support-merge")) {
        return automations::command::record_merge().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-delivery")) {
        return automations::command::check_delivery().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-proposal")) {
        return automations::command::check_proposal().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-paused-support-submission")) {
        return automations::command::check_paused_submission().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--pause-support-submission")) {
        return automations::command::pause_submission().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--resolve-support-save")) {
        return automations::command::resolve_save().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-submission")) {
        return automations::command::check_submission().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-connection")) {
        return automations::command::check_connection().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-destination")) {
        return automations::command::check_destination().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--check-support-assignment")) {
        return automations::command::check_assignment().await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--issue-github-metadata-offer")) {
        return automations::offer::command().await;
    }
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_target(false)
        .init();

    // Configuration performs blocking HTTP work, including service-user bootstrap.
    // Keep its blocking clients outside Tokio's async execution context.
    let mut config = tokio::task::spawn_blocking(AppConfig::from_env)
        .await
        .map_err(|_| anyhow::anyhow!("controller configuration task failed"))??;
    // A preview domain that overlaps Studio's, the API's or public tunnels'
    // would let any previewed site set cookies they trust.
    previews::check_preview_domain(&config)?;
    // Runtimes run a model job only on the proxy grant signed here for it.
    auth::check_proxy_signing_secret(&config)?;
    if let Some(warning) = config.previews.tunnel_domain_warning() {
        tracing::warn!("{warning}");
    }
    if let Some(warning) = config.own_machines_warning() {
        tracing::warn!("{warning}");
    }
    let pool = config.build_pool().await?;

    // Hosted workspaces are git-canonical working copies on an ephemeral node
    // disk; the git remote is the ONLY durable copy. Without it, a controller
    // replacement silently destroys every hosted working tree.
    if config.git_remote_base_url.is_none() && !config.dev_mode {
        tracing::error!(
            "GIT_REMOTE_BASE_URL is not set: hosted workspaces have NO durable backing and will be \
             lost on node replacement. Configure the git service remote base before serving users."
        );
    }

    if config.service_runtime_user_id.is_none() {
        let service_runtime_user_email = std::env::var("SERVICE_RUNTIME_USER_EMAIL")
            .ok()
            .map(|raw| raw.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "service-runtime@instafy.dev".to_string());
        match lookup_service_runtime_user_id(&pool, &service_runtime_user_email).await {
            Ok(Some(id)) => {
                config.service_runtime_user_id = Some(id);
                info!(service_runtime_user_id = %id, "resolved SERVICE_RUNTIME_USER_ID from database");
            }
            Ok(None) => {
                tracing::warn!(
                    service_runtime_user_email = %service_runtime_user_email,
                    "SERVICE_RUNTIME_USER_ID is unset and auth.users does not contain the service runtime user; runtime agents may not sync workspace changes."
                );
            }
            Err(error) => {
                tracing::warn!(
                    ?error,
                    "failed to resolve SERVICE_RUNTIME_USER_ID from database; runtime agents may not sync workspace changes."
                );
            }
        }
    }

    info!(
        strict_mode = config.strict_mode,
        dev_isolation_mode = config.dev_isolation_mode,
        dev_mode = config.dev_mode,
        has_service_role_key = config.supabase_service_role_key.is_some(),
        has_service_runtime_user_id = config.service_runtime_user_id.is_some(),
        jwks_refresh_seconds = config.supabase_jwks_refresh_seconds,
        jwks_on_demand_interval_seconds = config.supabase_jwks_on_demand_interval_seconds,
        auto_create_projects = config.auto_create_projects,
        redis_event_bus = config.redis_url.is_some(),
        redis_namespace = config.redis_namespace.as_deref(),
        redis_events_channel = config.redis_events_channel.as_deref(),
        dev_project_registry = config
            .dev_project_registry_path
            .as_ref()
            .map(|p| p.to_string_lossy().to_string()),
        "controller configuration loaded"
    );
    let http_client = Client::builder()
        .user_agent("instafy-runtime-controller")
        .build()?;
    let origin_proxy_client = proxy_read::origin_proxy_client()?;
    let (events, redis_event_bus) = match config.redis_url.clone() {
        Some(redis_url) => {
            let channel = config
                .redis_events_channel
                .clone()
                .unwrap_or_else(|| "instafy:controller:events".to_string());
            let (outbound_tx, outbound_rx) = tokio::sync::mpsc::channel(2048);
            (
                EventHub::new_with_outbound(outbound_tx),
                Some((redis_url, channel, outbound_rx)),
            )
        }
        None => (EventHub::new(), None),
    };
    // Follow mode's views cross nodes on their own channel and queue, so a
    // 10 Hz presentation never competes with chat events for the event bus.
    let (follow, follow_bus) = match config.redis_url.clone() {
        Some(redis_url) => {
            let namespace = config
                .redis_namespace
                .clone()
                .unwrap_or_else(|| "instafy".to_string());
            let (outbound_tx, outbound_rx) = previews::FollowHub::bus_channel();
            (
                previews::FollowHub::new(events.clone(), Some(outbound_tx)),
                Some((
                    redis_url,
                    format!("{namespace}:controller:follow"),
                    outbound_rx,
                )),
            )
        }
        None => (previews::FollowHub::new(events.clone(), None), None),
    };
    let runtime_activity = RuntimeActivityTracker::new(config.runtime_idle_release_seconds);
    let provider_registry = providers::build_provider_registry(&config, &pool).await?;
    let tunnel_broker = tunnels::build_tunnel_broker(&config, http_client.clone())?;
    let state = AppState {
        config: config.clone(),
        pool: pool.clone(),
        rate_limiter: rate_limit::RateLimiter::new(),
        connection_limiter: connection_limit::ConnectionLimiter::new(),
        events,
        follow,
        http_client,
        origin_proxy_client,
        runtime_activity: runtime_activity.clone(),
        local_workspaces: LocalWorkspaceRegistry::new(),
        runtime_preferences: RuntimePreferenceRegistry::new(),
        runtime_resource_usage: RuntimeResourceUsageRegistry::new(),
        provider_registry,
        tunnel_broker,
        device_auth_sessions: device_auth::DeviceAuthRegistry::new(),
        ota_registry: ota::OtaRegistry::new_postgres(pool.clone()),
        desktop_update_registry: desktop_updates::DesktopUpdateRegistry::new_postgres(pool.clone()),
        credential_refresh_locks: CredentialRefreshLocks::new(),
        runtime_drain: crate::runtime::RuntimeDrainState::default(),
    };

    if let Err(error) =
        credentials::ensure_managed_ai_proxy_ready(&state.http_client, &state.config).await
    {
        let error_message = error.to_string();
        if let Err(report_error) = bug_reports::record_system_bug_report(
            &state,
            bug_reports::SystemBugReportInput {
                message: "Managed AI proxy startup check failed".to_string(),
                details: Some(error_message.clone()),
                project_id: None,
                runtime_id: None,
                run_id: None,
                conversation_id: None,
                priority: "urgent".to_string(),
                labels: vec![
                    "managed-ai".to_string(),
                    "proxy".to_string(),
                    "monitoring".to_string(),
                ],
                metadata: json!({
                    "source": "controller.startup",
                    "proxyBaseUrlConfigured": state.config.proxy_base_url.is_some(),
                }),
                logs: json!([
                    {
                        "kind": "managed_ai.proxy.startup_failed",
                        "error": error_message,
                    }
                ]),
                fingerprint: Some("managed_ai.proxy.startup".to_string()),
                dedupe_window_seconds: Some(15 * 60),
            },
        )
        .await
        {
            tracing::warn!(%report_error, "failed to record managed AI proxy startup issue");
        }
        return Err(error);
    }

    info!(
        tunnel_broker_enabled = state.tunnel_broker.is_some(),
        "tunnel broker configured"
    );

    if let Some((redis_url, channel, outbound_rx)) = redis_event_bus {
        redis_bus::spawn(redis_url, channel, state.events.clone(), outbound_rx);
    }
    if let Some((redis_url, channel, outbound_rx)) = follow_bus {
        redis_bus::spawn_follow(redis_url, channel, state.follow.clone(), outbound_rx);
    }

    if let Err(error) = origins::register_runtime_signing_key(&state).await {
        tracing::warn!(
            ?error,
            "failed to register runtime signing key; origin token validation may fail during blue/green overlap"
        );
    }

    workspace::spawn_workspace_watchers(&state);
    workspace::spawn_local_workspace_housekeeping(&state);
    origins::spawn_origin_presence_housekeeping(&state);
    automations::spawn_automation_scheduler(state.clone());
    conversation_goals::spawn_scheduler(state.clone());
    notification_platform::spawn_worker(state.clone());
    send_queue::spawn_send_queue_recovery_sweep(state.clone());
    // Retries hosted launches the organization runtime limit refused while
    // work is queued behind it; see runtime/limit_waits.rs.
    runtime::spawn_hosted_runtime_limit_wait_sweep(state.clone());

    let idle_state = state.clone();
    tokio::spawn(async move {
        let mut ticker =
            background_loops::staggered_interval(background_loops::IDLE_ACTIVITY_SWEEP);
        loop {
            ticker.tick().await;
            if let Err(error) = runtime::sweep_idle_activity(&idle_state).await {
                tracing::warn!(?error, "idle activity sweep failed");
            }
        }
    });

    // Telemetry/ephemeral-table retention, on its own slow ticker (separate from
    // the 10s idle sweep) so the periodic prunes are cheap and never compete with
    // the hot lifecycle path. High-volume telemetry and expired grants need only
    // short retention; lifecycle fencing evidence is retained by its pruner.
    let retention_state = state.clone();
    tokio::spawn(async move {
        let mut ticker = background_loops::staggered_interval(background_loops::RETENTION_PRUNE);
        loop {
            ticker.tick().await;
            if let Err(error) = runtime::prune_expired_runtime_events(&retention_state).await {
                tracing::warn!(?error, "runtime_events retention prune failed");
            }
            if let Err(error) = origins::prune_expired_access_grants(&retention_state.pool).await {
                tracing::warn!(?error, "origin_access_grants retention prune failed");
            }
            if let Err(error) = previews::prune_preview_sessions(&retention_state.pool).await {
                tracing::warn!(?error, "runtime_preview_sessions retention prune failed");
            }
        }
    });

    let billing_state = state.clone();
    tokio::spawn(async move {
        let mut ticker =
            background_loops::staggered_interval(background_loops::HOSTED_RUNTIME_CREDIT_SWEEP);
        let mut transient_failure_started_at = None;
        loop {
            ticker.tick().await;
            let error = runtime::sweep_hosted_runtime_credit_usage(&billing_state)
                .await
                .err();
            if let Some(error) = error {
                let error_message = error.to_string();
                tracing::warn!(error = %error_message, "hosted runtime credit sweep failed");
                if !runtime::should_report_hosted_runtime_credit_sweep_error(
                    &error,
                    &mut transient_failure_started_at,
                    std::time::Instant::now(),
                ) {
                    continue;
                }
                record_hosted_runtime_credit_sweep_failure(&billing_state, error_message).await;
            } else {
                runtime::reset_hosted_runtime_credit_sweep_pool_pressure(
                    &mut transient_failure_started_at,
                );
            }
        }
    });

    // The only JWKS fetches after startup. The refresher takes the validated
    // URL here, from the startup configuration, and owns it: requests signal
    // it through the cache and never fetch themselves. Its own supervisor
    // restarts it if it panics, so the handle is not kept.
    if config.supabase_jwks_refresh_enabled {
        jwks::JwksRefresher::new(
            config.supabase_jwks_url.clone(),
            config.supabase_jwks.clone(),
            jwks::JwksRefreshSchedule::new(
                Duration::from_secs(config.supabase_jwks_refresh_seconds),
                Duration::from_secs(config.supabase_jwks_on_demand_interval_seconds),
            ),
        )?
        .spawn();
    }

    let cors = cors::controller_cors_layer();

    let mut app = Router::new()
        .route(
            "/healthz",
            get(|State(state): State<AppState>| async move {
                let mut headers = HeaderMap::new();
                let pool_snapshot = db_pool_headers::DbPoolSnapshot::new(
                    state.config.database_pool_size,
                    &state.pool.state(),
                );
                headers.insert(
                    "x-instafy-has-service-runtime-user-id",
                    HeaderValue::from_static(if state.config.service_runtime_user_id.is_some() {
                        "1"
                    } else {
                        "0"
                    }),
                );
                headers.insert(
                    "x-instafy-has-service-role-key",
                    HeaderValue::from_static(if state.config.supabase_service_role_key.is_some() {
                        "1"
                    } else {
                        "0"
                    }),
                );
                // Without the keyring, saves keep the origin's own identity
                // (see author_identity.rs); this shows which one applies.
                headers.insert(
                    "x-instafy-has-author-pseudonym-keys",
                    HeaderValue::from_static(if state.config.author_pseudonym_keys.is_some() {
                        "1"
                    } else {
                        "0"
                    }),
                );
                if state.config.proxy_credential_lease_token.is_some() {
                    headers.insert(
                        "x-instafy-credential-lease-protocol",
                        HeaderValue::from_static("1"),
                    );
                }
                // Release tooling tells a controller that serves the node drain
                // routes apart from one that predates them by this header.
                headers.insert("x-instafy-runtime-drain", HeaderValue::from_static("1"));
                // And one whose running workspaces save their unfinished work
                // to canonical (rolling saves) apart from one that does not.
                let (name, value) = origins::workspace_persist::working_state_header(&state.config);
                headers.insert(name, value);
                db_pool_headers::insert_db_pool_headers(&mut headers, &pool_snapshot);
                (StatusCode::OK, headers)
            }),
        )
        .merge(diagnostics::router())
        .merge(runtime::router())
        .merge(billing::router())
        .merge(bug_reports::router())
        .merge(dispatch::router())
        .merge(automations::router())
        .merge(home::router())
        .merge(space_connections::router())
        .merge(recommendations::router())
        .merge(projects::router())
        .merge(project_ai_policy::router())
        .merge(multi_agent_settings::router())
        .merge(my_profile::router())
        .merge(research_settings::router())
        .merge(research_budget::router())
        .merge(managed_web_search::router())
        .merge(persistent::router())
        .merge(browser_shares::router())
        .merge(imports::router())
        .merge(integrations::router())
        .merge(providers::router())
        .merge(provider_devices::router())
        .merge(device_grants::router())
        .merge(provider_requests::router())
        .merge(agent::router())
        .merge(agent_contexts::router())
        .merge(ai_agents::router())
        .merge(claude_code_logins::router())
        .merge(origins::router())
        .merge(speech_proxy::router())
        .merge(credits::router())
        .merge(credentials::router())
        .merge(credential_rotation::router())
        .merge(secrets::router())
        .merge(browser_profile::router())
        .merge(skills_discovery::router())
        .merge(device_auth::router())
        .merge(conversations::router())
        .merge(change_undone::router())
        .merge(message_search::router())
        .merge(message_stashes::router())
        .merge(conversation_layout::router())
        .merge(send_intents::router())
        .merge(user_input_requests::router())
        .merge(send_queue::router())
        .merge(notifications::router())
        .merge(notification_platform::router())
        .merge(activity::router())
        .merge(runs::router())
        .merge(workspace::router())
        .merge(ota::router())
        .merge(operator_admin::router())
        .merge(operator_metrics::router())
        .merge(desktop_updates::router())
        .merge(edge_downloads::router())
        .merge(telemetry::router())
        .merge(events::router())
        .merge(git_events::router())
        .merge(tunnels::router())
        .merge(previews::router());
    app = app.merge(auth::router());
    app = app.merge(dev::router(config.dev_project_registry_path.clone()));

    let app = app.with_state(state).layer(cors);

    // Prefer an IPv6 listener when available so `localhost` (often ::1) works in browsers,
    // while still accepting IPv4 loopback connections on platforms with dual-stack sockets.
    let addr_v6 = SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 0], config.port));
    let addr_v4 = SocketAddr::from(([0, 0, 0, 0], config.port));

    let listener_v6 = match tokio::net::TcpListener::bind(addr_v6).await {
        Ok(listener) => Some(listener),
        Err(error) => {
            tracing::warn!(%error, %addr_v6, "failed to bind IPv6 listener");
            None
        }
    };

    // If the IPv6 socket is dual-stack, binding IPv4 will fail with "address in use". That's fine.
    let listener_v4 = match tokio::net::TcpListener::bind(addr_v4).await {
        Ok(listener) => Some(listener),
        Err(error) => {
            tracing::debug!(%error, %addr_v4, "failed to bind IPv4 listener");
            None
        }
    };

    match (listener_v6, listener_v4) {
        (Some(v6), Some(v4)) => {
            info!(%addr_v6, %addr_v4, "runtime-controller listening");
            let server_v6 = axum::serve(v6, app.clone().into_make_service());
            let server_v4 = axum::serve(v4, app.into_make_service());
            if let Err(error) = tokio::try_join!(server_v6, server_v4)
                .map(|_| ())
                .map_err(|e| e)
            {
                error!(%error, "controller server exited with error");
                return Err(error.into());
            }
        }
        (Some(v6), None) => {
            info!(%addr_v6, "runtime-controller listening");
            if let Err(error) = axum::serve(v6, app.into_make_service()).await {
                error!(%error, "controller server exited with error");
                return Err(error.into());
            }
        }
        (None, Some(v4)) => {
            info!(%addr_v4, "runtime-controller listening");
            if let Err(error) = axum::serve(v4, app.into_make_service()).await {
                error!(%error, "controller server exited with error");
                return Err(error.into());
            }
        }
        (None, None) => {
            tracing::error!(
                port = config.port,
                "failed to bind runtime-controller listener on both IPv6 and IPv4"
            );
            return Err(anyhow::anyhow!(
                "failed to bind runtime-controller listener on port {}",
                config.port
            ));
        }
    }

    Ok(())
}

async fn record_hosted_runtime_credit_sweep_failure(state: &AppState, error_message: String) {
    if let Err(report_error) = bug_reports::record_system_bug_report(
        state,
        bug_reports::SystemBugReportInput {
            message: "Hosted runtime credit sweep failed".to_string(),
            details: Some(error_message.clone()),
            project_id: None,
            runtime_id: None,
            run_id: None,
            conversation_id: None,
            priority: "high".to_string(),
            labels: vec![
                "billing".to_string(),
                "runtime".to_string(),
                "monitoring".to_string(),
            ],
            metadata: json!({
                "source": "runtime.credit_sweep",
            }),
            logs: json!([
                {
                    "kind": "runtime.credit_sweep.failed",
                    "error": error_message,
                }
            ]),
            fingerprint: Some("runtime.credit_sweep.failed".to_string()),
            dedupe_window_seconds: Some(15 * 60),
        },
    )
    .await
    {
        tracing::warn!(
            %report_error,
            "failed to record hosted runtime credit sweep issue"
        );
    }
}
