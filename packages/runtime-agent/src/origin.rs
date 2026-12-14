use std::collections::BTreeMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, Utc};
use origin_http_server::config::{ServerConfig, SharedControllerToken};
use origin_http_server::server::OriginHttpServer;
use origin_http_server::working_state::WorkingState;
use reqwest::Url;
use serde::Serialize;
use serde_json::{Map as JsonMap, Value};
use tokio::sync::RwLock;
use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{Config, OriginSettings};

#[derive(Clone, Debug)]
pub struct OriginTunnelSnapshot {
    pub provider: String,
    pub hostname: String,
    pub url: String,
    pub tunnel_id: String,
    pub status: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_rotation_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Default)]
pub struct OriginLaunchOverrides {
    pub tunnel: Option<OriginTunnelSnapshot>,
    pub controller_token: Option<String>,
    /// Live token handle so origin loops (presence) follow registration
    /// renewals instead of beating with the spawn-time token forever (#144).
    pub controller_token_source: Option<SharedControllerToken>,
}

/// Identity and loopback endpoint of the origin HTTP server hosted inside
/// this runtime process, captured from the actual listener at startup. Used
/// by the job lifecycle to keep workspace-sync byte transfers on the local
/// listener instead of round-tripping through the controller's tunnel proxy
/// when the sync targets the very origin this process serves (#153).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalOriginSync {
    pub origin_id: Uuid,
    pub endpoint: String,
    /// Brings this origin's checkout up to date without a write credential,
    /// for a turn that could not get a workspace lease.
    pub read_only_refresh: Option<ReadOnlyRefresh>,
    /// What the working folder holds that canonical does not, asked in
    /// process: the change check of a rolling save. `None` for a Desktop
    /// folder or a checkout without a canonical remote, which never take
    /// rolling saves.
    pub working_state: Option<WorkingStateProbe>,
}

type ReadOnlyRefreshFuture = Pin<Box<dyn Future<Output = Result<Value>> + Send>>;

/// The read-only refresh of the origin hosted by this process: fetch
/// canonical `main` with the origin's own read credential and move the
/// checkout only when it holds nothing unpublished. Resolves to the origin's
/// refresh report.
#[derive(Clone)]
pub struct ReadOnlyRefresh(Arc<dyn Fn() -> ReadOnlyRefreshFuture + Send + Sync>);

impl ReadOnlyRefresh {
    pub fn new<F, Fut>(refresh: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        Self(Arc::new(move || Box::pin(refresh())))
    }

    pub async fn run(&self) -> Result<Value> {
        (self.0)().await
    }
}

impl std::fmt::Debug for ReadOnlyRefresh {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ReadOnlyRefresh")
    }
}

impl PartialEq for ReadOnlyRefresh {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ReadOnlyRefresh {}

type WorkingStateFuture = Pin<Box<dyn Future<Output = Result<WorkingState>> + Send>>;

/// The in-process working state of the origin hosted by this process (see
/// `origin_http_server::working_state`): no network, no credential, no lock.
#[derive(Clone)]
pub struct WorkingStateProbe {
    read: Arc<dyn Fn() -> WorkingStateFuture + Send + Sync>,
    has_saved_fingerprint: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl WorkingStateProbe {
    pub fn new<F, Fut>(probe: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<WorkingState>> + Send + 'static,
    {
        Self {
            read: Arc::new(move || Box::pin(probe())),
            has_saved_fingerprint: None,
        }
    }

    pub(crate) fn with_save_history(
        mut self,
        has_saved_fingerprint: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        self.has_saved_fingerprint = Some(Arc::new(has_saved_fingerprint));
        self
    }

    pub(crate) fn may_be_unchanged(&self) -> bool {
        self.has_saved_fingerprint
            .as_ref()
            .is_none_or(|has_saved| has_saved())
    }

    pub async fn state(&self) -> Result<WorkingState> {
        (self.read)().await
    }
}

impl std::fmt::Debug for WorkingStateProbe {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("WorkingStateProbe")
    }
}

impl PartialEq for WorkingStateProbe {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.read, &other.read)
    }
}

impl Eq for WorkingStateProbe {}

type UnsavedPutBackFuture = Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send>>;

/// Puts a stopped turn's unsaved change back in the folder of the origin
/// hosted by this process, with what the files held kept as unsaved work: what
/// a person's Undo of it does (see `origin_http_server::routes`). Given what
/// the turn left in each file (its blob id, or `None` for nothing there), it
/// resolves to the files it put back or removed, none when no file holds the
/// change any more. It fails, leaving every file as it is, when one of them
/// changed since or the folder is being written.
#[derive(Clone)]
pub struct UnsavedPutBack(
    Arc<dyn Fn(BTreeMap<String, Option<String>>) -> UnsavedPutBackFuture + Send + Sync>,
);

impl UnsavedPutBack {
    pub fn new<F, Fut>(put_back: F) -> Self
    where
        F: Fn(BTreeMap<String, Option<String>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Vec<String>>> + Send + 'static,
    {
        Self(Arc::new(move |expected| Box::pin(put_back(expected))))
    }

    pub async fn run(&self, expected: BTreeMap<String, Option<String>>) -> Result<Vec<String>> {
        (self.0)(expected).await
    }
}

pub struct OriginService {
    server: Option<OriginHttpServer>,
    presence_metadata: Option<Arc<RwLock<Value>>>,
    local_sync: Option<LocalOriginSync>,
    unsaved_put_back: Option<UnsavedPutBack>,
    /// Brings a Claude Code turn's folder of its own into this origin's folder
    /// (docs/Local-Engine-Turns.md 11.23).
    turn_folders: Option<origin_http_server::server::TurnFolders>,
}

impl OriginService {
    pub async fn try_start(
        config: Arc<Config>,
        overrides: Option<OriginLaunchOverrides>,
    ) -> Result<Option<Self>> {
        Self::try_start_with_http(config, overrides, None).await
    }

    pub(crate) async fn try_start_with_http(
        config: Arc<Config>,
        overrides: Option<OriginLaunchOverrides>,
        registration_http: Option<&reqwest::Client>,
    ) -> Result<Option<Self>> {
        let mut settings = match &config.origin {
            Some(settings) => settings.clone(),
            None => return Ok(None),
        };

        let mut controller_token_source = None;
        if let Some(overrides) = &overrides {
            controller_token_source = overrides.controller_token_source.clone();
        }
        if let Some(overrides) = overrides {
            if let Some(token) = overrides
                .controller_token
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                settings.controller_internal_token = Some(token.to_string());
            }
            if let Some(tunnel) = overrides.tunnel {
                settings.tunnel_provider = Some(tunnel.provider);
                settings.tunnel_hostname = Some(tunnel.hostname);
                settings.tunnel_url = Some(tunnel.url);
                settings.tunnel_id = Some(tunnel.tunnel_id);
                settings.tunnel_status = tunnel.status;
                settings.tunnel_expires_at = tunnel.expires_at;
                settings.tunnel_last_rotation_at = Some(tunnel.last_rotation_at);
            }
        }

        let controller_token = settings
            .controller_internal_token
            .clone()
            .ok_or_else(|| anyhow!("ORIGIN_INTERNAL_TOKEN must be set when origin is enabled"))?;

        let workspace_root = Self::resolve_workspace_root(&config)?;

        let server_config = ServerConfig {
            project_id: config.project_id,
            origin_id: settings.origin_id,
            workspace_root,
            git_remote_url: settings.git_remote_url.clone(),
            git_remote_base_url: None,
            git_branch: settings.git_branch.clone(),
            git_remote_name: settings.git_remote_name.clone(),
            git_author_name: settings.git_author_name.clone(),
            git_author_email: settings.git_author_email.clone(),
            bind_host: settings.bind_host.clone(),
            bind_port: settings.bind_port,
            controller_base_url: config.controller_base_url.clone(),
            controller_internal_token: Some(controller_token.clone()),
            controller_token_source,
            jwks_url: settings.jwks_url.clone(),
            skip_auth: settings.skip_auth,
            enable_presence_heartbeat: settings.enable_presence_heartbeat,
            presence_interval: settings.presence_interval,
            max_archive_bytes: settings.max_archive_bytes,
            staging_base: settings.staging_root.clone(),
            multi_tenant: false,
            // A desktop origin serves a folder the user owns. Only the modes
            // registered as service-owned below count as hosted; anything
            // unrecognised falls back to desktop there too.
            hosted_checkout: matches!(settings.mode.as_str(), "efs" | "hosted"),
        };

        // A Desktop folder seeded before this space had a git remote holds only the bundled
        // Instafy files, and the checkout refuses any folder with files in it: clear it first, so
        // this runtime can register (see `clear_scaffold_only_folder`).
        if server_config.git_remote_url.is_some() && !server_config.hosted_checkout {
            match crate::jobs::clear_scaffold_only_folder(&server_config.workspace_root) {
                Ok(true) => info!(
                    folder = %server_config.workspace_root.display(),
                    "cleared the bundled Instafy files this space's folder held from before it had a git remote, so the space can be checked out there"
                ),
                Ok(false) => {}
                Err(error) => warn!(
                    %error,
                    "could not check whether this space's folder holds only the bundled Instafy files"
                ),
            }
        }

        let register_token_source = server_config.controller_token_source.clone();
        let mut server = OriginHttpServer::new(server_config)?;
        // The process's lazy browser host, which outlives this origin across
        // registration renewals.
        if let Some(handle) = crate::browser_host::origin_handle() {
            server.set_browser_host(handle);
        }
        // The boot-time browser's Chromium, which this process starts again
        // when it exits: the browser transports say while it restarts.
        if let Some(handle) = crate::boot_browser::origin_handle() {
            server.set_boot_browser(handle);
        }
        // Send page to Octo reads a page with the same redaction the agent's
        // Shared Browser snapshots use.
        server.set_browser_page_capture_script(
            crate::shared_browser::sent_page_capture_script().into(),
        );
        // A person's Undo puts files back here (`/git/revert`): the open
        // views of their sites are sent the sites' reload, and their previews
        // are pictured again, as after a turn that changed them.
        if let Some(hook) = crate::jobs::preview_pictures::files_reverted_hook() {
            server.set_files_reverted_hook(hook);
        }
        // The origin is registered below, after the server is up. A beat that
        // reached the controller first was refused with 401 and had this agent
        // renew its registration, which restarted the origin and its tunnel on
        // every launch, so presence starts once the registration is in.
        server.defer_presence_until_registered();
        let presence_metadata = compose_presence_metadata(&settings);
        server.set_presence_metadata(presence_metadata).await;
        let presence_handle = server.presence_metadata_handle();
        let start = server
            .start()
            .await
            .context("failed to start origin HTTP server")?;

        info!(
            address = %start.address,
            origin_id = %settings.origin_id,
            "origin HTTP server listening"
        );
        let read_only_refresh = server.checkout_refresher().map(|refresher| {
            ReadOnlyRefresh::new(move || {
                let refresher = refresher.clone();
                async move {
                    let report = refresher
                        .refresh_read_only()
                        .await
                        .map_err(|error| anyhow!("read-only refresh failed: {error}"))?;
                    serde_json::to_value(report).context("failed to encode the refresh report")
                }
            })
        });

        let working_state = server.working_state_reader().map(|reader| {
            let history = reader.clone();
            WorkingStateProbe::new(move || {
                let reader = reader.clone();
                async move {
                    reader
                        .state()
                        .await
                        .map_err(|error| anyhow!("working state failed: {error}"))
                }
            })
            .with_save_history(move || history.has_saved_fingerprint())
        });

        let unsaved_put_back = server.unsaved_put_back().map(|origin| {
            UnsavedPutBack::new(move |expected| {
                let origin = origin.clone();
                async move {
                    let summary = origin
                        .put_back(expected)
                        .await
                        .map_err(|error| anyhow!("the change was not put back: {error}"))?;
                    Ok(summary
                        .reverted
                        .into_iter()
                        .chain(summary.removed)
                        .collect())
                }
            })
        });

        let turn_folders = server.turn_folders();

        let endpoint = settings
            .tunnel_url
            .clone()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| settings.endpoint.clone())
            .unwrap_or_else(|| Self::derive_endpoint(start.address));

        let mut protocols = settings
            .protocols
            .iter()
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
            .collect::<Vec<String>>();
        if protocols.is_empty() {
            protocols.push("http".to_string());
        }
        protocols.sort();
        protocols.dedup();

        let mode = match settings.mode.as_str() {
            "desktop" | "efs" | "hosted" => settings.mode.clone(),
            other => {
                warn!(
                    mode = %other,
                    "unsupported origin mode; defaulting to desktop"
                );
                "desktop".to_string()
            }
        };

        let enriched_metadata = compose_origin_metadata(&settings, crate::jobs::git_sync_enabled());

        // Resolved here rather than reusing the value captured above: a
        // registration renewal may have landed while the server was starting,
        // and origin register must not present a credential the presence loop
        // has already moved past (#144).
        let register_token = register_token_source
            .as_ref()
            .and_then(|source| source.current())
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty())
            .unwrap_or_else(|| controller_token.clone());

        if let Err(error) = Self::register_with_controller(
            registration_http,
            &config.controller_base_url,
            &register_token,
            RegisterOriginPayload {
                project_id: config.project_id,
                origin_id: settings.origin_id,
                mode: mode.clone(),
                endpoint: endpoint.clone(),
                protocols: protocols.clone(),
                region: settings.region.clone(),
                device_id: settings.device_id.clone(),
                metadata: enriched_metadata,
            },
        )
        .await
        {
            warn!(?error, "origin registration failed; stopping origin server");
            if let Err(stop_error) = server.stop().await {
                warn!(
                    ?stop_error,
                    "failed to stop origin server after registration failure"
                );
            }
            return Err(error.context("failed to register origin with controller"));
        }
        server
            .start_presence()
            .await
            .context("failed to start origin presence")?;

        Ok(Some(Self {
            server: Some(server),
            presence_metadata: Some(presence_handle),
            local_sync: Some(LocalOriginSync {
                origin_id: settings.origin_id,
                endpoint: Self::derive_endpoint(start.address),
                read_only_refresh,
                working_state,
            }),
            unsaved_put_back,
            turn_folders,
        }))
    }

    /// The locally hosted origin's [`origin_http_server::server::TurnFolders`], or None once the
    /// server has been shut down.
    pub fn turn_folders(&self) -> Option<origin_http_server::server::TurnFolders> {
        self.turn_folders.clone()
    }

    /// The locally hosted origin's put-back of a stopped turn's unsaved
    /// change, or None once the server has been shut down.
    pub fn unsaved_put_back(&self) -> Option<UnsavedPutBack> {
        self.unsaved_put_back.clone()
    }

    /// The locally listening origin's identity and loopback endpoint, or None
    /// once the server has been shut down.
    pub fn local_sync(&self) -> Option<LocalOriginSync> {
        self.local_sync.clone()
    }

    pub async fn shutdown(&mut self) {
        self.shutdown_after_turn(false).await;
    }

    /// Stop the origin, keeping the workspace's work on local recovery refs
    /// first. `turn_interrupted`: a turn is still running or lost its lease
    /// within the last minute (`AgentExecutor::turn_interrupted`), so its
    /// local commits are set aside too instead of being left for the next
    /// publish.
    pub async fn shutdown_after_turn(&mut self, turn_interrupted: bool) {
        if let Some(server) = self.server.as_mut() {
            // Graceful machine shutdown: keep uncommitted workspace changes on
            // local recovery refs before the container dies. The
            // registration-failure cleanup above deliberately uses the
            // non-flushing stop() — the controller is unreachable there and
            // no user work is at stake.
            if let Err(error) = server
                .stop_flushing_workspace_during_turn(turn_interrupted)
                .await
            {
                warn!(?error, "failed to stop origin HTTP server");
            } else {
                info!("origin HTTP server stopped");
            }
        }
        self.server = None;
        self.presence_metadata = None;
        self.local_sync = None;
        self.unsaved_put_back = None;
        self.turn_folders = None;
    }

    pub fn presence_metadata_handle(&self) -> Option<Arc<RwLock<Value>>> {
        self.presence_metadata.clone()
    }

    fn resolve_workspace_root(config: &Config) -> Result<PathBuf> {
        let folder = config.project_workspace_dir(&config.project_id);
        std::fs::create_dir_all(&folder).with_context(|| {
            format!("failed to ensure project workspace exists at {:?}", folder)
        })?;
        Ok(folder)
    }

    /// The loopback URL for a listener bound to `address`.
    ///
    /// A wildcard bind (`0.0.0.0` / `::`) is rewritten to the matching
    /// loopback address, since the wildcard is not a routable destination.
    /// The URL authority is rendered through `SocketAddr`'s own `Display`,
    /// which brackets IPv6 hosts (`[::1]:54332`); formatting the bare IP would
    /// emit `http://::1:54332`, which is not a parseable URL.
    fn derive_endpoint(address: SocketAddr) -> String {
        let host = match address.ip() {
            IpAddr::V4(ipv4) if ipv4.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(ipv6) if ipv6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            ip => ip,
        };
        format!("http://{}", SocketAddr::new(host, address.port()))
    }

    async fn register_with_controller(
        registration_http: Option<&reqwest::Client>,
        base_url: &Url,
        internal_token: &str,
        payload: RegisterOriginPayload,
    ) -> Result<()> {
        let client = match registration_http {
            Some(client) => client.clone(),
            None => reqwest::Client::builder()
                .build()
                .context("failed to build origin register client")?,
        };
        let mut url = base_url.clone();
        url.path_segments_mut()
            .map_err(|_| anyhow!("controller base URL is not valid for registration"))?
            .extend(["origin", "register"]);

        let response = client
            .post(url)
            .timeout(StdDuration::from_secs(60))
            .bearer_auth(internal_token)
            .json(&payload)
            .send()
            .await
            .context("origin register request failed")?;

        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            bail!("origin register failed: status={} body={}", status, body);
        }

        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterOriginPayload {
    project_id: Uuid,
    origin_id: Uuid,
    mode: String,
    endpoint: String,
    protocols: Vec<String>,
    region: Option<String>,
    device_id: Option<String>,
    metadata: Value,
}

fn compose_origin_metadata(settings: &OriginSettings, saves_turns: bool) -> Value {
    let mut root_map = match settings.metadata.clone() {
        Some(Value::Object(map)) => map,
        Some(other) => {
            let mut map = JsonMap::new();
            map.insert("legacyMetadata".to_string(), other);
            map
        }
        None => JsonMap::new(),
    };

    let mut tunnel = JsonMap::new();
    if let Some(provider) = settings.tunnel_provider.as_ref() {
        tunnel.insert("provider".to_string(), Value::String(provider.clone()));
    }
    if let Some(hostname) = settings.tunnel_hostname.as_ref() {
        tunnel.insert("hostname".to_string(), Value::String(hostname.clone()));
    }
    if let Some(url) = settings.tunnel_url.as_ref() {
        tunnel.insert("url".to_string(), Value::String(url.clone()));
    }
    if let Some(id) = settings.tunnel_id.as_ref() {
        tunnel.insert("id".to_string(), Value::String(id.clone()));
    }
    if let Some(status) = settings.tunnel_status.as_ref() {
        tunnel.insert("status".to_string(), Value::String(status.clone()));
    }
    if let Some(expires_at) = settings.tunnel_expires_at.as_ref() {
        tunnel.insert(
            "expiresAt".to_string(),
            Value::String(expires_at.to_rfc3339()),
        );
    }
    if let Some(last_rotation) = settings.tunnel_last_rotation_at.as_ref() {
        tunnel.insert(
            "lastRotationAt".to_string(),
            Value::String(last_rotation.to_rfc3339()),
        );
    }
    if !tunnel.is_empty() {
        root_map.insert("tunnel".to_string(), Value::Object(tunnel));
    }

    // For a machine that saves to the space's git, the controller may name the
    // hosted gateway instead, which serves what was saved there. Sent either
    // way, so each registration replaces an older answer.
    root_map.insert(
        "savesToSpaceGit".to_string(),
        Value::Bool(saves_turns && settings.git_remote_url.is_some()),
    );

    Value::Object(root_map)
}

fn compose_presence_metadata(settings: &OriginSettings) -> Value {
    let mut root_map = JsonMap::new();
    root_map.insert(
        "source".to_string(),
        Value::String("origin-http-server".to_string()),
    );
    root_map.insert("mode".to_string(), Value::String(settings.mode.clone()));
    if let Some(region) = settings.region.as_ref() {
        root_map.insert("region".to_string(), Value::String(region.clone()));
    }
    if let Some(device_id) = settings.device_id.as_ref() {
        root_map.insert("deviceId".to_string(), Value::String(device_id.clone()));
    }

    let mut tunnel = JsonMap::new();
    if let Some(provider) = settings.tunnel_provider.as_ref() {
        tunnel.insert("provider".to_string(), Value::String(provider.clone()));
    }
    if let Some(hostname) = settings.tunnel_hostname.as_ref() {
        tunnel.insert("hostname".to_string(), Value::String(hostname.clone()));
    }
    if let Some(url) = settings.tunnel_url.as_ref() {
        tunnel.insert("url".to_string(), Value::String(url.clone()));
    }
    if let Some(id) = settings.tunnel_id.as_ref() {
        tunnel.insert("id".to_string(), Value::String(id.clone()));
    }
    if let Some(status) = settings.tunnel_status.as_ref() {
        tunnel.insert("status".to_string(), Value::String(status.clone()));
    }
    if let Some(expires_at) = settings.tunnel_expires_at.as_ref() {
        tunnel.insert(
            "expiresAt".to_string(),
            Value::String(expires_at.to_rfc3339()),
        );
    }
    if let Some(last_rotation) = settings.tunnel_last_rotation_at.as_ref() {
        tunnel.insert(
            "lastRotationAt".to_string(),
            Value::String(last_rotation.to_rfc3339()),
        );
    }
    if !tunnel.is_empty() {
        root_map.insert("tunnel".to_string(), Value::Object(tunnel));
    }

    Value::Object(root_map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::tests::test_origin_settings;
    use serde_json::json;

    #[test]
    fn registration_says_whether_the_machine_saves_to_the_spaces_git() {
        for (git_remote_url, saves_turns, saves) in [
            (Some("https://git.example"), true, true),
            // RUNTIME_GIT_SYNC_AFTER_APPLY=0 keeps every turn in the folder.
            (Some("https://git.example"), false, false),
            (None, true, false),
        ] {
            let mut settings = test_origin_settings(git_remote_url);
            // ORIGIN_METADATA does not answer for the machine.
            for metadata in [None, Some(json!({ "savesToSpaceGit": !saves }))] {
                settings.metadata = metadata;
                assert_eq!(
                    compose_origin_metadata(&settings, saves_turns),
                    json!({ "savesToSpaceGit": saves })
                );
            }
        }
    }

    #[test]
    fn derive_endpoint_maps_the_ipv4_wildcard_to_loopback() {
        let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 54332);
        assert_eq!(
            OriginService::derive_endpoint(address),
            "http://127.0.0.1:54332"
        );
    }

    #[test]
    fn derive_endpoint_keeps_an_explicit_ipv4_host() {
        let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)), 61232);
        assert_eq!(
            OriginService::derive_endpoint(address),
            "http://10.0.0.5:61232"
        );
    }

    /// `ORIGIN_BIND_HOST=::` must not yield the unparseable
    /// `http://::1:54332`: an IPv6 authority has to be bracketed.
    #[test]
    fn derive_endpoint_brackets_ipv6_hosts() {
        let wildcard = SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 54332);
        assert_eq!(
            OriginService::derive_endpoint(wildcard),
            "http://[::1]:54332"
        );

        let explicit =
            SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0xfd00, 0, 0, 0, 0, 0, 0, 7)), 8080);
        assert_eq!(
            OriginService::derive_endpoint(explicit),
            "http://[fd00::7]:8080"
        );
    }

    #[test]
    fn derived_ipv6_endpoints_parse_as_urls() {
        let address = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 54332);
        let endpoint = OriginService::derive_endpoint(address);
        let url = Url::parse(&endpoint).expect("derived endpoint must be a parseable URL");
        assert_eq!(url.port(), Some(54332));
        assert_eq!(
            url.join("/apply").unwrap().as_str(),
            "http://[::1]:54332/apply"
        );
    }
}
