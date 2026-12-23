use std::collections::{HashMap, HashSet};
use std::future::pending;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use runtime_contracts::multi_agent::{AgentRuntimeSettings, NativeSubagentLimit};
use runtime_contracts::proxy_route::is_proxy_route_env_key;
use serde_json::json;
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::{Notify, watch};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{MissedTickBehavior, interval, sleep};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::active_turn_input::{
    ActiveTurnInputCancellation, ActiveTurnInputOutcome, ActiveTurnInputReceiver,
    ActiveTurnInputSender, active_turn_input_channel,
};
use crate::agent_executor::{AgentExecutor, TurnEnd, is_lease_lost};
use crate::config::Config;
use crate::controller::{
    AgentSecretInventoryItem, ControllerClient, JobSecrets, LeaseError, LeaseJob, Registration,
    SpaceDeleted,
};
use crate::job_cancel::JobCancelSignal;
use crate::job_runtime_settings::ReasoningGrant;
use crate::jobs::stopped_turn::StoppedTurnChanges;
use crate::jobs::{JobExecution, JobFailureWithArtifacts, JobProcessor};
use crate::origin::{OriginLaunchOverrides, OriginService};
use crate::personal_browser::validate_personal_browser_job_capability;
use crate::tunnels::{TunnelLifecycle, request_tunnel_assignment};

static JOB_PROCESS_ENV_LOCK: Lazy<AsyncMutex<()>> = Lazy::new(|| AsyncMutex::new(()));

fn runtime_reuse_is_safe() -> bool {
    crate::isolated_tool_worker::runtime_reuse_is_safe()
        && crate::codex::runtime_reuse_is_safe()
        && crate::claude_code::runtime_reuse_is_safe()
}

/// The exit status of a runtime-agent process that stopped because its space
/// was deleted. Desktop reads it to stop that runtime for good rather than
/// report a failure. No other exit of the process uses it.
pub const SPACE_DELETED_EXIT_CODE: i32 = 3;

/// How long a lazy browser host may take to stop at the runtime's shutdown.
const BROWSER_HOST_SHUTDOWN_BUDGET: Duration = Duration::from_secs(10);

/// How [`RuntimeAgent::run`] ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentExit {
    /// Shutdown was requested, the runtime was stopped, or the agent failed.
    Stopped,
    /// The controller refused the runtime because its space was deleted.
    /// The origin and tunnel are down and no job is left.
    SpaceDeleted,
}

/// Whether the process should exit once its space is deleted. A runtime a
/// provider launched for a lease waits instead: the controller has its
/// provider release the machine, and a hosted container that exits is only
/// started again. Desktop, the CLI and other self-hosted runtimes have no
/// one else to stop them.
pub fn exits_when_space_deleted(config: &Config) -> bool {
    config.runtime_lease_id.is_none()
}

pub struct RuntimeAgent {
    config: Config,
    shutdown: ShutdownSignal,
    secret_env_keys: Arc<Mutex<HashSet<String>>>,
}

/// A sticky, broadcast shutdown signal.
///
/// `Notify::notify_waiters` alone is edge-triggered: a signal received while the
/// lease loop is executing a job can be lost before the loop waits again. This
/// wrapper records cancellation so every current and future waiter observes it.
#[derive(Clone, Debug, Default)]
pub struct ShutdownSignal {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl ShutdownSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub async fn cancelled(&self) {
        loop {
            if self.is_cancelled() {
                return;
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

/// How often a running job heartbeats: every second, whatever the job. A job learns of a Stop (the
/// controller cancelled it) only from its next heartbeat or from a report the controller refuses,
/// so this is about how long a stopped turn can go on before it knows. Each heartbeat is one
/// request to the controller and one short transaction there (`agent_heartbeat`).
const JOB_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);

struct HeartbeatTask {
    stop_signal: ShutdownSignal,
    handle: JoinHandle<()>,
}

impl HeartbeatTask {
    fn spawn(
        client: Arc<ControllerClient>,
        registration: Registration,
        job_id: Uuid,
        lease_lost_signal: Option<JobCancelSignal>,
    ) -> Self {
        let stop_signal = ShutdownSignal::new();
        let stop_listener = stop_signal.clone();
        let lease_lost_signal = lease_lost_signal.clone();
        let handle = tokio::spawn(async move {
            // Frequent enough to learn of a Stop within about a second, and to keep the
            // controller-side runtime `last_seen_at` fresh (stale-runtime sweeps read it).
            let mut ticker = interval(JOB_HEARTBEAT_INTERVAL);
            ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

            let mut skip_first = true;
            loop {
                tokio::select! {
                    biased;
                    _ = stop_listener.cancelled() => {
                        break;
                    }
                    _ = ticker.tick() => {
                        if skip_first {
                            skip_first = false;
                            continue;
                        }

                        let heartbeat = tokio::select! {
                            biased;
                            _ = stop_listener.cancelled() => break,
                            result = client.heartbeat(&registration, job_id) => result,
                        };
                        if let Err(error) = heartbeat {
                            let message = error.to_string();
                            if message.contains("heartbeat lease lost") {
                                // How a Stop reaches a running job, most often: no fault.
                                info!(job_id = %job_id, %message, "job lease lost during heartbeat; stopping job");
                                if let Some(signal) = lease_lost_signal.as_ref() {
                                    signal.cancel();
                                }
                                break;
                            }
                            warn!(?error, job_id = %job_id, "periodic heartbeat failed");
                        }
                    }
                }
            }
        });

        Self {
            stop_signal,
            handle,
        }
    }

    async fn shutdown(self) {
        self.stop_signal.cancel();
        if let Err(error) = self.handle.await {
            if !error.is_cancelled() {
                warn!(?error, "heartbeat task ended unexpectedly");
            }
        }
    }
}

struct SecretsRefreshTask {
    stop_signal: ShutdownSignal,
    handle: JoinHandle<()>,
}

#[cfg(test)]
#[path = "agent_task_shutdown_tests.rs"]
mod task_shutdown_tests;

#[cfg(test)]
#[path = "agent_turn_tests.rs"]
mod turn_tests;

#[cfg(test)]
#[path = "agent_origin_cycle_tests.rs"]
mod origin_cycle_tests;

#[cfg(all(test, unix))]
#[path = "agent_claude_code_tests.rs"]
mod claude_code_tests;

#[cfg(test)]
#[path = "agent_proxy_route_tests.rs"]
mod proxy_route_tests;

struct JobInputTask {
    stop_signal: ShutdownSignal,
    cancellation: ActiveTurnInputCancellation,
    handle: JoinHandle<()>,
}

impl JobInputTask {
    fn spawn(
        client: Arc<ControllerClient>,
        registration: Registration,
        job_id: Uuid,
        mut sender: ActiveTurnInputSender,
        cancellation: ActiveTurnInputCancellation,
    ) -> Self {
        let stop_signal = ShutdownSignal::new();
        let stop_listener = stop_signal.clone();
        let task_cancellation = cancellation.clone();
        let handle = tokio::spawn(async move {
            let mut ticker = interval(Duration::from_millis(400));
            ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
            let mut readiness_advertised = false;
            let mut terminal_outcomes = HashMap::<Uuid, ActiveTurnInputOutcome>::new();
            loop {
                tokio::select! {
                    _ = stop_listener.cancelled() => break,
                    _ = ticker.tick() => {}
                    changed = sender.readiness_changed() => {
                        if !changed {
                            break;
                        }
                    }
                }

                let Some(active_turn_id) = sender.active_turn_id() else {
                    if readiness_advertised {
                        if let Err(error) = client
                            .clear_job_input_readiness(&registration, job_id)
                            .await
                        {
                            warn!(?error, job_id = %job_id, "failed to clear active-turn input readiness");
                        }
                        readiness_advertised = false;
                    }
                    continue;
                };

                let commands = match client
                    .poll_job_inputs(&registration, job_id, &active_turn_id)
                    .await
                {
                    Ok(commands) => {
                        readiness_advertised = true;
                        commands
                    }
                    Err(error) => {
                        let message = error.to_string();
                        if message.contains("status=401")
                            || message.contains("status=403")
                            || message.contains("status=409")
                        {
                            debug!(job_id = %job_id, %message, "active-turn input polling stopped");
                            break;
                        }
                        warn!(?error, job_id = %job_id, "active-turn input poll failed");
                        continue;
                    }
                };

                let Some(command) = commands.into_iter().next() else {
                    continue;
                };
                if let Some(cached_outcome) =
                    cached_terminal_job_input_outcome(&terminal_outcomes, &command.command_id)
                {
                    acknowledge_job_input_with_retry(
                        &client,
                        &registration,
                        job_id,
                        command.command_id,
                        cached_outcome,
                    )
                    .await;
                    continue;
                }
                if command.job_id != job_id || command.content.trim().is_empty() {
                    let error_message = if command.job_id != job_id {
                        "controller returned an active-turn input for a different job"
                    } else {
                        "controller returned an empty active-turn input"
                    };
                    let outcome = ActiveTurnInputOutcome::Rejected {
                        error_message: error_message.to_string(),
                    };
                    terminal_outcomes.insert(command.command_id, outcome.clone());
                    acknowledge_job_input_with_retry(
                        &client,
                        &registration,
                        job_id,
                        command.command_id,
                        outcome,
                    )
                    .await;
                    continue;
                }

                // Commands are claimed one at a time and the sender waits for
                // Codex's direct `steer_input` result. This preserves database
                // sequence order and never acknowledges mere HTTP receipt as
                // application to the model turn.
                let outcome = sender
                    .submit(command.command_id, command.content, command.target_turn_id)
                    .await;
                terminal_outcomes.insert(command.command_id, outcome.clone());
                acknowledge_job_input_with_retry(
                    &client,
                    &registration,
                    job_id,
                    command.command_id,
                    outcome,
                )
                .await;
            }
            if readiness_advertised {
                if let Err(error) = client
                    .clear_job_input_readiness(&registration, job_id)
                    .await
                {
                    warn!(?error, job_id = %job_id, "failed to clear active-turn input readiness at shutdown");
                }
            }
        });
        Self {
            stop_signal,
            cancellation: task_cancellation,
            handle,
        }
    }

    async fn shutdown(self) {
        self.cancellation.cancel();
        self.stop_signal.cancel();
        if let Err(error) = self.handle.await
            && !error.is_cancelled()
        {
            warn!(?error, "active-turn input task ended unexpectedly");
        }
    }
}

fn cached_terminal_job_input_outcome(
    outcomes: &HashMap<Uuid, ActiveTurnInputOutcome>,
    command_id: &Uuid,
) -> Option<ActiveTurnInputOutcome> {
    outcomes.get(command_id).cloned()
}

async fn acknowledge_job_input_with_retry(
    client: &ControllerClient,
    registration: &Registration,
    job_id: Uuid,
    command_id: Uuid,
    outcome: ActiveTurnInputOutcome,
) {
    let (status, codex_turn_id, error_message) = match &outcome {
        ActiveTurnInputOutcome::Applied { codex_turn_id } => {
            ("applied", Some(codex_turn_id.as_str()), None)
        }
        ActiveTurnInputOutcome::Rejected { error_message } => {
            ("rejected", None, Some(error_message.as_str()))
        }
    };
    for attempt in 1..=10 {
        match client
            .acknowledge_job_input(
                registration,
                job_id,
                command_id,
                status,
                codex_turn_id,
                error_message,
            )
            .await
        {
            Ok(()) => return,
            Err(error) => {
                warn!(
                    ?error,
                    job_id = %job_id,
                    command_id = %command_id,
                    attempt,
                    "failed to acknowledge active-turn input"
                );
                if attempt < 10 {
                    sleep(Duration::from_millis((attempt as u64).saturating_mul(150))).await;
                }
            }
        }
    }
    warn!(
        job_id = %job_id,
        command_id = %command_id,
        "active-turn input acknowledgement exhausted retries; command remains durably delivering"
    );
}

impl SecretsRefreshTask {
    fn spawn(
        client: Arc<ControllerClient>,
        registration: Registration,
        job_id: Uuid,
        interval_seconds: u64,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
        support_lease: Option<JobCancelSignal>,
    ) -> Self {
        let stop_signal = ShutdownSignal::new();
        let stop_listener = stop_signal.clone();
        let handle = tokio::spawn(async move {
            if interval_seconds == 0 {
                return;
            }

            let interval_duration = Duration::from_secs(interval_seconds.max(5));
            let mut ticker = interval(interval_duration);
            ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

            let mut skip_first = true;
            loop {
                tokio::select! {
                    biased;
                    _ = stop_listener.cancelled() => {
                        break;
                    }
                    _ = ticker.tick() => {
                        if skip_first {
                            skip_first = false;
                            continue;
                        }

                        let secrets = tokio::select! {
                            biased;
                            _ = stop_listener.cancelled() => break,
                            result = client.fetch_job_secrets(&registration, job_id, false) => result,
                        };
                        if let Some(lease) = &support_lease
                            && !secrets.as_ref().is_ok_and(support_settings_match)
                        {
                            warn!(job_id = %job_id, "stopping Support job after subscription settings were lost");
                            lease.cancel();
                            break;
                        }
                        match secrets {
                            Ok(secrets) => {
                                apply_job_secrets(&secret_env_keys, &secrets);
                                debug!(
                                    job_id = %job_id,
                                    secret_count = secrets.env.len(),
                                    inventory_count = secrets.inventory.len(),
                                    "refreshed job secrets"
                                );
                            }
                            Err(error) => {
                                warn!(?error, job_id = %job_id, "failed to refresh job secrets");
                            }
                        }
                    }
                }
            }
        });

        Self {
            stop_signal,
            handle,
        }
    }

    async fn shutdown(self) {
        self.stop_signal.cancel();
        if let Err(error) = self.handle.await {
            if !error.is_cancelled() {
                warn!(?error, "secrets refresh task ended unexpectedly");
            }
        }
    }
}

/// Renew the registration once this fraction of the agent token's remaining
/// lifetime has elapsed. The controller mints the renewed runtime token with at
/// least the agent token's TTL, so renewing at half-life leaves ample margin for
/// the register call to still carry a valid runtime token even after retries.
const REGISTRATION_RENEWAL_LIFETIME_FRACTION: f64 = 0.5;
/// Never renew more often than this, even for tiny or already-elapsed TTLs;
/// the reactive 401 path in the lease loop covers genuinely expired tokens.
const MIN_REGISTRATION_RENEWAL_DELAY: Duration = Duration::from_secs(30);
/// Bound the timer regardless of how far away the controller says expiry is.
const MAX_REGISTRATION_RENEWAL_DELAY: Duration = Duration::from_secs(6 * 60 * 60);
/// Retry cadence after a failed renewal attempt while the token is still valid.
const REGISTRATION_RENEWAL_RETRY_DELAY: Duration = Duration::from_secs(60);
/// Floor between two consumer-triggered (on-401) re-registrations. Consumers
/// that are all holding the same rejected credential fire at once; each
/// registration wakes every waiter, so this only bounds how fast a *repeatedly*
/// failing credential can drive register calls — it is not the coalescing
/// mechanism, the shared generation bump is.
const MIN_ON_DEMAND_RENEWAL_INTERVAL: Duration = Duration::from_secs(15);

/// Re-registers with the controller before the agent token expires so the
/// renewed runtime token (stored inside `ControllerClient` by
/// `register_runtime`) is always still valid when it is presented.
///
/// The task never touches the running lease loop: it publishes each renewed
/// `Registration` on the watch channel and the lease loop adopts it at its next
/// idle point (between jobs), exactly like the tunnel-refresh re-register path.
/// Because a long job can outlive one token, the task keeps renewing on the
/// renewed token's schedule until it is aborted.
struct RegistrationRenewalTask {
    handle: JoinHandle<()>,
}

/// The configuration a registration sends: the local-engine lane's `claudeCode` capability as the
/// lane last published it, since a per-turn probe that disagrees with it, or a timed probe while it
/// says not ready, changes it after startup (docs/Local-Engine-Turns.md 3.2).
fn registration_config<'a>(
    config: &'a Config,
    lane: Option<&crate::claude_code::Lane>,
) -> std::borrow::Cow<'a, Config> {
    match lane {
        Some(lane) => {
            let mut config = config.clone();
            config.capabilities =
                crate::claude_code::with_published_capability(&config.capabilities, lane);
            std::borrow::Cow::Owned(config)
        }
        None => std::borrow::Cow::Borrowed(config),
    }
}

/// The `claudeCode` capability a registration with `config` carries.
fn sent_claude_code(config: &Config) -> Option<serde_json::Value> {
    config
        .capabilities
        .get(crate::claude_code::CAPABILITY_KEY)
        .cloned()
}

/// A registration and the `claudeCode` capability it carried. The renewal task that starts from it
/// registers again at once when the lane published another value since: a probe can publish one
/// after the registration read the capability and before the task subscribed, and the subscription
/// would count that value as seen (docs/Local-Engine-Turns.md 3.2).
#[derive(Clone, Debug)]
struct Registered {
    registration: Registration,
    claude_code: Option<serde_json::Value>,
}

impl Registered {
    /// Registers with the configuration [`registration_config`] builds, and keeps the `claudeCode`
    /// capability it sent.
    async fn register(
        client: &ControllerClient,
        config: &Config,
        lane: Option<&crate::claude_code::Lane>,
    ) -> Result<Self> {
        let sent = registration_config(config, lane);
        let registration = client.register_runtime(&sent).await?;
        Ok(Self {
            registration,
            claude_code: sent_claude_code(&sent),
        })
    }
}

/// Resolves once the lane's capability changes; never without a lane.
async fn lane_capability_changed(
    capability: &mut Option<watch::Receiver<Option<serde_json::Value>>>,
) {
    match capability {
        Some(receiver) => {
            if receiver.changed().await.is_err() {
                pending::<()>().await;
            }
        }
        None => pending::<()>().await,
    }
}

impl RegistrationRenewalTask {
    fn spawn(
        config: Arc<Config>,
        client: Arc<ControllerClient>,
        registered: Registered,
        shutdown: ShutdownSignal,
        renewed: watch::Sender<Option<Registered>>,
        lane: Option<&'static crate::claude_code::Lane>,
    ) -> Self {
        let token_store = client.runtime_token_handle();
        // The capability is fixed for each registration; a change registers again at once. The
        // subscription counts the value published now as seen, so one that differs from what
        // `registered` carried is a change too.
        let mut lane_capability = lane.map(crate::claude_code::Lane::subscribe);
        if let Some(receiver) = lane_capability.as_mut()
            && sent_claude_code(&registration_config(&config, lane)) != registered.claude_code
        {
            receiver.mark_changed();
        }
        let handle = tokio::spawn(async move {
            let mut current = registered.registration;
            let mut last_attempt_failed = false;
            let mut last_on_demand_renewal: Option<Instant> = None;
            loop {
                let remaining = agent_token_remaining_lifetime(
                    current.agent_token_expires_at.as_deref(),
                    Utc::now(),
                );
                // An unknown expiry disables the *timer*, not the task: a
                // consumer rejected with 401 must still be able to pull a
                // renewal through (#144).
                let mut delay = match registration_renewal_delay(remaining) {
                    Some(delay) => delay,
                    None => {
                        warn!(
                            runtime_id = %current.runtime_id,
                            "agent token expiry unknown; proactive registration renewal disabled (on-demand renewal still available)"
                        );
                        MAX_REGISTRATION_RENEWAL_DELAY
                    }
                };
                if last_attempt_failed {
                    delay = delay.min(REGISTRATION_RENEWAL_RETRY_DELAY);
                }
                debug!(
                    runtime_id = %current.runtime_id,
                    delay_seconds = delay.as_secs(),
                    remaining_seconds = remaining.map(|value| value.as_secs()),
                    "scheduled proactive registration renewal"
                );

                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = sleep(delay) => {}
                    // A consumer (presence beat, job secrets, heartbeat) was
                    // rejected with 401 and is waiting for fresh credentials.
                    _ = token_store.refresh_requested() => {
                        if let Some(wait) = on_demand_renewal_backoff(last_on_demand_renewal, Instant::now()) {
                            debug!(
                                wait_ms = wait.as_millis() as u64,
                                "on-demand credential renewal requested again; pacing the register call"
                            );
                            tokio::select! {
                                _ = shutdown.cancelled() => return,
                                _ = sleep(wait) => {}
                            }
                        }
                        last_on_demand_renewal = Some(Instant::now());
                        info!(
                            runtime_id = %current.runtime_id,
                            "controller credential rejected by a consumer; re-registering on demand"
                        );
                    }
                    // A probe changed the local-engine lane's capability: the controller attests
                    // only what a registration carries, so it gates sends on the new value.
                    _ = lane_capability_changed(&mut lane_capability) => {
                        info!(
                            runtime_id = %current.runtime_id,
                            "the Claude Code capability changed; re-registering"
                        );
                    }
                }

                match Registered::register(&client, &config, lane).await {
                    Ok(renewed_registration) => {
                        info!(
                            runtime_id = %renewed_registration.registration.runtime_id,
                            agent_token_expires_at = renewed_registration.registration.agent_token_expires_at.as_deref(),
                            "renewed runtime registration before agent token expiry"
                        );
                        last_attempt_failed = false;
                        current = renewed_registration.registration.clone();
                        if renewed.send(Some(renewed_registration)).is_err() {
                            // The lease loop is gone; nothing left to hand the renewal to.
                            return;
                        }
                    }
                    Err(error) => {
                        last_attempt_failed = true;
                        warn!(
                            ?error,
                            runtime_id = %current.runtime_id,
                            "proactive registration renewal failed; retrying while the token is valid"
                        );
                    }
                }
            }
        });

        Self { handle }
    }

    async fn abort(self) {
        self.handle.abort();
        if let Err(error) = self.handle.await {
            if !error.is_cancelled() {
                warn!(?error, "registration renewal task ended unexpectedly");
            }
        }
    }
}

/// Remaining agent-token lifetime as seen from the agent's clock. `None` when
/// the controller did not tell us when the token expires.
fn agent_token_remaining_lifetime(
    expires_at: Option<&str>,
    now: DateTime<Utc>,
) -> Option<Duration> {
    let expires_at = DateTime::parse_from_rfc3339(expires_at?.trim())
        .ok()?
        .with_timezone(&Utc);
    Some(
        expires_at
            .signed_duration_since(now)
            .to_std()
            .unwrap_or(Duration::ZERO),
    )
}

/// How long to wait before proactively re-registering, given the remaining
/// agent-token lifetime. `None` disables proactive renewal (unknown expiry);
/// an elapsed or very short lifetime still yields the floor so retries stay
/// bounded and the reactive 401 path can take over.
fn registration_renewal_delay(remaining: Option<Duration>) -> Option<Duration> {
    let remaining = remaining?;
    Some(
        remaining
            .mul_f64(REGISTRATION_RENEWAL_LIFETIME_FRACTION)
            .clamp(
                MIN_REGISTRATION_RENEWAL_DELAY,
                MAX_REGISTRATION_RENEWAL_DELAY,
            ),
    )
}

/// How long to hold off before honouring another consumer-triggered renewal.
/// `None` means "go now". Keeps a credential the controller keeps rejecting
/// from turning every rejected request into a register call.
fn on_demand_renewal_backoff(last: Option<Instant>, now: Instant) -> Option<Duration> {
    let elapsed = now.saturating_duration_since(last?);
    MIN_ON_DEMAND_RENEWAL_INTERVAL.checked_sub(elapsed)
}

/// Why `register_and_process` returned control to the registration loop.
enum RegistrationOutcome {
    /// Shutdown was requested; the runtime has been stopped or dispositioned.
    Shutdown,
    /// Re-register without stopping the runtime (tunnel refresh or token
    /// renewal). Carries the already-renewed registration when the renewal
    /// task obtained one, so the next cycle adopts it without another
    /// register round-trip.
    Reregister(Option<Registered>),
    /// The controller refused the runtime because its space was deleted.
    /// The delete stopped the runtime already, so nothing is stopped or
    /// snapshotted on the way out.
    SpaceDeleted,
}

impl RuntimeAgent {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            shutdown: ShutdownSignal::new(),
            secret_env_keys: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub fn shutdown_handle(&self) -> ShutdownSignal {
        self.shutdown.clone()
    }

    pub async fn run(self) -> AgentExit {
        match self.run_inner().await {
            Ok(exit) => exit,
            Err(error) => {
                error!(?error, "runtime agent terminated with error");
                AgentExit::Stopped
            }
        }
    }

    async fn run_inner(self) -> Result<AgentExit> {
        let RuntimeAgent {
            config,
            shutdown,
            secret_env_keys,
        } = self;
        let config = Arc::new(config);

        let client = Arc::new(ControllerClient::new(&config)?);
        let processor = JobProcessor::with_controller_tokens(config.clone(), client.job_verifier());
        let executor = Arc::new(AgentExecutor::with_processor(processor));
        // A local-engine turn running as the runtime shuts down reports nothing
        // (docs/Local-Engine-Turns.md 3.6).
        executor.processor().set_shutdown_signal(shutdown.clone());
        // A turn that changed an open preview's site sends its new picture
        // with this runtime's own credential, after the turn's reply.
        executor.send_card_pictures_with(client.clone());
        // So does a person's Undo that put back files of such a site through
        // this machine's own origin, which also sends the site's reload to its
        // open views (set up before that origin starts).
        let pictures_config = config.clone();
        crate::jobs::preview_pictures::picture_sites_people_revert(
            move |project_id| pictures_config.project_workspace_dir(project_id),
            client.clone(),
        );
        // A lazy browser host lives as long as this process, across
        // registration renewals; it is published only on an attested lease.
        crate::browser_host::install(client.clone());
        // A browser session machine's boot-time Chromium is started again
        // when it exits, for as long as this process runs.
        crate::boot_browser::install(shutdown.clone());
        // While the local-engine lane's capability says not ready, or says that a login is not
        // signed in, it is probed again on a timer: no lane turn runs to notice that the person
        // fixed Claude Code or signed in, and the registration renewal registers again with the
        // new value (docs/Local-Engine-Turns.md 3.2).
        let lane_reprobe = crate::claude_code::lane().map(|lane| {
            tokio::spawn(
                lane.reprobe_while_not_ready(crate::claude_code::NOT_READY_REPROBE_INTERVAL),
            )
        });

        let result = Self::run_registration_loop(
            config.clone(),
            client,
            executor,
            shutdown.clone(),
            secret_env_keys,
        )
        .await;
        if let Some(task) = lane_reprobe {
            task.abort();
        }
        result
    }

    async fn run_registration_loop(
        config: Arc<Config>,
        client: Arc<ControllerClient>,
        executor: Arc<AgentExecutor>,
        shutdown: ShutdownSignal,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
    ) -> Result<AgentExit> {
        // A registration renewed proactively by the previous cycle; adopted
        // instead of registering again so the fresh tokens are not wasted.
        let mut renewed_registration: Option<Registered> = None;
        loop {
            match Self::register_and_process(
                config.clone(),
                client.clone(),
                executor.clone(),
                shutdown.clone(),
                secret_env_keys.clone(),
                renewed_registration.take(),
            )
            .await
            {
                Ok(RegistrationOutcome::Shutdown) => {
                    info!("registration loop signalled shutdown");
                    return Ok(AgentExit::Stopped);
                }
                Ok(RegistrationOutcome::SpaceDeleted) => {
                    info!("this runtime's space was deleted; the agent stops for good");
                    return Ok(AgentExit::SpaceDeleted);
                }
                Ok(RegistrationOutcome::Reregister(Some(registered))) => {
                    info!(
                        runtime_id = %registered.registration.runtime_id,
                        "restarting lease loop with renewed registration"
                    );
                    renewed_registration = Some(registered);
                    continue;
                }
                Ok(RegistrationOutcome::Reregister(None)) => {
                    info!("registration loop completed gracefully");
                }
                Err(error) => {
                    warn!(?error, "registration loop failed; retrying after delay");
                }
            }
            if Self::sleep_or_shutdown(Duration::from_secs(5), shutdown.clone()).await {
                info!("shutdown requested; exiting registration retry loop");
                // No lease cycle is running to stop the browser host here.
                crate::browser_host::shutdown(BROWSER_HOST_SHUTDOWN_BUDGET).await;
                return Ok(AgentExit::Stopped);
            }
        }
    }

    async fn register_and_process(
        config: Arc<Config>,
        client: Arc<ControllerClient>,
        executor: Arc<AgentExecutor>,
        shutdown: ShutdownSignal,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
        renewed_registration: Option<Registered>,
    ) -> Result<RegistrationOutcome> {
        let lane = crate::claude_code::lane();
        let Registered {
            registration,
            claude_code: registered_claude_code,
        } = match renewed_registration {
            Some(registered) => registered,
            None => match Registered::register(&client, &config, lane).await {
                Ok(registered) => registered,
                Err(error) if error.is::<SpaceDeleted>() => {
                    // A deleted space has no use for its browser or a save of it.
                    crate::browser_host::kill_now();
                    return Ok(RegistrationOutcome::SpaceDeleted);
                }
                Err(error) => return Err(error.context("failed to register runtime")),
            },
        };

        // Flag-gated (INSTAFY_BROWSER_PROFILE_PERSIST): restore the durable
        // browser profile onto the ephemeral disk and launch Chromium against
        // it before we serve any jobs. No-op on the default path (Chromium is
        // launched by entrypoint.sh there and this returns immediately).
        crate::browser_profile::maybe_restore_and_launch(client.as_ref(), &registration).await;

        let tunnel_assignment = match request_tunnel_assignment(&config, &registration).await {
            Ok(result) => result,
            Err(error) => {
                warn!(
                    ?error,
                    "failed to request tunnel assignment; continuing without tunnel"
                );
                None
            }
        };

        let origin_controller_token = registration
            .runtime_token
            .as_ref()
            .map(|token| token.trim())
            .filter(|token| !token.is_empty())
            .map(ToOwned::to_owned);
        // Always pass overrides so the live token handle reaches the origin
        // server even when there is no tunnel and no per-registration token —
        // the presence loop must follow renewals either way (#144).
        let had_token_or_tunnel_overrides =
            tunnel_assignment.is_some() || origin_controller_token.is_some();
        let origin_overrides = Some(OriginLaunchOverrides {
            tunnel: tunnel_assignment
                .as_ref()
                .map(|assignment| assignment.snapshot()),
            controller_token: origin_controller_token.clone(),
            controller_token_source: Some(client.runtime_token_handle()),
        });

        let mut origin_service = OriginService::try_start_with_http(
            config.clone(),
            origin_overrides.clone(),
            Some(client.registration_http()),
        )
        .await?;
        let presence_metadata = origin_service
            .as_ref()
            .and_then(|service| service.presence_metadata_handle());

        let mut tunnel_lifecycle = match tunnel_assignment.clone() {
            Some(assignment) => {
                match TunnelLifecycle::start(
                    config.clone(),
                    assignment,
                    presence_metadata.clone(),
                    Some(client.runtime_token_handle()),
                )
                .await
                {
                    Ok(handle) => Some(handle),
                    Err(error) => {
                        warn!(
                            ?error,
                            "failed to launch tunnel process; continuing without tunnel"
                        );
                        None
                    }
                }
            }
            None => None,
        };

        // If we failed to launch the tunnel, re-register origin without advertising the tunnel URL.
        // Otherwise the controller hands out tunnel endpoints that return 502 (because no tunnel is
        // actually connected), breaking local desktop/CLI flows.
        if should_restart_origin_after_failed_tunnel(
            tunnel_assignment.is_some(),
            tunnel_lifecycle.is_some(),
            had_token_or_tunnel_overrides,
        ) {
            if let Some(service) = origin_service.as_mut() {
                service.shutdown().await;
            }
            let token_only_overrides = Some(OriginLaunchOverrides {
                tunnel: None,
                controller_token: origin_controller_token.clone(),
                controller_token_source: Some(client.runtime_token_handle()),
            });
            origin_service = OriginService::try_start_with_http(
                config.clone(),
                token_only_overrides,
                Some(client.registration_http()),
            )
            .await?;
        }

        // Tell the job pipeline which origin this process is serving (and
        // where it listens) so workspace sync for that origin can use the
        // local listener instead of round-tripping through the controller
        // proxy and the tunnel (#153). Published only while the server is up;
        // cleared again below when it stops.
        executor.set_local_origin_sync(
            origin_service
                .as_ref()
                .and_then(|service| service.local_sync()),
        );
        executor.set_unsaved_put_back(
            origin_service
                .as_ref()
                .and_then(|service| service.unsaved_put_back()),
        );
        executor.set_turn_folders(
            origin_service
                .as_ref()
                .and_then(|service| service.turn_folders()),
        );
        executor.processor().recover_turn_folders();

        let tunnel_refresh = tunnel_lifecycle
            .as_ref()
            .map(|lifecycle| lifecycle.refresh_notifier());

        // Snapshot the profile periodically during the session so an abrupt
        // SIGKILL does not lose a mid-session login (the shutdown snapshot below
        // only runs on a clean stop). No-op unless persistence is enabled.
        // Spawned here, after browser launch + origin/tunnel setup, so no `?`
        // early-return between the spawn and the abort can leak it.
        let periodic_snapshots = tokio::spawn(crate::browser_profile::run_periodic_snapshots(
            client.clone(),
            registration.clone(),
            shutdown.clone(),
        ));
        // Model-free preview restarts: a member opened a preview whose site
        // this runtime should serve again (see `preview_restarts`).
        let preview_restarts = crate::preview_restarts::spawn_preview_restart_task(
            config.clone(),
            client.clone(),
            registration.clone(),
            shutdown.clone(),
        );

        // Renew the registration before the agent token (and the runtime token
        // minted alongside it) expires. Waiting for the lease call to return 401
        // is too late: by then the stored runtime token has expired as well and
        // every re-register attempt fails with 401 until the process restarts.
        let (renewal_sender, mut renewal_receiver) = watch::channel::<Option<Registered>>(None);
        let renewal_task = RegistrationRenewalTask::spawn(
            config.clone(),
            client.clone(),
            Registered {
                registration: registration.clone(),
                claude_code: registered_claude_code,
            },
            shutdown.clone(),
            renewal_sender,
            lane,
        );

        let lease_result = Self::lease_loop(
            client.clone(),
            executor.clone(),
            &registration,
            shutdown.clone(),
            tunnel_refresh,
            &mut renewal_receiver,
            secret_env_keys,
            lane,
        )
        .await;

        // No more jobs run in this cycle; stop advertising the local origin
        // listener before it is torn down below.
        executor.set_local_origin_sync(None);
        executor.set_unsaved_put_back(None);
        // The capability keeps its number: the next cycle's origin sets it again.
        executor.processor().set_turn_folders(None);

        // Stop periodic snapshots before the clean shutdown snapshot so they do
        // not read/upload the live profile concurrently, and so an error path
        // does not leak the task.
        periodic_snapshots.abort();
        let _ = periodic_snapshots.await;
        if let Some(task) = preview_restarts {
            task.abort();
            let _ = task.await;
        }
        renewal_task.abort().await;
        let renewed_registration = renewal_receiver.borrow().clone();

        // Tear the tunnel and origin down on every way out of the lease loop,
        // a rejected agent token too. Left to drop, the origin's presence loop
        // stopped without its offline beat, and the controller expired the
        // origin while the next registration was still bringing one up.
        if let Some(lifecycle) = tunnel_lifecycle.as_mut() {
            lifecycle.shutdown().await;
        }

        if let Some(service) = origin_service.as_mut() {
            // A turn its stop interrupted keeps its local commits off `main`.
            service
                .shutdown_after_turn(executor.turn_interrupted())
                .await;
        }

        // The delete stopped this runtime already, and a deleted space has no
        // use for a browser profile snapshot.
        if lease_result
            .as_ref()
            .is_err_and(|error| error.is::<SpaceDeleted>())
        {
            crate::browser_host::kill_now();
            return Ok(RegistrationOutcome::SpaceDeleted);
        }

        let shutdown_triggered = if !runtime_reuse_is_safe() {
            warn!("AI worker shutdown could not be confirmed; stopping this runtime before reuse");
            true
        } else {
            lease_result?
        };

        if shutdown_triggered {
            // Prefer the freshest tokens for the final calls: the original agent
            // token may have lapsed during a long job that spanned a renewal.
            let registration = renewed_registration
                .as_ref()
                .map_or(&registration, |renewed| &renewed.registration);

            // A lazy browser host stops with the runtime (re-registration
            // never stops it), closing Chromium and saving its profile before
            // the runtime stops itself below. Origin and its git flush went
            // first, above.
            crate::browser_host::shutdown(BROWSER_HOST_SHUTDOWN_BUDGET).await;

            // The shutdown save closes the boot-time Chromium itself: the
            // watch must not start it again behind it.
            crate::boot_browser::stop_watching();

            // Flag-gated: snapshot the browser profile back to the controller
            // before we tear the runtime down, so the next runtime restores it.
            crate::browser_profile::maybe_snapshot(client.as_ref(), registration).await;

            if should_self_disposition_runtime_on_shutdown(
                config.parent_dispositions_runtime_on_shutdown,
            ) {
                if let Err(error) = client
                    .stop_runtime(registration, Some("agent_shutdown"))
                    .await
                {
                    warn!(?error, "failed to stop runtime during shutdown");
                }
            } else {
                info!("runtime disposition deferred to parent after desktop process-tree shutdown");
            }
            return Ok(RegistrationOutcome::Shutdown);
        }

        info!(
            renewed_registration = renewed_registration.is_some(),
            "re-registering; keeping runtime registered"
        );
        Ok(RegistrationOutcome::Reregister(renewed_registration))
    }

    /// Runs the lease loop until shutdown (`Ok(true)`), until a re-register is
    /// wanted (`Ok(false)`: tunnel refresh or a proactively renewed
    /// registration), until the agent token is rejected (`Err`), or until the
    /// space is deleted (an `Err` that is [`SpaceDeleted`]).
    ///
    /// Renewal is only observed at the idle points between jobs, so adopting a
    /// renewed registration never interrupts an in-flight job.
    ///
    /// A Claude Code turn runs in the background, and the loop goes on leasing:
    /// the controller hands this runtime more of them while it holds fewer than
    /// its capability attests, and no other work (docs/Local-Engine-Turns.md
    /// 11.23, D54). Other work, a re-registration and a stop each wait for the
    /// running Claude Code turns first. An answer that names Claude Code logins
    /// to try again ends their holds on `lane` (11.11), which registers again
    /// once it probed them.
    #[allow(clippy::too_many_arguments)]
    async fn lease_loop(
        client: Arc<ControllerClient>,
        executor: Arc<AgentExecutor>,
        registration: &Registration,
        shutdown: ShutdownSignal,
        refresh: Option<Arc<Notify>>,
        renewal: &mut watch::Receiver<Option<Registered>>,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
        lane: Option<&crate::claude_code::Lane>,
    ) -> Result<bool> {
        let poll_interval = client.poll_interval();
        let heartbeat_seconds = client.heartbeat_seconds().max(30);
        let mut early_repolls = 0;
        // The Claude Code turns running in the background (11.23).
        let mut lane_turns: JoinSet<Result<()>> = JoinSet::new();

        // Every way out of the loop waits for its running Claude Code turns first: each ends on
        // its own, or at the shutdown it sees itself.
        macro_rules! leave {
            ($outcome:expr) => {{
                Self::wait_for_lane_turns(&mut lane_turns).await;
                return $outcome;
            }};
        }

        loop {
            if let Some(error) = Self::reap_lane_turns(&mut lane_turns) {
                leave!(Err(error));
            }
            if !runtime_reuse_is_safe() {
                warn!("AI worker cleanup requires attention; no more jobs will be leased");
                leave!(Ok(true));
            }
            let lease_started = std::time::Instant::now();
            let jobs = tokio::select! {
                // Honor a pending tunnel refresh before sending another lease request.
                biased;
                _ = shutdown.cancelled() => {
                    info!("shutdown requested; exiting lease loop");
                    leave!(Ok(true));
                }
                _ = Self::wait_for_refresh(refresh.clone()) => {
                    info!("tunnel refresh requested; exiting lease loop");
                    leave!(Ok(false));
                }
                result = client.lease_once(registration) => result,
            };

            let (jobs, waited) = match jobs {
                Ok(leased) => {
                    if let Some(lane) = lane {
                        lane.end_plan_limit_holds(&leased.claude_code_try_again);
                    }
                    (leased.jobs, leased.waited)
                }
                Err(LeaseError::Unauthorized) => {
                    warn!("lease request returned 401; agent token expired. Re-registering.");
                    leave!(Err(anyhow!("agent token expired")));
                }
                Err(LeaseError::SpaceDeleted) => {
                    info!("lease refused: this runtime's space was deleted");
                    leave!(Err(SpaceDeleted.into()));
                }
                Err(LeaseError::Other(error)) => {
                    warn!(?error, "lease request failed; retrying");
                    match Self::sleep_or_signal(
                        poll_interval,
                        shutdown.clone(),
                        refresh.clone(),
                        Some(&mut *renewal),
                    )
                    .await
                    {
                        LoopSignal::Shutdown => {
                            info!("shutdown requested during retry backoff; exiting lease loop");
                            leave!(Ok(true));
                        }
                        LoopSignal::Refresh => {
                            info!(
                                "tunnel refresh requested during retry backoff; exiting lease loop"
                            );
                            leave!(Ok(false));
                        }
                        LoopSignal::Renew => {
                            info!("registration renewed during retry backoff; exiting lease loop");
                            leave!(Ok(false));
                        }
                        LoopSignal::Completed => {}
                    }
                    continue;
                }
            };

            if jobs.is_empty() {
                debug!("lease returned no jobs");
                if repoll_at_once(
                    waited,
                    lease_started.elapsed(),
                    poll_interval,
                    &mut early_repolls,
                ) {
                    if Self::renewal_pending(renewal) {
                        info!("registration renewed while waiting for work; exiting lease loop");
                        leave!(Ok(false));
                    }
                    continue;
                }
                match Self::sleep_or_signal(
                    poll_interval,
                    shutdown.clone(),
                    refresh.clone(),
                    Some(&mut *renewal),
                )
                .await
                {
                    LoopSignal::Shutdown => {
                        info!("shutdown requested during idle backoff; exiting lease loop");
                        leave!(Ok(true));
                    }
                    LoopSignal::Refresh => {
                        info!("tunnel refresh requested during idle backoff; exiting lease loop");
                        leave!(Ok(false));
                    }
                    LoopSignal::Renew => {
                        info!("registration renewed during idle backoff; exiting lease loop");
                        leave!(Ok(false));
                    }
                    LoopSignal::Completed => {}
                }
                continue;
            }

            early_repolls = 0;
            // A Claude Code turn, which the controller leases alone, runs beside this runtime's
            // others, and the loop asks for the next at once (11.23).
            if jobs.len() == 1 && crate::claude_code::job::has_engine(&jobs[0]) {
                let job = jobs.into_iter().next().expect("one job");
                info!(
                    job_id = %job.id,
                    running = lane_turns.len(),
                    "leased job; its Claude Code turn runs beside this runtime's others"
                );
                let client = client.clone();
                let executor = executor.clone();
                let registration = registration.clone();
                let secret_env_keys = secret_env_keys.clone();
                lane_turns.spawn(async move {
                    Self::handle_job(
                        client,
                        executor,
                        &registration,
                        job,
                        heartbeat_seconds,
                        secret_env_keys,
                    )
                    .await
                });
                continue;
            }
            // Other work never runs beside Claude Code turns (D54): the controller leases none to
            // a runtime that holds one, and should some come all the same, it waits for them.
            if !lane_turns.is_empty() {
                warn!(
                    running = lane_turns.len(),
                    "other work was leased while Claude Code turns run; it waits for them"
                );
                Self::wait_for_lane_turns(&mut lane_turns).await;
            }
            Self::handle_job_batch(
                client.clone(),
                executor.clone(),
                registration,
                jobs,
                heartbeat_seconds,
                secret_env_keys.clone(),
            )
            .await?;

            // Count this request and the work it returned toward the rate limit.
            // Check for pending signals even when no delay remains.
            match Self::sleep_or_signal(
                post_batch_delay(lease_started.elapsed()),
                shutdown.clone(),
                refresh.clone(),
                Some(&mut *renewal),
            )
            .await
            {
                LoopSignal::Shutdown => {
                    info!("shutdown requested during post-job backoff; exiting lease loop");
                    leave!(Ok(true));
                }
                LoopSignal::Refresh => {
                    info!("tunnel refresh requested during post-job backoff; exiting lease loop");
                    leave!(Ok(false));
                }
                LoopSignal::Renew => {
                    info!("registration renewed during post-job backoff; exiting lease loop");
                    leave!(Ok(false));
                }
                LoopSignal::Completed => {}
            }
        }
    }

    /// The first error of the background Claude Code turns that have ended, as the lease loop
    /// would have taken it from a batch (a cleanup that could not be confirmed, say); the turns
    /// that ended well are forgotten.
    fn reap_lane_turns(lane_turns: &mut JoinSet<Result<()>>) -> Option<anyhow::Error> {
        let mut first_error = None;
        while let Some(ended) = lane_turns.try_join_next() {
            let error = match ended {
                Ok(Ok(())) => continue,
                Ok(Err(error)) => error,
                Err(error) => anyhow!("a Claude Code turn's task failed: {error}"),
            };
            warn!(
                ?error,
                "a Claude Code turn ended with an error that stops leasing"
            );
            first_error.get_or_insert(error);
        }
        first_error
    }

    /// Waits for every background Claude Code turn to end, logging the errors.
    async fn wait_for_lane_turns(lane_turns: &mut JoinSet<Result<()>>) {
        while let Some(ended) = lane_turns.join_next().await {
            match ended {
                Ok(Ok(())) => {}
                Ok(Err(error)) => warn!(?error, "a Claude Code turn ended with an error"),
                Err(error) => warn!(%error, "a Claude Code turn's task failed"),
            }
        }
    }

    async fn handle_job_batch(
        client: Arc<ControllerClient>,
        executor: Arc<AgentExecutor>,
        registration: &Registration,
        jobs: Vec<LeaseJob>,
        heartbeat_seconds: u32,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
    ) -> Result<()> {
        // A local-engine turn runs alone (docs/Local-Engine-Turns.md 3.1, step 5): one that
        // arrives in a batch with any other job fails, and the others go on as before.
        let jobs = Self::fail_local_engine_turns_in_a_batch(&client, registration, jobs).await;
        if jobs.is_empty() {
            return Ok(());
        }
        let processor = executor.processor();
        // A batch's jobs share their conversation's chat attachments until
        // the last of them is done.
        let _batch_attachments = processor.hold_batch_attachments(&jobs);
        if should_run_batch_as_parallel_scoped_group(&processor, registration, &jobs) {
            info!(
                job_count = jobs.len(),
                "handling exact write-scoped leased job batch in parallel on one runtime"
            );
            let mut tasks = JoinSet::new();
            for job in jobs {
                info!(job_id = %job.id, intent = ?job.intent, "leased job");
                let client = client.clone();
                let executor = executor.clone();
                let registration = registration.clone();
                let secret_env_keys = secret_env_keys.clone();
                tasks.spawn(async move {
                    Self::handle_job(
                        client,
                        executor,
                        &registration,
                        job,
                        heartbeat_seconds,
                        secret_env_keys,
                    )
                    .await
                });
            }

            let mut first_error: Option<anyhow::Error> = None;
            while let Some(result) = tasks.join_next().await {
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => {
                        if first_error.is_none() {
                            first_error = Some(error);
                        }
                    }
                    Err(error) => {
                        if first_error.is_none() {
                            first_error = Some(anyhow!("concurrent job task failed: {error}"));
                        }
                    }
                }
            }

            if let Some(error) = first_error {
                return Err(error);
            }
            return Ok(());
        }

        if should_run_batch_as_read_only_group(&jobs) {
            info!(
                job_count = jobs.len(),
                "handling read-only leased job batch; env-sensitive execution is serialized per runtime"
            );
            let mut tasks = JoinSet::new();
            for job in jobs {
                info!(job_id = %job.id, intent = ?job.intent, "leased job");
                let client = client.clone();
                let executor = executor.clone();
                let registration = registration.clone();
                let secret_env_keys = secret_env_keys.clone();
                tasks.spawn(async move {
                    Self::handle_job(
                        client,
                        executor,
                        &registration,
                        job,
                        heartbeat_seconds,
                        secret_env_keys,
                    )
                    .await
                });
            }

            let mut first_error: Option<anyhow::Error> = None;
            while let Some(result) = tasks.join_next().await {
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => {
                        if first_error.is_none() {
                            first_error = Some(error);
                        }
                    }
                    Err(error) => {
                        if first_error.is_none() {
                            first_error = Some(anyhow!("concurrent job task failed: {error}"));
                        }
                    }
                }
            }

            if let Some(error) = first_error {
                return Err(error);
            }
            return Ok(());
        }

        for job in jobs {
            info!(job_id = %job.id, intent = ?job.intent, "leased job");
            Self::handle_job(
                client.clone(),
                executor.clone(),
                registration,
                job,
                heartbeat_seconds,
                secret_env_keys.clone(),
            )
            .await?;
        }

        Ok(())
    }

    /// `jobs`, without the local-engine turns among them when there is more than one job: each of
    /// those fails, and runs nothing.
    async fn fail_local_engine_turns_in_a_batch(
        client: &ControllerClient,
        registration: &Registration,
        jobs: Vec<LeaseJob>,
    ) -> Vec<LeaseJob> {
        if jobs.len() <= 1 || !jobs.iter().any(crate::claude_code::job::has_engine) {
            return jobs;
        }
        let (lane_jobs, others): (Vec<LeaseJob>, Vec<LeaseJob>) = jobs
            .into_iter()
            .partition(crate::claude_code::job::has_engine);
        for job in lane_jobs {
            warn!(
                job_id = %job.id,
                batch_size = others.len() + 1,
                "refusing a local-engine turn leased together with other jobs"
            );
            if let Err(report_error) = client
                .fail_job_with_artifacts(
                    registration,
                    job.id,
                    "This Claude Code turn reached this computer together with other work, so it didn't start.",
                    &[],
                    None,
                )
                .await
            {
                warn!(
                    ?report_error,
                    job_id = %job.id,
                    "failed to report the refusal of a batched local-engine turn"
                );
            }
        }
        others
    }

    async fn handle_job(
        client: Arc<ControllerClient>,
        executor: Arc<AgentExecutor>,
        registration: &Registration,
        job: LeaseJob,
        heartbeat_seconds: u32,
        secret_env_keys: Arc<Mutex<HashSet<String>>>,
    ) -> Result<()> {
        if !runtime_reuse_is_safe() {
            return Err(anyhow!(
                "AI worker cleanup is unconfirmed; runtime restart required"
            ));
        }
        // Fail Personal Browser jobs before heartbeats, secrets, or any executor
        // path can make a hosted/shared browser fallback possible.
        if let Err(error) = validate_personal_browser_job_capability(&job.payload, job.project_id) {
            let message = error.to_string();
            warn!(
                job_id = %job.id,
                %message,
                "rejecting Personal Browser job without a complete capability"
            );
            if let Err(report_error) = client.fail_job(registration, job.id, &message, None).await {
                warn!(
                    ?report_error,
                    job_id = %job.id,
                    "failed to report Personal Browser capability rejection"
                );
            }
            return Ok(());
        }
        // A local-engine turn (docs/Local-Engine-Turns.md 3.1, step 1) fails before heartbeats,
        // secrets or its folder when this process cannot run it: an unknown engine, no ready
        // grant, or a check of 3.9 that needs only the job and the grant. It never falls back to
        // the embedded engine.
        let local_engine = crate::claude_code::job::has_engine(&job);
        if local_engine
            && let Some(failure) = crate::claude_code::job::refuse_unless_runnable(
                &job,
                executor.processor().claude_code_lane(),
            )
        {
            warn!(
                job_id = %job.id,
                code = ?failure.code,
                message = %failure.message,
                "refusing a local-engine turn this runtime cannot run"
            );
            if let Err(report_error) = client
                .fail_job_with_artifacts(
                    registration,
                    job.id,
                    &failure.message,
                    &crate::claude_code::job::failure_artifacts(&failure),
                    None,
                )
                .await
            {
                warn!(
                    ?report_error,
                    job_id = %job.id,
                    "failed to report the refusal of a local-engine turn"
                );
            }
            return Ok(());
        }
        // A job that can reach a model runs only on the grant the controller signed for it, and
        // fails before heartbeats, secrets or its folder without one: every model call goes
        // through the Instafy proxy, and this runtime has no key of its own to fall back to.
        if crate::job_proxy_auth::needs_grant(&job)
            && let Err(error) = crate::job_proxy_auth::require_grant(job.proxy.as_ref())
        {
            warn!(
                job_id = %job.id,
                "refusing a model job without its proxy grant; the controller signs one for \
                 every model job once PROXY_SIGNING_SECRET or CONTROLLER_INTERNAL_TOKEN is set"
            );
            if let Err(report_error) = client
                .fail_job(registration, job.id, &error.to_string(), None)
                .await
            {
                warn!(
                    ?report_error,
                    job_id = %job.id,
                    "failed to report the refusal of a model job without its proxy grant"
                );
            }
            return Ok(());
        }

        // Where this job's own time goes (`agent/phase-timings`, crate::turn_phases). A
        // local-engine turn reports only what docs/Local-Engine-Turns.md lists, so its clock
        // never starts.
        let _phase_clock = (!local_engine).then(|| crate::turn_phases::start(job.id));

        // A stop while this job runs, or within a minute of it losing its
        // lease, interrupts its turn (see AgentExecutor::turn_interrupted).
        let turn = executor.begin_turn(job.id);
        let mut periodic_heartbeat: Option<HeartbeatTask> = None;
        let mut periodic_secrets_refresh: Option<SecretsRefreshTask> = None;
        let lease_lost_signal = JobCancelSignal::new();
        if heartbeat_seconds > 0 {
            // Keep the heartbeat loop alive even if the initial heartbeat fails (network hiccup,
            // controller restart, etc). Otherwise the job can lose its lease and get requeued while
            // the runtime is still executing a long-running command.
            periodic_heartbeat = Some(HeartbeatTask::spawn(
                client.clone(),
                registration.clone(),
                job.id,
                Some(lease_lost_signal.clone()),
            ));

            let first_heartbeat = {
                let _step =
                    crate::turn_phases::span(job.id, crate::turn_phases::Phase::FirstHeartbeat);
                client
                    .heartbeat(registration, job.id)
                    .await
                    .context("heartbeat during job handling failed")
            };
            if let Err(error) = first_heartbeat {
                // The lease is gone already (a Stop cancelled the job as it was leased): nothing
                // of the job runs. Any other failure is a passing one, and the job goes on.
                if is_lease_lost(&error) {
                    info!(?error, job_id = %job.id, "job lease lost at the first heartbeat");
                    lease_lost_signal.cancel();
                } else {
                    warn!(?error, job_id = %job.id, "heartbeat failed");
                }
            }
        }

        // Job secrets, controller access tokens, and Codex proxy credentials are process-wide
        // environment variables today. Start heartbeats first so queued sibling jobs keep their
        // lease, then serialize the env-sensitive part of each job inside one runtime process.
        // Isolated scoped workers receive per-job credentials through private IPC, so
        // disjoint workers can execute concurrently without mutating this process environment.
        let parallel_scoped = !local_engine
            && executor
                .processor()
                .can_run_parallel_scoped_worker(registration, &job);
        // A local-engine turn sets nothing in this process's environment: its `claude` gets an
        // environment of its own (docs/Local-Engine-Turns.md 3.4), so it runs beside the
        // runtime's other Claude Code turns (11.23).
        let _job_process_env_guard = if parallel_scoped || local_engine {
            None
        } else {
            Some(JOB_PROCESS_ENV_LOCK.lock().await)
        };
        // Another leased job may have waited for this lock while its predecessor failed
        // cleanup. Recheck before exposing this job's secrets or starting any work.
        if !runtime_reuse_is_safe() {
            if let Some(task) = periodic_heartbeat.take() {
                task.shutdown().await;
            }
            return Err(anyhow!(
                "AI worker cleanup is unconfirmed; runtime restart required"
            ));
        }
        if let Some(end) = TurnEnd::before_run(&lease_lost_signal) {
            info!(
                job_id = %job.id,
                "job lease was lost before env-sensitive execution; skipping job"
            );
            turn.end(end);
            if let Some(task) = periodic_heartbeat.take() {
                task.shutdown().await;
            }
            return Ok(());
        }

        // A local-engine turn takes no project secrets (2.5): its `claude` gets an environment
        // of its own, from the launch snapshot (3.4).
        let (runtime_settings, reasoning_grant) = if parallel_scoped || local_engine {
            (
                AgentRuntimeSettings::default(),
                initial_reasoning_grant(&job, None),
            )
        } else {
            let fetched = {
                let _step = crate::turn_phases::span(job.id, crate::turn_phases::Phase::Secrets);
                client.fetch_job_secrets(registration, job.id, true).await
            };
            // The controller says the job is no longer this runtime's (`JobNoLongerLeased`).
            if fetched.as_ref().is_err_and(is_lease_lost) {
                lease_lost_signal.cancel();
            }
            let grant = initial_reasoning_grant(&job, fetched.as_ref().ok());
            let settings = if grant.is_ok() {
                install_fetched_job_secrets(&secret_env_keys, fetched, job.id)
            } else {
                AgentRuntimeSettings::default()
            };
            (settings, grant)
        };
        // A job whose lease the first heartbeat or the secrets request found gone, or that the
        // heartbeat lost since, ends here: before its folder is refreshed, its thread restored or
        // its prompt written into it. A Stop pressed between a browser turn and its hand-back
        // cancelled the hand-back as it was leased, and the turn went on past both answers, set
        // the chat's building thread to another model and wrote the cancelled request into it
        // (a local test, Nov 5).
        if let Some(end) = TurnEnd::before_run(&lease_lost_signal) {
            info!(
                job_id = %job.id,
                "job lease was lost before its turn began; skipping job"
            );
            turn.end(end);
            if let Some(task) = periodic_heartbeat.take() {
                task.shutdown().await;
            }
            if !parallel_scoped && !local_engine {
                apply_job_secrets(
                    &secret_env_keys,
                    &JobSecrets {
                        env: HashMap::new(),
                        inventory: Vec::new(),
                        inventory_complete: true,
                        runtime_settings: AgentRuntimeSettings::default(),
                        research_budget: Default::default(),
                    },
                );
            }
            return Ok(());
        }

        let reasoning_grant = match reasoning_grant {
            Ok(grant) => grant,
            Err(error) => {
                turn.end(TurnEnd::Finished);
                if let Some(task) = periodic_heartbeat.take() {
                    task.shutdown().await;
                }
                if let Err(error) = client
                    .fail_job(registration, job.id, &error.to_string(), None)
                    .await
                {
                    warn!(?error, job_id = %job.id, "failed to report Support subscription refusal");
                }
                return Ok(());
            }
        };
        let support_subscription = matches!(
            reasoning_grant,
            Some(ReasoningGrant::SupportSubscription(_))
        );
        let secrets_refresh_seconds = match resolve_secrets_refresh_interval_seconds() {
            0 if support_subscription => 15,
            interval => interval,
        };
        if secrets_refresh_seconds > 0 && !parallel_scoped && !local_engine {
            periodic_secrets_refresh = Some(SecretsRefreshTask::spawn(
                client.clone(),
                registration.clone(),
                job.id,
                secrets_refresh_seconds,
                secret_env_keys.clone(),
                support_subscription.then(|| lease_lost_signal.clone()),
            ));
        }

        // A local-engine turn runs in either of its lane's modes, `apply` or `plan_only`, which
        // `refuse_unless_runnable` checked above: the turn reads its mode itself and runs Claude
        // Code in it (docs/Local-Engine-Turns.md 11.12). Research keeps plan_only on the wire
        // so older runtimes refuse it. Only a validated tool-free turn can take this path.
        let research = matches!(crate::jobs::research::prompt(&job), Ok(Some(_)));
        let mode = if local_engine || research {
            ExecutionMode::Apply
        } else {
            execution_mode(&job)
        };
        let (mut job_input_task, mut active_turn_input): (
            Option<JobInputTask>,
            Option<ActiveTurnInputReceiver>,
        ) = if !local_engine
            && !research
            && !support_subscription
            // Nothing can deliver words into a running `claude -p` (2.8).
            && !executor
                .processor()
                .can_run_isolated_scoped_worker(registration, &job)
            && registration
                .agent_token_scopes
                .iter()
                .any(|scope| scope == "agent.input")
        {
            let (sender, receiver, cancellation) = active_turn_input_channel(1);
            (
                Some(JobInputTask::spawn(
                    client.clone(),
                    registration.clone(),
                    job.id,
                    sender,
                    cancellation,
                )),
                Some(receiver),
            )
        } else {
            debug!(
                job_id = %job.id,
                "active-turn steering is unavailable for this job or execution lane"
            );
            (None, None)
        };

        // Done, failed or refused unless the turn below loses its lease.
        let mut end = TurnEnd::Finished;
        match mode {
            ExecutionMode::Apply => {
                if let Some(message) = write_scope_coordination_required_message(&job) {
                    warn!(
                        job_id = %job.id,
                        message = %message,
                        "completing coordination-required write-scope job without edits"
                    );
                    if let Some(task) = job_input_task.take() {
                        task.shutdown().await;
                    }
                    if let Some(task) = periodic_heartbeat.take() {
                        task.shutdown().await;
                    }
                    Self::complete_job(
                        &client,
                        registration,
                        &job,
                        JobExecution {
                            summary: message,
                            suggested_replies: Vec::new(),
                            provider: "write-scope-guardrail".to_string(),
                            artifacts: vec![json!({
                                "kind": "write-scope/coordination-required",
                            })],
                            provider_conversation_state: None,
                            messages: Vec::new(),
                            messages_streamed: false,
                            final_messages: Vec::new(),
                        },
                        &executor.processor(),
                    )
                    .await;
                } else {
                    let execution_result = if parallel_scoped {
                        executor
                            .run_parallel_scoped_with_progress(
                                client.clone(),
                                registration,
                                &job,
                                Some(lease_lost_signal.clone()),
                            )
                            .await
                    } else {
                        crate::job_runtime_settings::scope(
                            runtime_settings,
                            reasoning_grant,
                            Box::pin(executor.run_apply_with_progress(
                                client.clone(),
                                registration,
                                &job,
                                Some(lease_lost_signal.clone()),
                                active_turn_input.take(),
                            )),
                        )
                        .await
                    };
                    if let Some(task) = job_input_task.take() {
                        task.shutdown().await;
                    }
                    // The turn is over, and its heartbeat ends before its report: the
                    // controller ends the lease as it takes the report, so a heartbeat sent
                    // meanwhile would read as a lost lease.
                    if let Some(task) = periodic_heartbeat.take() {
                        task.shutdown().await;
                    }
                    end = TurnEnd::after_run(&execution_result);
                    match execution_result {
                        Ok(execution) => {
                            Self::complete_job(
                                &client,
                                registration,
                                &job,
                                execution,
                                &executor.processor(),
                            )
                            .await;
                        }
                        Err(error) => {
                            if end == TurnEnd::LeaseLost {
                                // No completion for a turn that lost its lease. A
                                // Stop cancelled it, or a stop of this runtime put
                                // it back in the queue; the executor reported what
                                // it already changed, recorded only for the former.
                                info!(job_id = %job.id, "job cancelled; skipping completion");
                                turn.end(end);
                                executor.processor().cleanup_after_lease_lost(&job).await;
                                if let Some(task) = periodic_secrets_refresh.take() {
                                    task.shutdown().await;
                                }
                                if !parallel_scoped && !local_engine {
                                    let empty = JobSecrets {
                                        env: HashMap::new(),
                                        inventory: Vec::new(),
                                        inventory_complete: true,
                                        runtime_settings: AgentRuntimeSettings::default(),
                                        research_budget: Default::default(),
                                    };
                                    apply_job_secrets(&secret_env_keys, &empty);
                                }
                                return Ok(());
                            }
                            let failure_with_artifacts =
                                error.downcast_ref::<JobFailureWithArtifacts>();
                            let chain: Vec<String> =
                                error.chain().map(|cause| cause.to_string()).collect();
                            let message = failure_with_artifacts
                                .map(|failure| failure.message.clone())
                                .or_else(|| chain.first().cloned())
                                .unwrap_or_else(|| error.to_string());
                            warn!(
                                ?error,
                                error_chain = %chain.join(" -> "),
                                display_error = %message,
                                job_id = %job.id,
                                "apply job failed"
                            );
                            let telemetry_payload = json!({
                                "kind": "telemetry.error",
                                "level": "error",
                                "message": message,
                                "projectId": job.project_id.map(|value| value.to_string()),
                                "runId": job.run_id.map(|value| value.to_string()),
                                "runtimeId": registration.runtime_id.to_string(),
                                "metadata": {
                                    "jobId": job.id.to_string(),
                                    "errorChain": chain
                                }
                            });
                            if let Err(telemetry_error) =
                                client.post_telemetry(telemetry_payload).await
                            {
                                warn!(
                                    ?telemetry_error,
                                    job_id = %job.id,
                                    "failed to report telemetry for job error"
                                );
                            }
                            // A turn that left its building thread, or a long browser thread,
                            // says so, failed or not.
                            let proxy_metadata = crate::jobs::failed_job_proxy_metadata(&error);
                            let failure_result = match failure_with_artifacts {
                                Some(failure) => {
                                    client
                                        .fail_job_with_artifacts(
                                            registration,
                                            job.id,
                                            &message,
                                            &failure.artifacts,
                                            proxy_metadata,
                                        )
                                        .await
                                }
                                None => {
                                    client
                                        .fail_job(registration, job.id, &message, proxy_metadata)
                                        .await
                                }
                            };
                            if let Err(report_error) = failure_result {
                                warn!(
                                    ?report_error,
                                    job_id = %job.id,
                                    "failed to report job failure"
                                );
                            }
                        }
                    }
                }
            }
            other => {
                warn!(job_id = %job.id, mode = %other.as_str(), "execution mode not supported yet");
                let message = format!("execution mode '{}' is not yet implemented", other.as_str());
                if let Some(task) = job_input_task.take() {
                    task.shutdown().await;
                }
                if let Some(task) = periodic_heartbeat.take() {
                    task.shutdown().await;
                }
                if let Err(report_error) =
                    client.fail_job(registration, job.id, &message, None).await
                {
                    warn!(
                        ?report_error,
                        job_id = %job.id,
                        "failed to report unsupported execution mode"
                    );
                }
            }
        }

        if let Some(task) = job_input_task.take() {
            task.shutdown().await;
        }

        if let Some(task) = periodic_heartbeat {
            task.shutdown().await;
        }

        if let Some(task) = periodic_secrets_refresh {
            task.shutdown().await;
        }

        // A local-engine turn installed none.
        if !parallel_scoped && !local_engine {
            let empty = JobSecrets {
                env: HashMap::new(),
                inventory: Vec::new(),
                inventory_complete: true,
                runtime_settings: AgentRuntimeSettings::default(),
                research_budget: Default::default(),
            };
            apply_job_secrets(&secret_env_keys, &empty);
        }

        turn.end(end);
        Ok(())
    }

    async fn complete_job(
        client: &ControllerClient,
        registration: &Registration,
        job: &LeaseJob,
        mut execution: JobExecution,
        processor: &JobProcessor,
    ) {
        // A browser turn's finding lines are for Octo: the reply goes out
        // without them, and a Details note keeps them.
        crate::jobs::browser_hand_back::move_findings_into_details(job, &mut execution);
        let registration_result = async {
            if let Some((index, request)) =
                crate::jobs::user_input_request::from_artifacts(job, &execution.artifacts)?
            {
                let registered = client
                    .register_worker_input_request(registration, job.id, &request)
                    .await?;
                execution.artifacts[index]["requestId"] = serde_json::json!(registered.request_id);
            }
            anyhow::Ok(())
        }
        .await;
        if let Err(error) = registration_result {
            warn!(?error, job_id = %job.id, "worker input handoff failed; job was not completed");
            if let Err(report_error) = client.fail_job_with_artifacts(
                registration, job.id,
                "Could not register this worker's question in the owning chat. The worker did not complete.",
                &execution.artifacts, execution.proxy_metadata(),
            ).await {
                warn!(?report_error, job_id = %job.id, "failed to report worker input handoff failure");
            }
            return;
        }
        if !execution.messages_streamed {
            for (index, message) in execution.messages.iter().enumerate() {
                if let Err(error) = client
                    .append_job_message(
                        registration,
                        job.id,
                        &message.content,
                        message.message_type.as_deref(),
                        message.metadata.as_ref(),
                    )
                    .await
                {
                    warn!(
                        ?error,
                        job_id = %job.id,
                        attempt = index + 1,
                        "failed to report interim agent message"
                    );
                }
            }
        }

        for (index, message) in execution.final_messages.iter().enumerate() {
            if let Err(error) = client
                .append_job_message(
                    registration,
                    job.id,
                    &message.content,
                    message.message_type.as_deref(),
                    message.metadata.as_ref(),
                )
                .await
            {
                warn!(
                    ?error,
                    job_id = %job.id,
                    attempt = index + 1,
                    "failed to report final agent message"
                );
            }
        }

        // Where the job's own time went, up to this report (crate::turn_phases).
        execution
            .artifacts
            .extend(crate::turn_phases::artifact(job.id));
        match client
            .complete_job(
                registration,
                job.id,
                &execution.summary,
                &execution.artifacts,
                execution.proxy_metadata(),
            )
            .await
        {
            Ok(()) => {
                info!(
                    job_id = %job.id,
                    provider = execution.provider,
                    "completed job"
                );
            }
            Err(error) => {
                warn!(?error, job_id = %job.id, "failed to report job completion");
                // A Stop that reached the job after its model was done (while
                // its changes were saved, say) cancelled it: the controller
                // refuses its completion. What the turn changed goes in the
                // stopped turn's one end report instead, which the controller
                // takes only for a job it cancelled.
                if completion_refused(&error)
                    && let Some(changes) =
                        processor
                            .workspace_dir_for_job(job)
                            .and_then(|workspace_dir| {
                                StoppedTurnChanges::of_finished_turn(workspace_dir, &execution)
                            })
                {
                    processor
                        .report_stopped_turn(client, registration, job, &changes)
                        .await;
                }
            }
        }
    }
}

/// Whether the controller turned a completion down (a 4xx answer: the job is
/// no longer this runtime's to complete), as opposed to not answering.
fn completion_refused(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.to_string().contains("status=4"))
}

fn should_self_disposition_runtime_on_shutdown(parent_dispositions_runtime: bool) -> bool {
    !parent_dispositions_runtime
}

#[derive(Debug, Clone, Copy)]
enum ExecutionMode {
    Apply,
    PlanOnly,
    ApprovalRequired,
}

impl ExecutionMode {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Apply => "apply",
            Self::PlanOnly => "plan_only",
            Self::ApprovalRequired => "approval_required",
        }
    }
}

fn execution_mode(job: &LeaseJob) -> ExecutionMode {
    job.payload
        .get("metadata")
        .and_then(|metadata| metadata.get("execution_mode"))
        .and_then(|mode| mode.as_str())
        .map(|value| match value.to_lowercase().as_str() {
            "plan_only" => ExecutionMode::PlanOnly,
            "approval_required" => ExecutionMode::ApprovalRequired,
            _ => ExecutionMode::Apply,
        })
        .unwrap_or(ExecutionMode::Apply)
}

fn should_run_batch_as_read_only_group(jobs: &[LeaseJob]) -> bool {
    jobs.len() > 1
        && jobs.iter().all(|job| {
            write_scope_mode(job).as_deref() == Some("read_only")
                && !job_requests_runtime_spread(job)
        })
}

fn should_run_batch_as_parallel_scoped_group(
    processor: &JobProcessor,
    registration: &Registration,
    jobs: &[LeaseJob],
) -> bool {
    if jobs.len() <= 1 {
        return false;
    }

    let mut owned_paths: HashSet<String> = HashSet::new();
    jobs.iter().all(|job| {
        if job_requests_runtime_spread(job)
            || !processor.can_run_parallel_scoped_worker(registration, job)
        {
            return false;
        }
        let Some(paths) = processor.parallel_scoped_scope_paths(job) else {
            return false;
        };
        for path in paths {
            if owned_paths
                .iter()
                .any(|existing| direct_write_scopes_conflict(existing, &path))
            {
                return false;
            }
            if !owned_paths.insert(path) {
                return false;
            }
        }
        true
    })
}

fn direct_write_scopes_conflict(left: &str, right: &str) -> bool {
    left == right
        || direct_write_scope_has_parent(left, right)
        || direct_write_scope_has_parent(right, left)
}

fn direct_write_scope_has_parent(path: &str, parent: &str) -> bool {
    let parent = parent.trim_end_matches("/**");
    path.len() > parent.len()
        && path.starts_with(parent)
        && path.as_bytes().get(parent.len()) == Some(&b'/')
}

fn job_requests_runtime_spread(job: &LeaseJob) -> bool {
    let Some(routing) = job
        .payload
        .get("metadata")
        .and_then(|metadata| {
            metadata
                .get("runtimeRouting")
                .or_else(|| metadata.get("runtime_routing"))
        })
        .and_then(|value| value.as_object())
    else {
        return false;
    };

    if routing
        .get("allowUntargetedAcrossPreferredRuntimes")
        .or_else(|| routing.get("allowRuntimeSpread"))
        .or_else(|| routing.get("allow_runtime_spread"))
        .and_then(|value| value.as_bool())
        == Some(true)
    {
        return true;
    }

    routing
        .get("strategy")
        .or_else(|| routing.get("mode"))
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .is_some_and(|value| matches!(value.as_str(), "spread" | "parallel" | "scale_out"))
}

fn write_scope_mode(job: &LeaseJob) -> Option<String> {
    write_scope_claim(job)
        .and_then(|scope| scope.get("mode"))
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_ascii_lowercase().replace('-', "_"))
        .filter(|value| !value.is_empty())
}

fn write_scope_coordination_required_message(job: &LeaseJob) -> Option<String> {
    let scope = write_scope_claim(job)?;
    if write_scope_mode(job).as_deref() != Some("coordination_required") {
        return None;
    }

    let rationale = scope
        .get("rationale")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("This write-heavy multi-agent job needs explicit disjoint file ownership before edits can run.");
    let reason = scope
        .get("conflict")
        .and_then(|value| value.as_object())
        .and_then(|conflict| conflict.get("reason"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let agents = scope
        .get("conflict")
        .and_then(|value| value.as_object())
        .and_then(|conflict| conflict.get("agents"))
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let mut message =
        String::from("Write-scope coordination required before this agent can edit files.");
    message.push(' ');
    message.push_str(rationale);
    if let Some(reason) = reason {
        message.push_str(" Reason: ");
        message.push_str(reason);
        message.push('.');
    }
    if !agents.is_empty() {
        message.push_str(" Affected agents: ");
        message.push_str(&agents.join(", "));
        message.push('.');
    }
    Some(message)
}

fn write_scope_claim(job: &LeaseJob) -> Option<&serde_json::Map<String, serde_json::Value>> {
    job.payload
        .get("metadata")
        .and_then(|metadata| {
            metadata
                .get("writeScope")
                .or_else(|| metadata.get("write_scope"))
        })
        .and_then(|scope| scope.as_object())
        .or_else(|| {
            job.payload
                .get("metadata")
                .and_then(|metadata| metadata.get("agent"))
                .and_then(|agent| agent.get("writeScope").or_else(|| agent.get("write_scope")))
                .and_then(|scope| scope.as_object())
        })
}

fn resolve_secrets_refresh_interval_seconds() -> u64 {
    let raw = match std::env::var("RUNTIME_SECRETS_REFRESH_INTERVAL_SECONDS") {
        Ok(value) => value,
        Err(_) => return 15,
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return 15;
    }
    match trimmed.parse::<u64>() {
        Ok(value) => value,
        Err(_) => 15,
    }
}

fn should_restart_origin_after_failed_tunnel(
    tunnel_assignment_present: bool,
    tunnel_lifecycle_present: bool,
    origin_overrides_present: bool,
) -> bool {
    tunnel_assignment_present && !tunnel_lifecycle_present && origin_overrides_present
}

enum LoopSignal {
    Completed,
    Shutdown,
    Refresh,
    Renew,
}

impl RuntimeAgent {
    async fn sleep_or_shutdown(duration: Duration, shutdown: ShutdownSignal) -> bool {
        matches!(
            Self::sleep_or_signal(duration, shutdown, None, None).await,
            LoopSignal::Shutdown
        )
    }

    async fn sleep_or_signal(
        duration: Duration,
        shutdown: ShutdownSignal,
        refresh: Option<Arc<Notify>>,
        renewal: Option<&mut watch::Receiver<Option<Registered>>>,
    ) -> LoopSignal {
        tokio::select! {
            // A timer that is already due must not win over a pending signal.
            biased;
            _ = shutdown.cancelled() => LoopSignal::Shutdown,
            _ = Self::wait_for_refresh(refresh) => LoopSignal::Refresh,
            _ = Self::wait_for_renewal(renewal) => LoopSignal::Renew,
            _ = sleep(duration) => LoopSignal::Completed,
        }
    }

    async fn wait_for_refresh(refresh: Option<Arc<Notify>>) {
        if let Some(notify) = refresh {
            notify.notified().await;
        } else {
            pending::<()>().await;
        }
    }

    /// The check `wait_for_renewal` makes, without waiting: a renewed
    /// registration was published and this loop has not acted on it yet.
    fn renewal_pending(renewal: &watch::Receiver<Option<Registered>>) -> bool {
        renewal.has_changed().unwrap_or(false) && renewal.borrow().is_some()
    }

    /// Resolves once the renewal task has published a renewed registration.
    /// `watch` is level-triggered: a value published while the loop was busy
    /// executing a job is observed at the next idle point instead of being lost.
    async fn wait_for_renewal(renewal: Option<&mut watch::Receiver<Option<Registered>>>) {
        if let Some(receiver) = renewal {
            while receiver.changed().await.is_ok() {
                if receiver.borrow().is_some() {
                    return;
                }
            }
        }
        pending::<()>().await;
    }
}

/// Ordinary batches may start a lease request at most twice a second.
/// This also bounds the loop if the controller keeps returning work that
/// the agent must immediately refuse.
fn post_batch_delay(elapsed: Duration) -> Duration {
    Duration::from_millis(500).saturating_sub(elapsed)
}

/// Whether to poll again at once after an empty lease answer instead of
/// sleeping a poll interval. A controller holds a poll that asks to wait and
/// answers when its wait runs out or when there may be work, so the runtime
/// asks again at once and leases in a fresh request. Older controllers never
/// hold a poll and the runtime sleeps as before. Only one early answer in a
/// row skips the sleep, so a controller that answers held polls at once cannot
/// spin this loop.
fn repoll_at_once(
    waited: bool,
    held_for: Duration,
    poll_interval: Duration,
    early_repolls: &mut u32,
) -> bool {
    if !waited {
        *early_repolls = 0;
        return false;
    }
    if held_for >= poll_interval {
        *early_repolls = 0;
        return true;
    }
    *early_repolls += 1;
    if *early_repolls == 1 {
        return true;
    }
    *early_repolls = 0;
    false
}

/// The names and descriptions of the project's secrets, which the agent reads to know what it was
/// given.
const SECRET_INVENTORY_ENV_KEY: &str = "INSTAFY_PROJECT_SECRET_INVENTORY";

/// The controller sends only these four settings for a subscription-bound Support job.
/// Losing the initial response must never select a runtime default or another connection.
fn initial_reasoning_grant(
    job: &LeaseJob,
    secrets: Option<&JobSecrets>,
) -> Result<Option<ReasoningGrant>> {
    let marker = job.payload.get(crate::job_proxy_auth::SUPPORT_MARKER);
    if marker.is_some()
        || secrets.is_some_and(|s| s.env.contains_key(crate::job_model::SUPPORT_ONLY))
    {
        anyhow::ensure!(
            marker.and_then(serde_json::Value::as_bool) == Some(true)
                && crate::jobs::is_support_subscription_turn(job)
                && secrets.is_some_and(support_settings_match),
            "Support subscription settings unavailable or inconsistent."
        );
        return Ok(Some(ReasoningGrant::SupportSubscription(job.id)));
    }
    Ok(secrets
        .is_some_and(|s| persistent_authorized(job, s))
        .then_some(ReasoningGrant::Persistent(job.id)))
}

fn support_settings_match(secrets: &JobSecrets) -> bool {
    let required = [
        (crate::job_model::SUPPORT_ONLY, "1"),
        (
            crate::job_model::MODEL_ENV_KEY,
            crate::job_model::ASTRA_MODEL,
        ),
        (crate::job_model::MODEL_PROVIDER_ENV_KEY, "openai"),
        ("CODEX_AGENT_REASONING_EFFORT", "ultra"),
    ];
    !secrets.research_budget.has_access_token()
        && secrets.inventory_complete
        && secrets.inventory.is_empty()
        && secrets.env.len() == required.len()
        && required
            .iter()
            .all(|(key, value)| secrets.env.get(*key).map(String::as_str) == Some(*value))
}

/// A project secret can share a name with a controller setting in the legacy env map.
/// Require a complete inventory and take the opt-in from this response only, never from
/// the process environment or a credentials refresh.
fn persistent_authorized(job: &LeaseJob, secrets: &JobSecrets) -> bool {
    let setting = |name| secrets.env.get(name).map(String::as_str);
    job.intent.as_deref() == Some("feature")
        && job.credential_id.is_some()
        && job.run_id.is_some()
        && job.engine.is_none()
        && job.grants.is_empty()
        && secrets.inventory_complete
        && setting(crate::job_model::PERSISTENT_ALLOWED) == Some("1")
        && setting("CODEX_AGENT_REASONING_EFFORT") == Some("persistent")
        && setting(crate::job_model::MODEL_ENV_KEY) == Some(crate::job_model::ASTRA_MODEL)
        && !secrets.inventory.iter().any(|secret| {
            [
                crate::job_model::PERSISTENT_ALLOWED,
                "CODEX_AGENT_REASONING_EFFORT",
                crate::job_model::MODEL_ENV_KEY,
            ]
            .iter()
            .any(|key| secret.name.eq_ignore_ascii_case(key))
        })
}

pub(crate) fn resolved_job_environment(secrets: &JobSecrets) -> HashMap<String, String> {
    let mut resolved_env = secrets.env.clone();
    // Neither the grant nor this special effort belongs to a worker or tool environment.
    resolved_env.retain(|name, value| {
        !name.eq_ignore_ascii_case(crate::job_model::PERSISTENT_ALLOWED)
            && !name.eq_ignore_ascii_case(crate::job_model::SUPPORT_ONLY)
            && !(name.eq_ignore_ascii_case("CODEX_AGENT_REASONING_EFFORT")
                && (value.trim().eq_ignore_ascii_case("persistent")
                    || secrets.env.contains_key(crate::job_model::SUPPORT_ONLY)))
    });
    crate::research_budget::ResearchBudgetAccess::scrub(&mut resolved_env);
    apply_canonical_secret_aliases(&mut resolved_env, &secrets.inventory);
    if let Some(serialized_inventory) = serialize_secret_inventory(&secrets.inventory) {
        resolved_env.insert(SECRET_INVENTORY_ENV_KEY.to_string(), serialized_inventory);
    }

    secrets.research_budget.apply(&mut resolved_env);
    resolved_env
}

/// Install a sequential job's secrets. When the fetch fails, clear whatever an
/// earlier job installed (its model and its secrets) instead of letting this
/// job run on them; the model then falls back visibly (see `job_model`). Without
/// current controller settings, use the minimum native capacity so a configured
/// lower limit is never expanded by the failed fetch. Research remains in shared
/// mode without a token, so a failed fetch cannot create a fresh local allowance.
fn install_fetched_job_secrets(
    managed_keys: &Mutex<HashSet<String>>,
    fetched: Result<JobSecrets>,
    job_id: uuid::Uuid,
) -> AgentRuntimeSettings {
    match fetched {
        Ok(secrets) => {
            apply_job_secrets(managed_keys, &secrets);
            debug!(
                job_id = %job_id,
                secret_count = secrets.env.len(),
                inventory_count = secrets.inventory.len(),
                "applied job secrets"
            );
            secrets.runtime_settings
        }
        Err(error) => {
            warn!(
                ?error,
                job_id = %job_id,
                "failed to fetch job secrets; cleared earlier credentials, using minimum native helper capacity and blocking fresh research loads"
            );
            let empty = JobSecrets {
                env: HashMap::new(),
                inventory: Vec::new(),
                inventory_complete: true,
                runtime_settings: AgentRuntimeSettings {
                    max_native_subagents: NativeSubagentLimit::MIN,
                    ..Default::default()
                },
                research_budget: crate::research_budget::ResearchBudgetAccess::unavailable(),
            };
            apply_job_secrets(managed_keys, &empty);
            empty.runtime_settings
        }
    }
}

pub(crate) fn resolved_worker_job_config(
    secrets: &JobSecrets,
) -> Result<crate::isolated_tool_worker::IsolatedWorkerJobConfig> {
    let mut environment = resolved_job_environment(secrets);
    // The controller mixes its runtime settings and granted project secrets in
    // the legacy env response. Inventory establishes provenance: a granted secret
    // must never become a trusted setting, even when its name/value matches one.
    let mut take_setting = |key: &str| {
        if !secrets.inventory_complete
            || secrets
                .inventory
                .iter()
                .any(|secret| secret.name.eq_ignore_ascii_case(key))
        {
            None
        } else {
            environment.remove(key)
        }
    };
    let model = take_setting("CODEX_MODEL");
    let reasoning_effort = take_setting("CODEX_AGENT_REASONING_EFFORT")
        .map(|raw| {
            crate::codex::parse_agent_reasoning_effort(&raw)
                .context("invalid controller-provided isolated worker reasoning effort")
        })
        .transpose()?;
    // The managed lane emits this fixed provider for the configured proxy. Do
    // not forward it as arbitrary child configuration or allow another provider.
    if let Some(provider) = take_setting("CODEX_MODEL_PROVIDER") {
        anyhow::ensure!(
            provider == "openai",
            "unsupported controller-provided isolated worker model provider"
        );
    }
    if let Some(model) = &model {
        anyhow::ensure!(
            !model.trim().is_empty() && model.len() <= 4096 && !model.contains('\0'),
            "invalid controller-provided isolated worker model"
        );
    }
    crate::research_budget::ResearchBudgetAccess::scrub(&mut environment);
    crate::isolated_tool_worker::validate_job_environment(&environment)?;
    Ok(crate::isolated_tool_worker::IsolatedWorkerJobConfig {
        environment,
        model,
        reasoning_effort,
        research_budget: secrets.research_budget.clone(),
    })
}

/// What `apply_job_secrets` sets in this process's environment: the job's resolved environment
/// without the proxy route (`runtime_contracts::proxy_route`). The turn's engine, its direct
/// worker lanes and its commands read from here where to send the turn's model traffic and its
/// proxy grant, and only the runtime's launch environment and the turn's proxy envelope
/// (`jobs::ProxyEnvGuard`) may say. A secret of one of those names set here would move the route
/// as the turn starts, since the guard reads `PROXY_BASE_URL` after the job's secrets are set, and
/// at every refresh while the turn runs. The list of the project's secrets the agent reads leaves
/// such a secret out too, since its name holds the route's value. Current controllers never
/// deliver one.
fn process_job_environment(secrets: &JobSecrets) -> HashMap<String, String> {
    let mut environment = resolved_job_environment(secrets);
    environment.retain(|name, _| !is_proxy_route_env_key(name));
    if secrets
        .inventory
        .iter()
        .any(|item| is_proxy_route_env_key(&item.name))
    {
        debug!("not setting project secrets named after the proxy route");
        let inventory: Vec<AgentSecretInventoryItem> = secrets
            .inventory
            .iter()
            .filter(|item| !is_proxy_route_env_key(&item.name))
            .cloned()
            .collect();
        match serialize_secret_inventory(&inventory) {
            Some(serialized) => {
                environment.insert(SECRET_INVENTORY_ENV_KEY.to_string(), serialized);
            }
            None => {
                environment.remove(SECRET_INVENTORY_ENV_KEY);
            }
        }
    }
    environment
}

fn apply_job_secrets(managed_keys: &Mutex<HashSet<String>>, secrets: &JobSecrets) {
    let resolved_env = process_job_environment(secrets);
    let mut guard = managed_keys.lock();

    // Host-owned research fields never inherit process launch or granted-secret values.
    let previous: Vec<String> = guard
        .iter()
        .cloned()
        .chain(crate::research_budget::ENV_KEYS.map(str::to_owned))
        .collect();
    for key in previous {
        if resolved_env.contains_key(&key) {
            continue;
        }
        unsafe { std::env::remove_var(&key) };
        guard.remove(&key);
    }

    for (key, value) in resolved_env {
        unsafe { std::env::set_var(&key, value) };
        guard.insert(key);
    }
}

fn apply_canonical_secret_aliases(
    env: &mut HashMap<String, String>,
    inventory: &[AgentSecretInventoryItem],
) {
    ensure_provider_canonical_secret(env, inventory, "github", "GITHUB_TOKEN");
}

fn ensure_provider_canonical_secret(
    env: &mut HashMap<String, String>,
    inventory: &[AgentSecretInventoryItem],
    provider: &str,
    canonical_name: &str,
) {
    if env_contains_key_ci(env, canonical_name) {
        return;
    }

    let Some(value) = resolve_provider_secret_value(env, inventory, provider, canonical_name)
    else {
        return;
    };
    env.insert(canonical_name.to_string(), value);
}

fn serialize_secret_inventory(inventory: &[AgentSecretInventoryItem]) -> Option<String> {
    if inventory.is_empty() {
        return None;
    }

    let mut payload: Vec<serde_json::Value> = Vec::new();
    for item in inventory {
        let name = item.name.trim();
        if name.is_empty() || name.eq_ignore_ascii_case(crate::job_model::PERSISTENT_ALLOWED) {
            continue;
        }
        let description = item
            .description
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        payload.push(json!({
            "name": name,
            "description": description,
        }));
    }

    if payload.is_empty() {
        return None;
    }

    serde_json::to_string(&payload).ok()
}

fn env_contains_key_ci(env: &HashMap<String, String>, name: &str) -> bool {
    env.keys().any(|key| key.eq_ignore_ascii_case(name))
}

fn find_env_value_ci(env: &HashMap<String, String>, name: &str) -> Option<String> {
    for (key, value) in env {
        if key.eq_ignore_ascii_case(name) {
            return Some(value.clone());
        }
    }
    None
}

fn resolve_provider_secret_value(
    env: &HashMap<String, String>,
    inventory: &[AgentSecretInventoryItem],
    provider: &str,
    canonical_name: &str,
) -> Option<String> {
    if let Some(value) = find_env_value_ci(env, canonical_name) {
        return Some(value);
    }

    let keywords = provider_keywords(provider);
    let mut provider_candidates: Vec<String> = Vec::new();
    for item in inventory {
        let name = item.name.trim();
        if name.is_empty() || find_env_value_ci(env, name).is_none() {
            continue;
        }
        let provider_match = text_contains_any_keyword_ci(name, keywords)
            || item
                .description
                .as_deref()
                .map(|value| text_contains_any_keyword_ci(value, keywords))
                .unwrap_or(false);
        if provider_match {
            push_unique_case_insensitive(&mut provider_candidates, name);
        }
    }

    if let Some(best) = provider_candidates.first() {
        return find_env_value_ci(env, best);
    }

    let mut available_inventory_names: Vec<String> = Vec::new();
    for item in inventory {
        let name = item.name.trim();
        if name.is_empty() || find_env_value_ci(env, name).is_none() {
            continue;
        }
        push_unique_case_insensitive(&mut available_inventory_names, name);
    }
    if available_inventory_names.len() == 1 {
        if let Some(name) = available_inventory_names.first() {
            return find_env_value_ci(env, name);
        }
    }

    None
}

fn provider_keywords(provider: &str) -> &'static [&'static str] {
    match provider.trim().to_ascii_lowercase().as_str() {
        "github" => &["github"],
        _ => &[],
    }
}

fn text_contains_any_keyword_ci(value: &str, keywords: &[&str]) -> bool {
    if keywords.is_empty() {
        return false;
    }
    let lowered = value.to_ascii_lowercase();
    keywords.iter().any(|keyword| lowered.contains(keyword))
}

fn push_unique_case_insensitive(values: &mut Vec<String>, candidate: &str) {
    if values
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(candidate))
    {
        return;
    }
    values.push(candidate.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn a_batch_only_waits_out_the_rest_of_its_minimum_interval() {
        for (elapsed, delay) in [(0, 500), (190, 310), (499, 1), (500, 0), (12_000, 0)] {
            assert_eq!(
                post_batch_delay(Duration::from_millis(elapsed)),
                Duration::from_millis(delay)
            );
        }
    }

    #[tokio::test]
    async fn a_long_batch_still_observes_shutdown_and_renewal_before_another_lease() {
        let delay = post_batch_delay(Duration::from_secs(5));
        assert!(delay.is_zero());
        let shutdown = ShutdownSignal::new();
        shutdown.cancel();
        assert!(matches!(
            RuntimeAgent::sleep_or_signal(delay, shutdown, None, None).await,
            LoopSignal::Shutdown
        ));
        let (sender, mut receiver) = watch::channel::<Option<Registered>>(None);
        sender.send_replace(Some(test_registered()));
        assert!(matches!(
            RuntimeAgent::sleep_or_signal(delay, ShutdownSignal::new(), None, Some(&mut receiver))
                .await,
            LoopSignal::Renew
        ));
        assert!(matches!(
            RuntimeAgent::sleep_or_signal(delay, ShutdownSignal::new(), None, None).await,
            LoopSignal::Completed
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn tunnel_refresh_interrupts_the_remaining_batch_delay() {
        let refresh = Arc::new(Notify::new());
        let waiting = RuntimeAgent::sleep_or_signal(
            post_batch_delay(Duration::from_millis(100)),
            ShutdownSignal::new(),
            Some(refresh.clone()),
            None,
        );
        // Tunnel expiry notifies current waiters, so start waiting first.
        let (signal, ()) = tokio::join!(biased; waiting, async { refresh.notify_waiters() });
        assert!(matches!(signal, LoopSignal::Refresh));
    }

    #[test]
    fn a_held_lease_poll_is_followed_at_once_and_a_quick_one_only_once() {
        let poll = Duration::from_secs(2);
        let mut early = 0;
        // A controller that does not hold polls: sleep as before.
        assert!(!repoll_at_once(
            false,
            Duration::from_millis(30),
            poll,
            &mut early
        ));
        // Held for its wait: ask again at once, every time.
        for _ in 0..3 {
            assert!(repoll_at_once(
                true,
                Duration::from_secs(10),
                poll,
                &mut early
            ));
        }
        // Answered early because work may be queued: ask again at once...
        assert!(repoll_at_once(
            true,
            Duration::from_millis(300),
            poll,
            &mut early
        ));
        // ...but a second early answer in a row sleeps, so nothing can spin.
        assert!(!repoll_at_once(
            true,
            Duration::from_millis(300),
            poll,
            &mut early
        ));
        assert!(repoll_at_once(
            true,
            Duration::from_millis(300),
            poll,
            &mut early
        ));
        assert!(!repoll_at_once(
            true,
            Duration::from_millis(5),
            poll,
            &mut early
        ));
    }

    #[test]
    fn a_renewed_registration_is_pending_until_the_loop_takes_it() {
        let (sender, mut receiver) = watch::channel::<Option<Registered>>(None);
        assert!(!RuntimeAgent::renewal_pending(&receiver));
        sender.send_replace(None);
        assert!(!RuntimeAgent::renewal_pending(&receiver));
        receiver.borrow_and_update();
        sender.send_replace(Some(test_registered()));
        assert!(RuntimeAgent::renewal_pending(&receiver));
    }

    #[test]
    fn a_failed_secrets_fetch_clears_previous_settings_without_expanding_native_capacity() {
        // The key stands in for CODEX_MODEL and every other managed key: a job
        // whose own fetch failed must not run on what an earlier job installed.
        const KEY: &str = "INSTAFY_TEST_PREVIOUS_JOB_SECRET_FETCH_FAILURE";
        let managed = Mutex::new(HashSet::new());
        for previous_limit in [1, 2, 10, 64] {
            let installed = install_fetched_job_secrets(
                &managed,
                Ok(JobSecrets {
                    env: HashMap::from([(KEY.to_string(), "gpt-6-luna".to_string())]),
                    inventory: Vec::new(),
                    inventory_complete: true,
                    runtime_settings: AgentRuntimeSettings {
                        max_native_subagents: NativeSubagentLimit::try_from(previous_limit)
                            .unwrap(),
                        ..Default::default()
                    },
                    research_budget: Default::default(),
                }),
                Uuid::new_v4(),
            );
            assert_eq!(std::env::var(KEY).as_deref(), Ok("gpt-6-luna"));
            assert_eq!(installed.max_native_subagents.get(), previous_limit);
            let fallback = install_fetched_job_secrets(
                &managed,
                Err(anyhow::anyhow!("fetch failed")),
                Uuid::new_v4(),
            );
            assert!(std::env::var(KEY).is_err());
            assert_eq!(
                *managed.lock(),
                HashSet::from([crate::research_budget::ENV_KEYS[0].to_string()])
            );
            assert_eq!(
                std::env::var(crate::research_budget::ENV_KEYS[0]).as_deref(),
                Ok("1")
            );
            assert_eq!(fallback.max_native_subagents, NativeSubagentLimit::MIN);
            assert!(fallback.max_native_subagents.get() <= previous_limit);
        }
        apply_job_secrets(
            &managed,
            &JobSecrets {
                env: HashMap::new(),
                inventory: Vec::new(),
                inventory_complete: true,
                runtime_settings: Default::default(),
                research_budget: Default::default(),
            },
        );
    }

    #[test]
    fn research_capability_is_separate_from_granted_secrets_in_every_worker_path() {
        let keys = crate::research_budget::ENV_KEYS;
        let mut secrets = JobSecrets {
            env: HashMap::from([
                (keys[0].into(), "0".into()),
                (keys[1].into(), "https://untrusted.invalid".into()),
                (keys[2].to_ascii_lowercase(), "granted-token".into()),
            ]),
            inventory: Vec::new(),
            inventory_complete: true,
            runtime_settings: Default::default(),
            research_budget: crate::research_budget::ResearchBudgetAccess::from_controller(
                true,
                "http://127.0.0.1:8787",
                Some("job-one-research-token".into()),
            ),
        };
        let environment = resolved_job_environment(&secrets);
        assert_eq!(environment[keys[0]], "1");
        assert_eq!(environment[keys[1]], "http://127.0.0.1:8787");
        assert_eq!(environment[keys[2]], "job-one-research-token");
        assert!(!environment.values().any(|value| value == "granted-token"));
        let isolated = resolved_worker_job_config(&secrets).unwrap();
        assert!(
            keys.iter()
                .all(|key| !isolated.environment.contains_key(*key))
        );
        let mut isolated_environment = isolated.environment;
        isolated.research_budget.apply(&mut isolated_environment);
        assert_eq!(isolated_environment, environment);
        assert!(!isolated_environment.contains_key("CONTROLLER_ACCESS_TOKEN"));
        secrets.research_budget = Default::default();
        assert!(resolved_job_environment(&secrets).is_empty());
        let mut later_environment = environment;
        resolved_worker_job_config(&secrets)
            .unwrap()
            .research_budget
            .apply(&mut later_environment);
        assert!(later_environment.is_empty());
    }

    #[test]
    fn scoped_worker_settings_are_separated_from_granted_secrets() {
        let secrets = JobSecrets {
            env: HashMap::from([
                ("CODEX_MODEL".into(), "configured-model".into()),
                ("CODEX_AGENT_REASONING_EFFORT".into(), "high".into()),
                ("CODEX_MODEL_PROVIDER".into(), "openai".into()),
                ("PROJECT_TOKEN".into(), "inert-project-secret".into()),
            ]),
            inventory: vec![AgentSecretInventoryItem {
                name: "PROJECT_TOKEN".into(),
                description: None,
            }],
            inventory_complete: true,
            runtime_settings: AgentRuntimeSettings::default(),
            research_budget: Default::default(),
        };
        let mut config = resolved_worker_job_config(&secrets).unwrap();
        assert_eq!(config.model.as_deref(), Some("configured-model"));
        assert_eq!(
            config.reasoning_effort,
            Some(codex_protocol::openai_models::ReasoningEffort::High)
        );
        let inventory = config
            .environment
            .remove("INSTAFY_PROJECT_SECRET_INVENTORY")
            .expect("scoped secret inventory");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&inventory).unwrap(),
            json!([{ "name": "PROJECT_TOKEN", "description": null }])
        );
        assert_eq!(
            config.environment,
            HashMap::from([
                ("PROJECT_TOKEN".into(), "inert-project-secret".into()),
                // Preserve the ordinary secret resolver's canonical alias.
                ("GITHUB_TOKEN".into(), "inert-project-secret".into()),
            ])
        );
        assert_eq!(secrets.env["CODEX_MODEL"], "configured-model");
    }

    #[test]
    fn scoped_worker_rejects_granted_secrets_named_like_trusted_settings() {
        for (key, value) in [
            ("CODEX_MODEL", "configured-model"),
            ("CODEX_AGENT_REASONING_EFFORT", "high"),
            ("CODEX_MODEL_PROVIDER", "openai"),
        ] {
            let secrets = JobSecrets {
                env: HashMap::from([(key.into(), value.into())]),
                inventory: vec![AgentSecretInventoryItem {
                    // Provenance matching must not become case-sensitive.
                    name: key.to_ascii_lowercase(),
                    description: None,
                }],
                inventory_complete: true,
                runtime_settings: AgentRuntimeSettings::default(),
                research_budget: Default::default(),
            };
            let error = resolved_worker_job_config(&secrets).err().unwrap();
            assert!(
                error
                    .to_string()
                    .contains("reserved isolated worker environment key")
            );
        }
    }

    #[test]
    fn scoped_worker_does_not_promote_unknown_reserved_environment_keys() {
        for key in [
            "CODEX_HOME",
            "OPENAI_BASE_URL",
            "CONTROLLER_ACCESS_TOKEN",
            "codeX_model",
        ] {
            let secrets = JobSecrets {
                env: HashMap::from([(key.into(), "inert-value".into())]),
                inventory: Vec::new(),
                inventory_complete: true,
                runtime_settings: AgentRuntimeSettings::default(),
                research_budget: Default::default(),
            };
            let error = resolved_worker_job_config(&secrets).err().unwrap();
            assert!(
                error
                    .to_string()
                    .contains("reserved isolated worker environment key")
            );
        }
    }

    #[test]
    fn scoped_worker_rejects_invalid_controller_settings_without_printing_values() {
        for (key, value) in [
            ("CODEX_MODEL_PROVIDER", "untrusted-provider"),
            ("CODEX_AGENT_REASONING_EFFORT", "untrusted-effort"),
            ("CODEX_MODEL", "model\0invalid"),
        ] {
            let secrets = JobSecrets {
                env: HashMap::from([(key.into(), value.into())]),
                inventory: Vec::new(),
                inventory_complete: true,
                runtime_settings: AgentRuntimeSettings::default(),
                research_budget: Default::default(),
            };
            let error = resolved_worker_job_config(&secrets).err().unwrap();
            assert!(!error.to_string().contains(value));
        }
    }

    #[test]
    fn scoped_worker_cannot_trust_settings_without_complete_secret_inventory() {
        let secrets = JobSecrets {
            env: HashMap::from([("CODEX_MODEL".into(), "unattributed-model".into())]),
            inventory: Vec::new(),
            inventory_complete: false,
            runtime_settings: AgentRuntimeSettings::default(),
            research_budget: Default::default(),
        };
        let error = resolved_worker_job_config(&secrets).err().unwrap();
        assert!(
            error
                .to_string()
                .contains("reserved isolated worker environment key")
        );
    }

    #[test]
    fn redelivered_command_reuses_terminal_outcome_instead_of_resubmitting() {
        let command_id = Uuid::new_v4();
        let expected = ActiveTurnInputOutcome::Applied {
            codex_turn_id: "turn-1".to_string(),
        };
        let outcomes = HashMap::from([(command_id, expected.clone())]);

        assert_eq!(
            cached_terminal_job_input_outcome(&outcomes, &command_id),
            Some(expected)
        );
        assert_eq!(
            cached_terminal_job_input_outcome(&outcomes, &Uuid::new_v4()),
            None
        );
    }

    #[tokio::test]
    async fn shutdown_signal_remains_observable_after_work_finishes() {
        let shutdown = ShutdownSignal::new();
        shutdown.cancel();

        tokio::time::timeout(Duration::from_secs(1), shutdown.cancelled())
            .await
            .expect("sticky shutdown must not wait for a second notification");
    }

    #[tokio::test]
    async fn shutdown_signal_wakes_every_current_waiter() {
        let shutdown = ShutdownSignal::new();
        let first = tokio::spawn({
            let shutdown = shutdown.clone();
            async move { shutdown.cancelled().await }
        });
        let second = tokio::spawn({
            let shutdown = shutdown.clone();
            async move { shutdown.cancelled().await }
        });

        tokio::task::yield_now().await;
        shutdown.cancel();

        tokio::time::timeout(Duration::from_secs(1), async {
            first.await.expect("first waiter should exit");
            second.await.expect("second waiter should exit");
        })
        .await
        .expect("all shutdown waiters should wake");
    }

    #[test]
    fn desktop_parent_is_the_only_shutdown_disposition_actor() {
        assert!(!should_self_disposition_runtime_on_shutdown(true));
        assert!(should_self_disposition_runtime_on_shutdown(false));
    }

    #[test]
    fn registration_renewal_is_disabled_without_a_known_expiry() {
        let now = Utc.with_ymd_and_hms(2026, 8, 18, 12, 3, 43).unwrap();
        assert!(agent_token_remaining_lifetime(None, now).is_none());
        assert!(agent_token_remaining_lifetime(Some(""), now).is_none());
        assert!(agent_token_remaining_lifetime(Some("not-a-timestamp"), now).is_none());
        assert!(registration_renewal_delay(None).is_none());
    }

    #[test]
    fn registration_renewal_fires_at_half_of_the_remaining_lifetime() {
        // Incident timeline: registered 12:03:43Z with a 3600 s agent token.
        let registered_at = Utc.with_ymd_and_hms(2026, 8, 18, 12, 3, 43).unwrap();
        let expires_at = "2026-08-18T13:03:43Z";
        let remaining = agent_token_remaining_lifetime(Some(expires_at), registered_at)
            .expect("remaining lifetime");
        assert_eq!(remaining, Duration::from_secs(3600));
        assert_eq!(
            registration_renewal_delay(Some(remaining)),
            Some(Duration::from_secs(1800))
        );

        // A retry later in the lifetime halves what is left, never overshoots expiry.
        let later = Utc.with_ymd_and_hms(2026, 8, 18, 12, 53, 43).unwrap();
        let remaining =
            agent_token_remaining_lifetime(Some(expires_at), later).expect("remaining lifetime");
        assert_eq!(remaining, Duration::from_secs(600));
        assert_eq!(
            registration_renewal_delay(Some(remaining)),
            Some(Duration::from_secs(300))
        );
    }

    #[test]
    fn registration_renewal_floors_when_the_token_already_expired() {
        // 13:04:44Z is when the lease 401 was observed; the token lapsed a minute earlier.
        let now = Utc.with_ymd_and_hms(2026, 8, 18, 13, 4, 44).unwrap();
        let remaining = agent_token_remaining_lifetime(Some("2026-08-18T13:03:43Z"), now)
            .expect("remaining lifetime");
        assert_eq!(remaining, Duration::ZERO);
        assert_eq!(
            registration_renewal_delay(Some(remaining)),
            Some(MIN_REGISTRATION_RENEWAL_DELAY)
        );
    }

    #[test]
    fn registration_renewal_clamps_very_short_and_very_long_lifetimes() {
        assert_eq!(
            registration_renewal_delay(Some(Duration::from_secs(20))),
            Some(MIN_REGISTRATION_RENEWAL_DELAY)
        );
        assert_eq!(
            registration_renewal_delay(Some(Duration::from_secs(60))),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            registration_renewal_delay(Some(Duration::from_secs(100 * 60 * 60))),
            Some(MAX_REGISTRATION_RENEWAL_DELAY)
        );
        assert!(MIN_REGISTRATION_RENEWAL_DELAY <= REGISTRATION_RENEWAL_RETRY_DELAY);
        assert!(REGISTRATION_RENEWAL_RETRY_DELAY < MAX_REGISTRATION_RENEWAL_DELAY);
    }

    /// The first consumer to report a rejected credential must be served
    /// immediately — a paused first renewal would keep the runtime invisible to
    /// the controller for exactly as long as the pause (#144).
    #[test]
    fn the_first_on_demand_renewal_is_not_paced() {
        assert_eq!(on_demand_renewal_backoff(None, Instant::now()), None);
    }

    /// A credential the controller keeps rejecting must not turn every rejected
    /// request into a register call.
    #[test]
    fn a_rapid_second_on_demand_renewal_waits_out_the_floor() {
        let now = Instant::now();
        let last = now - Duration::from_secs(5);
        assert_eq!(
            on_demand_renewal_backoff(Some(last), now),
            Some(MIN_ON_DEMAND_RENEWAL_INTERVAL - Duration::from_secs(5))
        );
    }

    #[test]
    fn an_on_demand_renewal_after_the_floor_runs_immediately() {
        let now = Instant::now();
        let last = now - (MIN_ON_DEMAND_RENEWAL_INTERVAL + Duration::from_secs(1));
        assert_eq!(on_demand_renewal_backoff(Some(last), now), None);
    }

    #[test]
    fn registration_renewal_accepts_offset_timestamps() {
        let now = Utc.with_ymd_and_hms(2026, 8, 18, 12, 0, 0).unwrap();
        let remaining = agent_token_remaining_lifetime(Some(" 2026-08-18T14:00:00+02:00 "), now)
            .expect("remaining lifetime");
        assert_eq!(remaining, Duration::ZERO);
    }

    #[tokio::test]
    async fn renewal_published_while_busy_is_observed_at_the_next_idle_point() {
        let (sender, mut receiver) = watch::channel::<Option<Registered>>(None);
        // The renewal task publishes while the lease loop is executing a job...
        sender
            .send(Some(test_registered()))
            .expect("receiver alive");

        // ...and the loop picks it up as soon as it reaches an idle wait.
        let signal = tokio::time::timeout(
            Duration::from_secs(1),
            RuntimeAgent::sleep_or_signal(
                Duration::from_secs(30),
                ShutdownSignal::new(),
                None,
                Some(&mut receiver),
            ),
        )
        .await
        .expect("renewal must not wait for the idle sleep to elapse");
        assert!(matches!(signal, LoopSignal::Renew));
        assert!(receiver.borrow().is_some());
    }

    #[tokio::test]
    async fn idle_wait_completes_normally_without_a_renewal() {
        let (sender, mut receiver) = watch::channel::<Option<Registered>>(None);
        // A renewal task that exited without renewing (unknown expiry) drops the sender.
        drop(sender);

        let signal = tokio::time::timeout(
            Duration::from_secs(1),
            RuntimeAgent::sleep_or_signal(
                Duration::from_millis(10),
                ShutdownSignal::new(),
                None,
                Some(&mut receiver),
            ),
        )
        .await
        .expect("idle sleep must still elapse");
        assert!(matches!(signal, LoopSignal::Completed));
    }

    fn test_registration() -> Registration {
        Registration {
            runtime_id: Uuid::new_v4(),
            agent_token: "agent-token".to_string(),
            runtime_token: Some("runtime-token".to_string()),
            lease_url: reqwest::Url::parse("http://127.0.0.1/agent/lease").unwrap(),
            heartbeat_url: reqwest::Url::parse("http://127.0.0.1/agent/heartbeat").unwrap(),
            stop_url: None,
            lease_id: None,
            proxy: None,
            lease_scope: None,
            tenant_projects: Vec::new(),
            workspace_manifest: None,
            parent_lease_id: None,
            agent_token_scopes: Vec::new(),
            agent_token_issued_at: None,
            agent_token_expires_at: Some("2026-08-18T13:03:43Z".to_string()),
            agent_token_ttl: Some(3600),
        }
    }

    /// A renewed registration, as the renewal task publishes it: one of a runtime without a lane.
    fn test_registered() -> Registered {
        Registered {
            registration: test_registration(),
            claude_code: None,
        }
    }

    #[test]
    fn runtime_token_without_tunnel_assignment_does_not_restart_origin() {
        assert!(!should_restart_origin_after_failed_tunnel(
            false, false, true
        ));
    }

    #[test]
    fn failed_tunnel_lifecycle_restarts_origin_without_tunnel_metadata() {
        assert!(should_restart_origin_after_failed_tunnel(true, false, true));
    }

    #[test]
    fn successful_tunnel_lifecycle_keeps_registered_origin() {
        assert!(!should_restart_origin_after_failed_tunnel(true, true, true));
    }

    #[test]
    fn apply_canonical_secret_aliases_supports_generic_names_with_provider_description() {
        let mut env = HashMap::from([("TOKEN".to_string(), "token-value".to_string())]);
        let inventory = vec![AgentSecretInventoryItem {
            name: "TOKEN".to_string(),
            description: Some("Token for GitHub issue reads".to_string()),
        }];

        apply_canonical_secret_aliases(&mut env, &inventory);

        assert_eq!(env.get("GITHUB_TOKEN"), Some(&"token-value".to_string()));
    }

    #[test]
    fn apply_canonical_secret_aliases_uses_single_secret_fallback() {
        let mut env = HashMap::from([("TOKEN".to_string(), "token-value".to_string())]);
        let inventory = vec![AgentSecretInventoryItem {
            name: "TOKEN".to_string(),
            description: None,
        }];

        apply_canonical_secret_aliases(&mut env, &inventory);

        assert_eq!(env.get("GITHUB_TOKEN"), Some(&"token-value".to_string()));
    }

    #[test]
    fn write_scope_coordination_required_explains_apply_guardrail() {
        let job = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "coordination_required",
                "rationale": "overlapping file ownership",
                "conflict": {
                    "reason": "overlapping_write_scope",
                    "agents": ["@ben", "@octo"]
                }
            }
        }));

        let message = write_scope_coordination_required_message(&job)
            .expect("coordination-required scope should block");
        assert!(message.contains("Write-scope coordination required"));
        assert!(message.contains("overlapping_write_scope"));
        assert!(message.contains("@ben, @octo"));
    }

    #[test]
    fn write_scope_owned_paths_do_not_block_apply_jobs() {
        let job = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "owned",
                "ownedPaths": ["src/App.tsx"],
                "rationale": "explicit owned path"
            }
        }));

        assert!(write_scope_coordination_required_message(&job).is_none());
    }

    #[test]
    fn read_only_batches_can_be_leased_together() {
        let first = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "read_only",
                "rationale": "security audit"
            }
        }));
        let second = lease_job_with_metadata(json!({
            "agent": {
                "writeScope": {
                    "mode": "read-only",
                    "rationale": "security audit"
                }
            }
        }));

        assert!(should_run_batch_as_read_only_group(&[first, second]));
    }

    #[test]
    fn runtime_spread_read_only_jobs_are_not_batched_inside_one_runtime() {
        let first = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "read_only"
            },
            "runtimeRouting": {
                "strategy": "spread"
            }
        }));
        let second = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "read_only"
            }
        }));

        assert!(!should_run_batch_as_read_only_group(&[first, second]));
    }

    #[test]
    fn write_batches_stay_serial_inside_one_runtime() {
        let read_only = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "read_only"
            }
        }));
        let owned = lease_job_with_metadata(json!({
            "writeScope": {
                "mode": "owned",
                "ownedPaths": ["src/App.tsx"]
            }
        }));

        assert!(!should_run_batch_as_read_only_group(&[read_only, owned]));
    }

    #[test]
    fn exact_owned_write_paths_detect_parent_child_conflicts() {
        assert!(direct_write_scopes_conflict(
            "tmp/work/alpha",
            "tmp/work/alpha/bravo.txt"
        ));
        assert!(direct_write_scopes_conflict(
            "tmp/work/alpha/bravo.txt",
            "tmp/work/alpha"
        ));
        assert!(direct_write_scopes_conflict(
            "tmp/work/alpha.txt",
            "tmp/work/alpha.txt"
        ));
        assert!(!direct_write_scopes_conflict(
            "tmp/work/alpha.txt",
            "tmp/work/alpha-notes.txt"
        ));
        assert!(direct_write_scopes_conflict(
            "tmp/work/alpha/**",
            "tmp/work/alpha/bravo.txt"
        ));
        assert!(direct_write_scopes_conflict(
            "tmp/work/alpha/bravo.txt",
            "tmp/work/alpha/**"
        ));
        assert!(!direct_write_scopes_conflict(
            "tmp/work/alpha/**",
            "tmp/work/alpha-notes/bravo.txt"
        ));
    }

    fn lease_job_with_metadata(metadata: serde_json::Value) -> LeaseJob {
        LeaseJob {
            id: Uuid::new_v4(),
            intent: Some("feature".to_string()),
            project_id: Some(Uuid::new_v4()),
            run_id: Some(Uuid::new_v4()),
            conversation_id: Some(Uuid::new_v4()),
            session_id: None,
            credential_id: None,
            payload: json!({
                "prompt_text": "edit files",
                "metadata": metadata
            }),
            proxy: None,
            controller_token: None,
            controller_token_scopes: None,
            controller_token_expires_at: None,
            workspace_token: None,
            workspace_token_scopes: None,
            workspace_token_expires_at: None,
            lease_attempts: 1,
            grants: Vec::new(),
            grant_token: None,
            engine: None,
            claude_code_login_id: None,
        }
    }
}
