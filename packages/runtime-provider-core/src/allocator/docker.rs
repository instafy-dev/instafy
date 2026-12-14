use std::collections::HashMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::Url;
use serde_json::Value as JsonValue;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use tokio::task;
use tracing::{info, warn};
use uuid::Uuid;

use super::address_pools::{
    is_address_pool_exhaustion, reclaim_runtime_address_space, ControllerSpaceDirectory, DockerCli,
    NoSpaceDirectory, ReclaimedAddressSpace, SpaceDirectory, SystemDocker,
};
use super::census::{group_containers, ContainerFacts, RuntimeCensus, MAX_CENSUS_CONTAINERS};
use super::checkout_eviction::{
    sweep_checkouts, touch_checkout, CheckoutEvictionPolicy, CheckoutHost, CheckoutSweepReport,
};
use super::{
    canonical_managed_runtime_env_value, is_allowed_managed_runtime_env_key,
    is_exact_managed_provider, managed_webdev_generation_matches, runtime_metadata_for_process,
    EnsureRuntimeOutcome, EnsureRuntimeRequest, RuntimeAllocator, MANAGED_RUNTIME_FLAVOR_KEY,
    MANAGED_RUNTIME_LAUNCH_ATTESTATION, MANAGED_RUNTIME_WEBDEV_FLAVOR,
};
use crate::config::ProviderConfig;

const DOCKER_COMMAND_OUTPUT_LIMIT: usize = 8_000;

/// The port a runtime's origin listens on inside its container; the compose
/// file publishes it on the node at the runtime's own host port.
const ORIGIN_CONTAINER_PORT: u16 = 54332;

/// How the node reaches a runtime origin published at `host_port`: through
/// its host gateway, which every process on the node can reach, in a
/// container or not.
fn node_local_origin_endpoint(host_port: u16) -> String {
    format!("http://host.docker.internal:{host_port}")
}

/// Whether the controller this node's runtimes call (`CONTROLLER_BASE_URL`,
/// or `PROXY_CONTROLLER_BASE_URL` when that is unset) runs on this node:
/// unset (the compose file's host-gateway default), or
/// naming the host gateway, `localhost` or a loopback address. An address
/// from [`node_local_origin_endpoint`] means this node, so only a controller
/// here may be told one: any other controller would read it as its own
/// host and send a stop's save credential to the wrong machine.
fn controller_on_this_node(controller_base_url: Option<&str>) -> bool {
    let Some(base) = controller_base_url else {
        return true;
    };
    let Some(host) = Url::parse(base.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    host == "host.docker.internal"
        || host == "localhost"
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The host port in `docker port <container> <port>/tcp` output, as
/// `0.0.0.0:49153` or `[::]:49153`, one binding per line.
fn published_host_port(output: &str) -> Option<u16> {
    output
        .lines()
        .filter_map(|line| line.trim().rsplit_once(':'))
        .find_map(|(_, port)| port.parse::<u16>().ok().filter(|port| *port != 0))
}

pub struct DockerRuntimeAllocator {
    compose_file: PathBuf,
    compose_dir: PathBuf,
    service_name: String,
    project_prefix: String,
    controller_base_url: Option<String>,
    repo_base: Option<PathBuf>,
    codex_base: PathBuf,
    runtime_agent_image: Option<String>,
    runtime_agent_webdev_image: Option<String>,
    compose_semaphore: Arc<Semaphore>,
    assigned_ports: Mutex<HashMap<Uuid, u16>>,
    runtime_operation_locks: Mutex<HashMap<Uuid, Arc<Mutex<()>>>>,
    checkout_eviction: CheckoutEvictionPolicy,
    /// Held by a start for its project's checkout, and by the eviction sweep
    /// while it decides about and removes a checkout.
    checkout_locks: CheckoutLocks,
    /// Which spaces are gone, for a start that ran out of address pools
    /// (see [`super::address_pools`]).
    space_directory: Arc<dyn SpaceDirectory>,
}

type CheckoutLocks = Arc<std::sync::Mutex<HashMap<Uuid, Arc<Mutex<()>>>>>;

fn checkout_lock(locks: &CheckoutLocks, project_id: Uuid) -> Arc<Mutex<()>> {
    locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(project_id)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// The node as the checkout eviction sweep sees it: per-project start locks
/// and the Docker containers of each project.
struct DockerCheckoutHost {
    project_prefix: String,
    locks: CheckoutLocks,
}

impl CheckoutHost for DockerCheckoutHost {
    type Claim = tokio::sync::OwnedMutexGuard<()>;

    fn claim(&self, project_id: Uuid) -> Option<Self::Claim> {
        checkout_lock(&self.locks, project_id).try_lock_owned().ok()
    }

    fn runtime_present(&self, project_id: Uuid) -> anyhow::Result<bool> {
        // Compose project names are `<prefix><project id, simple>-<runtime>`,
        // and their containers are named after the project.
        let prefix = format!("{}{}-", self.project_prefix, project_id.simple());
        let output = Command::new("docker")
            .arg("ps")
            .arg("-a")
            .arg("--filter")
            .arg(format!("name={prefix}"))
            .arg("--format")
            .arg("{{.Names}}")
            .output()?;
        anyhow::ensure!(
            output.status.success(),
            "docker ps failed: {}",
            summarize_command_output(&output)
        );
        Ok(String::from_utf8_lossy(&output.stdout)
            .lines()
            .any(|name| name.trim().trim_start_matches('/').starts_with(&prefix)))
    }
}

impl DockerRuntimeAllocator {
    pub(crate) fn new(config: &ProviderConfig) -> anyhow::Result<Self> {
        let compose_file = config
            .runtime_docker_compose_file
            .clone()
            .unwrap_or_else(super::default_compose_file);
        let compose_file = resolve_path_search(&compose_file, true)?;
        let compose_dir = compose_file
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| anyhow::anyhow!("compose file has no parent directory"))?;

        let repo_base = config
            .runtime_docker_repo_host
            .clone()
            .map(|path| resolve_path_search(&path, false))
            .transpose()?;

        let codex_base = match config.runtime_docker_codex_root.clone() {
            Some(path) => resolve_path_search(&path, false)?,
            None => std::env::temp_dir().join("instafy-runtime-codex"),
        };
        std::fs::create_dir_all(&codex_base).ok();

        let max_ops = config.runtime_docker_max_concurrent_ops.max(1);
        let controller_base_url = std::env::var("CONTROLLER_BASE_URL")
            .ok()
            .or_else(|| std::env::var("PROXY_CONTROLLER_BASE_URL").ok())
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());
        Ok(Self {
            compose_file,
            compose_dir,
            service_name: config.runtime_docker_service.clone(),
            project_prefix: config.runtime_docker_project_prefix.clone(),
            controller_base_url,
            repo_base,
            codex_base,
            runtime_agent_image: config
                .runtime_agent_image
                .as_deref()
                .and_then(normalize_runtime_agent_image),
            runtime_agent_webdev_image: config
                .runtime_agent_webdev_image
                .as_deref()
                .and_then(normalize_runtime_agent_image),
            compose_semaphore: Arc::new(Semaphore::new(max_ops)),
            assigned_ports: Mutex::new(HashMap::new()),
            runtime_operation_locks: Mutex::new(HashMap::new()),
            checkout_eviction: config.runtime_checkout_eviction.clone(),
            checkout_locks: Arc::new(std::sync::Mutex::new(HashMap::new())),
            space_directory: match ControllerSpaceDirectory::from_env() {
                Some(directory) => Arc::new(directory),
                None => Arc::new(NoSpaceDirectory),
            },
        })
    }

    async fn acquire_compose_permit(&self) -> anyhow::Result<OwnedSemaphorePermit> {
        self.compose_semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| anyhow::anyhow!("failed to acquire docker compose semaphore: {error}"))
    }

    fn sanitize_project_name(&self, project_id: Uuid, runtime_id: Uuid) -> String {
        // Include the runtime id to allow multiple runtime containers per project.
        let short_suffix = runtime_id.to_string().chars().take(8).collect::<String>();
        format!(
            "{}{}-{}",
            self.project_prefix,
            project_id.simple(),
            short_suffix
        )
    }

    async fn get_or_allocate_port(&self, runtime_id: Uuid) -> anyhow::Result<u16> {
        let mut guard = self.assigned_ports.lock().await;
        if let Some(port) = guard.get(&runtime_id) {
            return Ok(*port);
        }
        for _ in 0..32 {
            // Bind to all interfaces since Docker publishes runtime ports on 0.0.0.0.
            // This still has a TOCTOU window between allocating the port and Docker binding it,
            // so callers should handle collisions by retrying with a fresh port.
            let listener = TcpListener::bind(("0.0.0.0", 0))?;
            let port = listener.local_addr()?.port();
            drop(listener);
            if !guard.values().any(|existing| *existing == port) {
                guard.insert(runtime_id, port);
                return Ok(port);
            }
        }
        Err(anyhow::anyhow!("unable to allocate free host port"))
    }

    async fn runtime_operation_lock(&self, runtime_id: Uuid) -> Arc<Mutex<()>> {
        let mut guard = self.runtime_operation_locks.lock().await;
        guard
            .entry(runtime_id)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    async fn finalize_runtime_stop(
        &self,
        runtime_id: Uuid,
        compose_down_result: anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        // Always forget the local port assignment. A failed compose down must
        // still be returned to the provider service/controller so strict
        // callers can retry the idempotent release instead of receiving a
        // false acknowledgement while containers remain alive.
        let mut guard = self.assigned_ports.lock().await;
        guard.remove(&runtime_id);
        compose_down_result
    }

    async fn stop_runtime_generation(
        &self,
        project_id: Uuid,
        runtime_id: Uuid,
        expected_lease_id: Option<Uuid>,
    ) -> anyhow::Result<()> {
        let runtime_lock = self.runtime_operation_lock(runtime_id).await;
        let _operation_guard = runtime_lock.lock().await;
        let project_name = self.sanitize_project_name(project_id, runtime_id);

        if let Some(expected_lease_id) = expected_lease_id {
            let container_ids = self.service_container_ids(&project_name).await?;
            for container_id in &container_ids {
                let observed_lease_id = self.container_lease_id(container_id).await?;
                match observed_lease_id {
                    Some(observed_lease_id) if observed_lease_id == expected_lease_id => {}
                    Some(observed_lease_id) => {
                        anyhow::bail!(
                            "runtime lease generation mismatch for container {container_id}: expected {expected_lease_id}, observed {observed_lease_id}"
                        );
                    }
                    None => {
                        anyhow::bail!(
                            "cannot prove runtime lease generation for container {container_id}"
                        );
                    }
                }
            }
        }

        // A stop never evicts the checkout; it only starts its idle clock.
        // It holds the checkout's lock like a start, so an eviction sweep
        // that read the old clock cannot remove it as the stop finishes.
        let checkout_guard = checkout_lock(&self.checkout_locks, project_id)
            .lock_owned()
            .await;
        let compose_down_result = self.run_compose_down(&project_name).await;
        if let Some(repo_base) = &self.repo_base {
            touch_checkout(repo_base, project_id);
        }
        drop(checkout_guard);
        if let Err(error) = &compose_down_result {
            warn!(
                %project_id,
                %runtime_id,
                %project_name,
                %error,
                "docker runtime allocator failed to compose down"
            );
        }
        self.finalize_runtime_stop(runtime_id, compose_down_result)
            .await
    }

    async fn compose_service_ps(
        &self,
        project_name: &str,
        flags: &'static [&'static str],
    ) -> anyhow::Result<Output> {
        let compose_file = self.compose_file.clone();
        let compose_dir = self.compose_dir.clone();
        let service = self.service_name.clone();
        let project_name = project_name.to_string();
        let permit = self.acquire_compose_permit().await?;
        let output = task::spawn_blocking(move || {
            let _permit = permit;
            Command::new("docker")
                .current_dir(compose_dir)
                .env("COMPOSE_PROJECT_NAME", &project_name)
                .arg("compose")
                .arg("-p")
                .arg(&project_name)
                .arg("-f")
                .arg(&compose_file)
                .arg("ps")
                .args(flags)
                .arg(&service)
                .output()
        })
        .await??;
        Ok(output)
    }

    async fn service_container_ids(&self, project_name: &str) -> anyhow::Result<Vec<String>> {
        compose_ids(self.compose_service_ps(project_name, &["-a", "-q"]).await?)
    }

    async fn container_lease_id(&self, container_id: &str) -> anyhow::Result<Option<Uuid>> {
        async fn read_env(container_id: &str, key: &str) -> anyhow::Result<Option<String>> {
            let container_id = container_id.to_string();
            let prefix = format!("{key}=");
            let output = task::spawn_blocking(move || {
                Command::new("docker")
                    .arg("inspect")
                    .arg("--format")
                    .arg("{{range .Config.Env}}{{println .}}{{end}}")
                    .arg(&container_id)
                    .output()
            })
            .await??;

            if !output.status.success() {
                anyhow::bail!(
                    "docker inspect failed while resolving runtime lease: {}",
                    summarize_command_output(&output)
                );
            }

            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                let trimmed = line.trim();
                if let Some(value) = trimmed.strip_prefix(&prefix) {
                    let value = value.trim();
                    if value.is_empty() {
                        return Ok(None);
                    }
                    return Ok(Some(value.to_string()));
                }
            }

            Ok(None)
        }

        for key in ["RUNTIME_LEASE_ID", "ORIGIN_LEASE_ID"] {
            if let Some(value) = read_env(container_id, key).await? {
                if let Ok(id) = Uuid::parse_str(value.trim()) {
                    return Ok(Some(id));
                }
            }
        }
        Ok(None)
    }

    async fn run_compose_up_with_flags(
        &self,
        project_name: &str,
        envs: &[(String, String)],
        force_recreate: bool,
    ) -> anyhow::Result<()> {
        let compose_file = self.compose_file.clone();
        let compose_dir = self.compose_dir.clone();
        let service = self.service_name.clone();
        let project_prefix = self.project_prefix.clone();
        let project_name = project_name.to_string();
        let envs = envs.to_vec();
        let force_recreate_flag = force_recreate;
        let runtime_image_name = envs
            .iter()
            .find(|(key, _)| key == "RUNTIME_AGENT_IMAGE")
            .map(|(_, value)| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "runtime-agent:local".to_string());
        // A request may select its own image. Only the operator's two pins
        // can use the local cache without a fresh registry pull.
        let configured_image = self.runtime_agent_image.as_deref() == Some(&runtime_image_name)
            || self.runtime_agent_webdev_image.as_deref() == Some(&runtime_image_name);
        let space_directory = self.space_directory.clone();
        let permit = self.acquire_compose_permit().await?;
        task::spawn_blocking(move || -> anyhow::Result<()> {
            let _permit = permit;
            let cleanup_project_artifacts = |project_name: &str, service: &str| {
                let _ = Command::new("docker")
                    .current_dir(&compose_dir)
                    .env("COMPOSE_PROJECT_NAME", project_name)
                    .arg("compose")
                    .arg("-p")
                    .arg(project_name)
                    .arg("-f")
                    .arg(&compose_file)
                    .arg("down")
                    .arg("--remove-orphans")
                    .stdout(Stdio::inherit())
                    .stderr(Stdio::inherit())
                    .status();

                let proxy_container = format!("{project_name}-proxy-1");
                let runtime_container = format!("{project_name}-{service}-1");
                let _ = Command::new("docker")
                    .arg("rm")
                    .arg("-f")
                    .arg(&proxy_container)
                    .arg(&runtime_container)
                    .stdout(Stdio::inherit())
                    .stderr(Stdio::inherit())
                    .status();

                let _ = Command::new("docker")
                    .arg("network")
                    .arg("rm")
                    .arg(format!("{project_name}_default"))
                    .stdout(Stdio::inherit())
                    .stderr(Stdio::inherit())
                    .status();
            };

            let cleanup_global_runtime_artifacts =
                |project_prefix: &str| -> anyhow::Result<(usize, usize)> {
                    let container_output = Command::new("docker")
                        .arg("ps")
                        .arg("-a")
                        .arg("--format")
                        .arg("{{.ID}}\t{{.Names}}\t{{.Status}}")
                        .arg("--filter")
                        .arg(format!("name={project_prefix}"))
                        .output()?;
                    let stale_container_ids = if container_output.status.success() {
                        parse_stale_runtime_container_ids(
                            &String::from_utf8_lossy(&container_output.stdout),
                            project_prefix,
                        )
                    } else {
                        Vec::new()
                    };
                    let stale_container_count = stale_container_ids.len();
                    if !stale_container_ids.is_empty() {
                        let _ = Command::new("docker")
                            .arg("rm")
                            .arg("-f")
                            .args(&stale_container_ids)
                            .stdout(Stdio::inherit())
                            .stderr(Stdio::inherit())
                            .status();
                    }

                    let network_output = Command::new("docker")
                        .arg("network")
                        .arg("ls")
                        .arg("--format")
                        .arg("{{.ID}}\t{{.Name}}")
                        .arg("--filter")
                        .arg(format!("name={project_prefix}"))
                        .output()?;
                    let stale_network_ids = if network_output.status.success() {
                        parse_prefixed_resource_ids(
                            &String::from_utf8_lossy(&network_output.stdout),
                            project_prefix,
                        )
                    } else {
                        Vec::new()
                    };
                    let stale_network_count = stale_network_ids.len();
                    if !stale_network_ids.is_empty() {
                        let _ = Command::new("docker")
                            .arg("network")
                            .arg("rm")
                            .args(&stale_network_ids)
                            .stdout(Stdio::inherit())
                            .stderr(Stdio::inherit())
                            .status();
                    }

                    Ok((stale_container_count, stale_network_count))
                };

            // The allocator never builds the runtime image: the one it starts must already be on
            // this node, or be pulled here, and every `up` runs with --no-build.
            prepare_runtime_image(
                &SystemDocker,
                &runtime_image_name,
                configured_image && std::env::var_os("DOCKER_DEFAULT_PLATFORM").is_none(),
            )?;

            let mut up = Command::new("docker");
            up.current_dir(&compose_dir)
                .env("COMPOSE_PROJECT_NAME", &project_name)
                .arg("compose")
                .arg("-p")
                .arg(&project_name)
                .arg("-f")
                .arg(&compose_file)
                .arg("up")
                .arg("--no-build")
                .args(force_recreate_flag.then_some("--force-recreate"))
                .arg("-d")
                .arg(&service);
            for (key, value) in &envs {
                up.env(key, value);
            }
            let first_output = up.output()?;
            if first_output.status.success() {
                return Ok(());
            }

            warn!(
                project_name = %project_name,
                service = %service,
                output = %summarize_command_output(&first_output),
                "docker compose up failed; attempting cleanup + retry"
            );

            cleanup_project_artifacts(&project_name, &service);

            reclaim_after_failed_start(
                &SystemDocker,
                &project_prefix,
                &project_name,
                space_directory.as_ref(),
                &summarize_command_output(&first_output),
            );

            match cleanup_global_runtime_artifacts(&project_prefix) {
                Ok((stale_container_count, stale_network_count))
                    if stale_container_count > 0 || stale_network_count > 0 =>
                {
                    warn!(
                        project_prefix = %project_prefix,
                        stale_container_count,
                        stale_network_count,
                        "docker runtime allocator cleaned stale runtime artifacts before retry"
                    );
                }
                Ok(_) => {}
                Err(error) => {
                    warn!(
                        project_prefix = %project_prefix,
                        %error,
                        "docker runtime allocator failed to cleanup stale runtime artifacts"
                    );
                }
            }

            let mut retry = Command::new("docker");
            retry
                .current_dir(&compose_dir)
                .env("COMPOSE_PROJECT_NAME", &project_name)
                .arg("compose")
                .arg("-p")
                .arg(&project_name)
                .arg("-f")
                .arg(&compose_file)
                .arg("up")
                .arg("--no-build")
                .args(force_recreate_flag.then_some("--force-recreate"))
                .arg("-d")
                .arg(&service);
            for (key, value) in &envs {
                retry.env(key, value);
            }
            let retry_output = retry.output()?;
            if retry_output.status.success() {
                return Ok(());
            }

            warn!(
                project_name = %project_name,
                service = %service,
                output = %summarize_command_output(&retry_output),
                "docker compose up failed after cleanup retry; attempting final cleanup"
            );

            cleanup_project_artifacts(&project_name, &service);

            Err(anyhow::anyhow!(
                "docker compose up failed after cleanup retry. first_attempt=({}) retry=({})",
                summarize_command_output(&first_output),
                summarize_command_output(&retry_output)
            ))
        })
        .await??;
        Ok(())
    }

    async fn run_compose_down(&self, project_name: &str) -> anyhow::Result<()> {
        let compose_file = self.compose_file.clone();
        let compose_dir = self.compose_dir.clone();
        let project_name = project_name.to_string();
        let permit = self.acquire_compose_permit().await?;
        let status = task::spawn_blocking(move || {
            let _permit = permit;
            Command::new("docker")
                .current_dir(compose_dir)
                .env("COMPOSE_PROJECT_NAME", &project_name)
                .arg("compose")
                .arg("-p")
                .arg(&project_name)
                .arg("-f")
                .arg(&compose_file)
                .arg("down")
                .arg("--remove-orphans")
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .status()
        })
        .await??;
        anyhow::ensure!(status.success(), "docker compose down failed");
        Ok(())
    }

    fn build_env(
        &self,
        request: &EnsureRuntimeRequest,
        host_port: u16,
    ) -> anyhow::Result<Vec<(String, String)>> {
        let mut envs = Vec::new();
        let project_id = request.project_id.to_string();
        envs.push(("SPACE_ID".to_string(), project_id.clone()));
        // The local webdev runtime image may still read PROJECT_ID while SPACE_ID rolls out.
        // Keep them mirrored so hosted runtimes register against the active space reliably.
        envs.push(("PROJECT_ID".to_string(), project_id.clone()));
        envs.push(("RUNTIME_ID".to_string(), request.runtime_id.to_string()));
        envs.push(("RUNTIME_LEASE_ID".to_string(), request.lease_id.to_string()));
        envs.push(("RUNTIME_PROVIDER".to_string(), request.provider.to_string()));
        envs.push(("RUNTIME_TYPE".to_string(), request.provider.to_string()));
        envs.push((
            "RUNTIME_ACCESS_TOKEN".to_string(),
            request.runtime_token.clone(),
        ));
        envs.push(("ORIGIN_HOST_PORT".to_string(), host_port.to_string()));
        envs.push(("ORIGIN_BIND_HOST".to_string(), "0.0.0.0".to_string()));
        envs.push((
            "ORIGIN_BIND_PORT".to_string(),
            ORIGIN_CONTAINER_PORT.to_string(),
        ));
        // The runtime compose stack includes a Codex proxy container. We only need it
        // reachable from within the compose network, so bind it to an ephemeral host
        // port to avoid collisions with the shared proxy service (and other runtimes).
        envs.push(("PROXY_PORT".to_string(), "0".to_string()));
        // Keep the origin token env for bundled origin server compatibility; value matches runtime token.
        envs.push((
            "ORIGIN_INTERNAL_TOKEN".to_string(),
            request.runtime_token.clone(),
        ));
        // Docker-hosted runtimes expose the origin HTTP server via an ephemeral host port already.
        // Disable tunnels to avoid local tunnel-broker flakiness (and reduce moving parts) unless a
        // different allocator explicitly opts in.
        envs.push(("ORIGIN_TUNNEL_ENABLED".to_string(), "0".to_string()));
        if let Some(mode) = request.origin_mode.as_deref() {
            if !mode.is_empty() {
                envs.push(("ORIGIN_MODE".to_string(), mode.to_string()));
            }
        }

        let endpoint = self
            .controller_base_url
            .as_ref()
            .and_then(|base| Url::parse(base).ok())
            .map(|controller_url| {
                let scheme = controller_url.scheme().to_string();
                let host = controller_url
                    .host_str()
                    .map(str::to_string)
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "127.0.0.1".to_string());
                format!("{scheme}://{host}:{host_port}")
            })
            .unwrap_or_else(|| node_local_origin_endpoint(host_port));

        envs.push(("ORIGIN_ENDPOINT".to_string(), endpoint));

        if let Some(url) = &self.controller_base_url {
            envs.push(("CONTROLLER_BASE_URL".to_string(), url.clone()));
        }
        let managed_webdev_image = self.managed_webdev_image(request)?;
        let exact_managed_provider = is_exact_managed_provider(&request.provider);
        let process_metadata =
            runtime_metadata_for_process(&request.provider, request.metadata.as_ref());
        if let Some(meta) = process_metadata.as_ref() {
            envs.push(("RUNTIME_METADATA".to_string(), meta.to_string()));
            if let Some(runtime_image) = managed_webdev_image.clone().or_else(|| {
                (!exact_managed_provider)
                    .then(|| resolve_runtime_agent_image(meta))
                    .flatten()
            }) {
                envs.push(("RUNTIME_AGENT_IMAGE".to_string(), runtime_image));
            }
            if let Some(env_overrides) = meta.get("env").and_then(|value| value.as_object()) {
                // What the provider set above (the runtime's ids, its token, the controller and
                // origin addresses) stays as the provider set it.
                let provider_set: std::collections::HashSet<String> =
                    envs.iter().map(|(key, _)| key.clone()).collect();
                for (key, value) in env_overrides {
                    if provider_set.contains(key) || is_operator_only_env_key(key) {
                        continue;
                    }
                    if !request_may_set_compose_env(exact_managed_provider, key, value) {
                        continue;
                    }
                    let rendered = match value {
                        JsonValue::String(s) => s.clone(),
                        JsonValue::Number(n) => n.to_string(),
                        JsonValue::Bool(b) => {
                            if *b {
                                "1".to_string()
                            } else {
                                "0".to_string()
                            }
                        }
                        JsonValue::Null => continue,
                        other => other.to_string(),
                    };
                    if rendered.is_empty() {
                        continue;
                    }
                    envs.push((key.to_string(), rendered));
                }
            }
        }
        if !envs.iter().any(|(key, _)| key == "RUNTIME_AGENT_IMAGE") {
            if let Some(runtime_image) = self.runtime_agent_image.clone() {
                envs.push(("RUNTIME_AGENT_IMAGE".to_string(), runtime_image));
            }
        }

        // The provider alone picks the host directories it mounts into the runtime: a request
        // cannot set RUNTIME_REPO_HOST or RUNTIME_CACHE_HOST.
        if let Some(repo_base) = &self.repo_base {
            let project_repo = repo_base.join(request.project_id.to_string());
            std::fs::create_dir_all(&project_repo)?;
            touch_checkout(repo_base, request.project_id);
            envs.push((
                "RUNTIME_REPO_HOST".to_string(),
                project_repo.to_string_lossy().to_string(),
            ));
        }

        let codex_dir = self.codex_base.join(request.project_id.to_string());
        std::fs::create_dir_all(&codex_dir)?;
        envs.push((
            "RUNTIME_CODEX_VOLUME".to_string(),
            codex_dir.to_string_lossy().to_string(),
        ));

        // Per-project toolchain/package cache that survives container
        // recreation (idle stop, re-provision). Without it every wake
        // re-downloads cargo registries, npm/pip caches, and any toolchain
        // the agent installed — the container's writable layer is throwaway.
        let cache_dir = self
            .codex_base
            .parent()
            .map(|base| base.join("workspace-caches"))
            .unwrap_or_else(|| self.codex_base.join("workspace-caches"))
            .join(request.project_id.to_string());
        std::fs::create_dir_all(&cache_dir)?;
        // Freshness stamp: a project resumed after a long pause must not
        // race the TTL cleanup sweep, which decides staleness by file
        // mtimes — touching this file makes the cache instantly fresh.
        let _ = std::fs::write(cache_dir.join(".instafy-ensure-stamp"), b"");
        envs.push((
            "RUNTIME_CACHE_HOST".to_string(),
            cache_dir.to_string_lossy().to_string(),
        ));

        let origin_id = request
            .origin_instance_id
            .ok_or_else(|| anyhow::anyhow!("origin instance id missing for docker allocator"))?;
        envs.push(("ORIGIN_ID".to_string(), origin_id.to_string()));
        envs.push(("ORIGIN_LEASE_ID".to_string(), request.lease_id.to_string()));
        if !request.origin_protocols.is_empty() {
            envs.push((
                "ORIGIN_PROTOCOLS".to_string(),
                request.origin_protocols.join(","),
            ));
        }
        if let Some(origin_meta) = request.origin_metadata.as_ref() {
            envs.push(("ORIGIN_METADATA".to_string(), origin_meta.to_string()));
        }

        Ok(envs)
    }

    fn managed_webdev_image(
        &self,
        request: &EnsureRuntimeRequest,
    ) -> anyhow::Result<Option<String>> {
        if !is_exact_managed_provider(&request.provider) {
            return Ok(None);
        }
        let metadata = request.metadata.as_ref();
        let flavor = metadata
            .and_then(JsonValue::as_object)
            .and_then(|root| root.get(MANAGED_RUNTIME_FLAVOR_KEY))
            .and_then(JsonValue::as_str);
        let has_attestation = metadata
            .and_then(JsonValue::as_object)
            .is_some_and(|root| root.contains_key(MANAGED_RUNTIME_LAUNCH_ATTESTATION));

        match flavor {
            None if !has_attestation => Ok(None),
            Some(MANAGED_RUNTIME_WEBDEV_FLAVOR)
                if managed_webdev_generation_matches(metadata, request.lease_id) =>
            {
                self.runtime_agent_webdev_image
                    .clone()
                    .map(Some)
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "managed webdev launch requires provider RUNTIME_AGENT_WEBDEV_IMAGE"
                        )
                    })
            }
            Some(MANAGED_RUNTIME_WEBDEV_FLAVOR) => anyhow::bail!(
                "managed webdev launch attestation does not match runtime lease generation"
            ),
            Some(other) => anyhow::bail!("unsupported managed runtime flavor {other:?}"),
            None => anyhow::bail!("managed runtime launch attestation is missing its flavor"),
        }
    }
}

/// Before a failed start's retry: when Docker ran out of address pools,
/// free what no space needs ([`reclaim_runtime_address_space`]) so the retry
/// can get a subnet. Any other failure reclaims nothing. Never fails the
/// start: what it could not do is logged.
fn reclaim_after_failed_start(
    cli: &dyn DockerCli,
    prefix: &str,
    starting: &str,
    spaces: &dyn SpaceDirectory,
    failure: &str,
) -> Option<ReclaimedAddressSpace> {
    if !is_address_pool_exhaustion(failure) {
        return None;
    }
    match reclaim_runtime_address_space(cli, prefix, starting, spaces) {
        Ok(reclaimed) => {
            warn!(
                project_name = %starting,
                removed_projects = reclaimed.projects.len(),
                removed_networks = reclaimed.networks.len(),
                "docker ran out of address pools; freed runtime networks before retrying"
            );
            Some(reclaimed)
        }
        Err(error) => {
            warn!(
                project_name = %starting,
                %error,
                "docker ran out of address pools and the runtime networks could not be listed"
            );
            None
        }
    }
}

fn image_ref_looks_remote(image_ref: &str) -> bool {
    let Some((registry, _)) = image_ref.split_once('/') else {
        return false;
    };
    registry.contains('.') || registry.contains(':') || registry == "localhost"
}

fn prepare_runtime_image(
    docker: &dyn DockerCli,
    image: &str,
    allow_cached: bool,
) -> anyhow::Result<()> {
    if !image_ref_looks_remote(image) || (allow_cached && cached_native_image(docker, image)) {
        return Ok(());
    }
    let pull = docker.docker(&["pull", image])?;
    anyhow::ensure!(
        pull.status.success(),
        "docker pull failed for runtime image {}: {}",
        image,
        summarize_command_output(&pull)
    );
    Ok(())
}

// Inspect the exact repository and digest, never just a tag or image ID.
// The daemon can be remote and a multi-platform digest can be cached only
// for a different architecture. On any uncertainty keep the original pull.
fn cached_native_image(docker: &dyn DockerCli, image: &str) -> bool {
    let Some((_, digest)) = image.split_once("@sha256:") else {
        return false;
    };
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    let Ok(local) = docker.docker(&[
        "image",
        "inspect",
        "--format",
        "{{.Os}}/{{.Architecture}}",
        image,
    ]) else {
        return false;
    };
    if !local.status.success()
        || !matches!(local.stdout.trim_ascii(), b"linux/amd64" | b"linux/arm64")
    {
        return false;
    }
    docker
        .docker(&["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"])
        .is_ok_and(|daemon| {
            daemon.status.success() && daemon.stdout.trim_ascii() == local.stdout.trim_ascii()
        })
}

fn parse_prefixed_resource_ids(raw: &str, prefix: &str) -> Vec<String> {
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let (id, name) = trimmed.split_once('\t')?;
            let id = id.trim();
            let name = name.trim();
            if id.is_empty() || !name.starts_with(prefix) {
                return None;
            }
            Some(id.to_string())
        })
        .collect()
}

fn parse_stale_runtime_container_ids(raw: &str, prefix: &str) -> Vec<String> {
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let mut parts = trimmed.splitn(3, '\t');
            let id = parts.next()?.trim();
            let name = parts.next()?.trim();
            let status = parts.next()?.trim();
            if id.is_empty()
                || !is_generated_runtime_container_name(name, prefix)
                || !should_cleanup_runtime_container_status(status)
            {
                return None;
            }
            Some(id.to_string())
        })
        .collect()
}

fn is_generated_runtime_container_name(name: &str, prefix: &str) -> bool {
    name.starts_with(prefix) && (name.ends_with("-runtime-1") || name.ends_with("-proxy-1"))
}

fn should_cleanup_runtime_container_status(status: &str) -> bool {
    let normalized = status.trim().to_lowercase();
    if !normalized.starts_with("up ") {
        return true;
    }

    is_old_running_runtime_status(&normalized)
}

fn is_old_running_runtime_status(normalized_status: &str) -> bool {
    if normalized_status.contains("month")
        || normalized_status.contains("week")
        || normalized_status.contains("day")
        || normalized_status.contains("year")
    {
        return true;
    }

    if !normalized_status.contains("hour") {
        return false;
    }

    first_status_quantity(normalized_status)
        .map(|hours| hours >= 24)
        .unwrap_or(false)
}

fn first_status_quantity(status: &str) -> Option<u64> {
    status
        .split(|character: char| !character.is_ascii_digit())
        .find_map(|part| {
            if part.is_empty() {
                None
            } else {
                part.parse::<u64>().ok()
            }
        })
}

/// Environment only the operator who runs the provider may set: where the runtime's model proxy
/// sends its requests, with the credential it carries (`PROXY_UPSTREAM_*`, read by the compose
/// file). A runtime request never sets it.
fn is_operator_only_env_key(key: &str) -> bool {
    key.starts_with("PROXY_UPSTREAM_")
}

/// The variables a launch request may set for a provider other than exact instafy_cloud, besides
/// the managed launch keys. `docker compose` runs with a request's variables in its own
/// environment, where the Docker CLI, Compose, BuildKit and the dynamic loader read their
/// settings, and the runtime compose files put each variable they use outside the runtime's
/// `environment:` into another service, a bind mount, an `env_file` path, an image, a port, a
/// build setting or a resource limit. A request is meant for the runtime container, so these are
/// the variables either runtime compose file passes into the runtime's `environment:` and neither
/// file uses anywhere else. scripts/check-self-host-compose.test.mjs keeps the list in step with
/// both files, and a test here keeps every name to the runtime's own name families or a few
/// names checked one by one, none of them a setting Docker tools or the process read. The
/// provider's own value still wins for the ones it sets itself, such as the runtime's ids, token
/// and addresses.
const RUNTIME_CONTAINER_ENV_KEYS: &[&str] = &[
    "CODEX_API_ENDPOINT",
    "CODEX_API_KEY",
    "CODEX_AUTH_PATH",
    "CODEX_BASE_INSTRUCTIONS",
    "CODEX_CHATGPT_ENDPOINT",
    "CODEX_DISABLED",
    "CODEX_INCLUDE_APPLY_PATCH_TOOL",
    "CODEX_INCLUDE_PLAN_TOOL",
    "CODEX_INCLUDE_VIEW_IMAGE_TOOL",
    "CODEX_MODEL",
    "CODEX_MODEL_PROVIDER",
    "CODEX_PROFILE",
    "CODEX_PROXY_CHATGPT_ENDPOINT",
    "CODEX_SANDBOX_MODE",
    "CODEX_SHOW_RAW_AGENT_REASONING",
    "INSTAFY_BROWSER_CDP_SCREENCAST",
    "INSTAFY_BROWSER_DISPLAY",
    "INSTAFY_BROWSER_EGRESS_ALLOWED_PORTS",
    "INSTAFY_BROWSER_EGRESS_ALLOW_UNSAFE_DEV",
    "INSTAFY_BROWSER_EGRESS_ISOLATION",
    "INSTAFY_BROWSER_EGRESS_MAX_CONNECTIONS",
    "INSTAFY_BROWSER_EGRESS_PROXY_BIND",
    "INSTAFY_BROWSER_MAX_FRAMEBUFFER_PIXELS",
    "INSTAFY_BROWSER_PREFERRED_VIEWER",
    "INSTAFY_BROWSER_PROFILE_PERSIST",
    "INSTAFY_BROWSER_PROFILE_SNAPSHOT_SECS",
    "INSTAFY_BROWSER_RENDER_SCALE",
    "INSTAFY_BROWSER_VIEWPORT_ONLY",
    "INSTAFY_BROWSER_WEBRTC_BITRATE_KBPS",
    "INSTAFY_BROWSER_WEBRTC_ENABLED",
    "INSTAFY_BROWSER_WEBRTC_FPS",
    "INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON",
    "INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN",
    "INSTAFY_ENABLE_BROWSER_SESSION",
    "INSTAFY_HOLD_PAGES",
    "INSTAFY_PLAYWRIGHT_MCP_ALLOW_ISOLATED",
    "INSTAFY_PLAYWRIGHT_MCP_MODE",
    "INSTAFY_PLAYWRIGHT_MCP_PORT",
    "INSTAFY_PLAYWRIGHT_MCP_PROFILE_DIR",
    "INSTAFY_RESEARCH_PAGES_SEARCH_FIRST",
    "INSTAFY_VNC_DEPTH",
    "INSTAFY_VNC_GEOMETRY",
    "INSTAFY_VNC_HOST",
    "INSTAFY_VNC_PORT",
    "OPENAI_BASE_URL",
    "ORIGIN_BIND_HOST",
    "ORIGIN_BIND_PORT",
    "ORIGIN_DEVICE_ID",
    "ORIGIN_ENABLE_PRESENCE_HEARTBEAT",
    "ORIGIN_ENDPOINT",
    "ORIGIN_GIT_REMOTE_URL",
    "ORIGIN_ID",
    "ORIGIN_LEASE_ID",
    "ORIGIN_METADATA",
    "ORIGIN_MODE",
    "ORIGIN_PROTOCOLS",
    "ORIGIN_SKIP_AUTH",
    "ORIGIN_TUNNEL_ENABLED",
    "PROXY_BASE_URL",
    "PROXY_TOKEN_TTL_SECONDS",
    "RUNTIME_ACCESS_TOKEN",
    "RUNTIME_CAPABILITIES",
    "RUNTIME_DEV_ISOLATION",
    "RUNTIME_HEARTBEAT_SECONDS",
    "RUNTIME_ID",
    "RUNTIME_LEASE_ID",
    "RUNTIME_LEASE_SECONDS",
    "RUNTIME_METADATA",
    "RUNTIME_STRICT_MODE",
    "RUNTIME_TYPE",
    "RUNTIME_VERSION",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "USE_PROXY_FOR_LLM",
];

/// Whether a request's `metadata.env` entry joins the environment `docker compose` runs with.
/// Exact instafy_cloud takes only the managed launch keys, with scalar values; any other provider
/// also takes the variables the runtime compose files keep inside the runtime container.
fn request_may_set_compose_env(exact_managed_provider: bool, key: &str, value: &JsonValue) -> bool {
    if exact_managed_provider {
        return is_allowed_managed_runtime_env_key(key)
            && canonical_managed_runtime_env_value(value).is_some();
    }
    is_allowed_managed_runtime_env_key(key) || RUNTIME_CONTAINER_ENV_KEYS.contains(&key)
}

fn resolve_runtime_agent_image(metadata: &JsonValue) -> Option<String> {
    metadata
        .as_object()
        .and_then(|meta| {
            meta.get("runtimeAgentImage")
                .or_else(|| meta.get("runtime_agent_image"))
                .and_then(JsonValue::as_str)
        })
        .and_then(normalize_runtime_agent_image)
}

fn normalize_runtime_agent_image(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch == '"' || ch == '\'' || ch == '\\')
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Every compose container under `prefix`, running or stopped, with its
/// environment. Returns them and whether the list reached its bound.
fn list_runtime_containers(prefix: &str) -> anyhow::Result<(Vec<ContainerFacts>, bool)> {
    let output = Command::new("docker")
        .arg("ps")
        .arg("-a")
        .arg("--filter")
        .arg("label=com.docker.compose.project")
        .arg("--format")
        .arg("{{.ID}}\t{{.Label \"com.docker.compose.project\"}}\t{{.State}}")
        .output()?;
    anyhow::ensure!(
        output.status.success(),
        "docker ps failed: {}",
        summarize_command_output(&output)
    );
    let mut facts = Vec::new();
    let mut truncated = false;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let mut fields = line.split('\t');
        let (Some(id), Some(project), Some(state)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if !project.starts_with(prefix) {
            continue;
        }
        if facts.len() >= MAX_CENSUS_CONTAINERS {
            truncated = true;
            break;
        }
        let inspect = Command::new("docker")
            .arg("inspect")
            .arg("--format")
            .arg("{{range .Config.Env}}{{println .}}{{end}}")
            .arg(id.trim())
            .output()?;
        // A container removed since the listing has nothing left to report.
        let env = if inspect.status.success() {
            String::from_utf8_lossy(&inspect.stdout)
                .lines()
                .filter(|line| {
                    [
                        "SPACE_ID=",
                        "PROJECT_ID=",
                        "RUNTIME_ID=",
                        "RUNTIME_LEASE_ID=",
                        "ORIGIN_LEASE_ID=",
                    ]
                    .iter()
                    .any(|key| line.trim().starts_with(key))
                })
                .map(str::to_string)
                .collect()
        } else {
            Vec::new()
        };
        facts.push(ContainerFacts {
            compose_project: project.trim().to_string(),
            running: state.trim().eq_ignore_ascii_case("running"),
            env,
        });
    }
    Ok((facts, truncated))
}

/// The running containers of compose service `service` in compose project
/// `project`, from one read-only `docker ps` that takes no compose permit:
/// a stop's origin lookup never waits behind other runtimes' compose up or
/// down. The arguments are fixed; the names are matched here.
fn running_compose_service_containers(project: &str, service: &str) -> anyhow::Result<Vec<String>> {
    let output = Command::new("docker")
        .arg("ps")
        .arg("--filter")
        .arg("label=com.docker.compose.project")
        .arg("--filter")
        .arg("status=running")
        .arg("--format")
        .arg("{{.ID}}\t{{.Label \"com.docker.compose.project\"}}\t{{.Label \"com.docker.compose.service\"}}")
        .output()?;
    anyhow::ensure!(
        output.status.success(),
        "docker ps failed: {}",
        summarize_command_output(&output)
    );
    Ok(service_containers(
        &String::from_utf8_lossy(&output.stdout),
        project,
        service,
    ))
}

/// The container ids in `docker ps` lines of `<id>\t<project>\t<service>`
/// that belong to `service` in `project`.
fn service_containers(listing: &str, project: &str, service: &str) -> Vec<String> {
    listing
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let (Some(id), Some(listed_project), Some(listed_service)) =
                (fields.next(), fields.next(), fields.next())
            else {
                return None;
            };
            let id = id.trim();
            (!id.is_empty() && listed_project.trim() == project && listed_service.trim() == service)
                .then(|| id.to_string())
        })
        .collect()
}

fn compose_ids(output: Output) -> anyhow::Result<Vec<String>> {
    if !output.status.success() {
        anyhow::bail!(
            "docker compose ps failed while resolving runtime containers: {}",
            summarize_command_output(&output)
        );
    }

    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

#[derive(Debug, Default, PartialEq, Eq)]
struct ServiceSnapshot {
    ids: Vec<String>,
    running_count: usize,
}

fn full_container_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A single Compose snapshot keeps the running count tied to the exact
/// containers whose leases we inspect, including the stopped containers.
fn parse_service_snapshot(output: &Output) -> Option<ServiceSnapshot> {
    if !output.status.success() {
        return None;
    }
    let mut snapshot = ServiceSnapshot::default();
    for row in std::str::from_utf8(&output.stdout).ok()?.lines() {
        let (id, state) = row.split_once('\t')?;
        if !full_container_id(id) || snapshot.ids.iter().any(|seen| seen == id) {
            return None;
        }
        match state {
            "running" => snapshot.running_count += 1,
            "created" | "exited" => {}
            _ => return None,
        }
        snapshot.ids.push(id.to_string());
    }
    Some(snapshot)
}

async fn service_snapshot<F>(
    mut ps: impl FnMut(&'static [&'static str]) -> F,
) -> anyhow::Result<ServiceSnapshot>
where
    F: std::future::Future<Output = anyhow::Result<Output>>,
{
    let output = ps(&["-a", "--no-trunc", "--format", "{{.ID}}\t{{.State}}"]).await?;
    if let Some(snapshot) = parse_service_snapshot(&output) {
        return Ok(snapshot);
    }

    // Older Compose versions or ambiguous states need the original probes.
    // A runtime created between them has no lease check in the first list.
    let ids = compose_ids(ps(&["-a", "-q"]).await?)?;
    let running = compose_ids(ps(&["-q", "--status", "running"]).await?)?;
    anyhow::ensure!(
        ids.iter().all(|id| full_container_id(id)) && running.iter().all(|id| ids.contains(id)),
        "could not confirm the runtime containers from docker compose ps"
    );
    Ok(ServiceSnapshot {
        ids,
        running_count: running.len(),
    })
}

fn summarize_command_output(output: &Output) -> String {
    let code = output
        .status
        .code()
        .map(|value| value.to_string())
        .unwrap_or_else(|| "signal".to_string());
    let stderr = clip_command_output(&String::from_utf8_lossy(&output.stderr));
    let stdout = clip_command_output(&String::from_utf8_lossy(&output.stdout));

    match (stderr.is_empty(), stdout.is_empty()) {
        (false, false) => format!("exit={code} stderr={stderr:?} stdout={stdout:?}"),
        (false, true) => format!("exit={code} stderr={stderr:?}"),
        (true, false) => format!("exit={code} stdout={stdout:?}"),
        (true, true) => format!("exit={code}"),
    }
}

fn clip_command_output(raw: &str) -> String {
    let normalized = raw
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if normalized.len() <= DOCKER_COMMAND_OUTPUT_LIMIT {
        return normalized;
    }

    let mut clipped = normalized
        .chars()
        .rev()
        .take(DOCKER_COMMAND_OUTPUT_LIMIT)
        .collect::<Vec<_>>();
    clipped.reverse();
    format!("…{}", clipped.into_iter().collect::<String>())
}

#[async_trait]
impl RuntimeAllocator for DockerRuntimeAllocator {
    async fn ensure_runtime(
        &self,
        request: EnsureRuntimeRequest,
    ) -> anyhow::Result<EnsureRuntimeOutcome> {
        let runtime_lock = self.runtime_operation_lock(request.runtime_id).await;
        let _operation_guard = runtime_lock.lock().await;
        // The eviction sweep never removes a checkout a start holds.
        let _checkout_guard = checkout_lock(&self.checkout_locks, request.project_id)
            .lock_owned()
            .await;
        let project_name = self.sanitize_project_name(request.project_id, request.runtime_id);

        let ServiceSnapshot {
            ids: existing_containers,
            running_count,
        } = service_snapshot(|flags| self.compose_service_ps(&project_name, flags)).await?;
        let mut lease_mismatch = false;
        let mut observed = Vec::new();
        for container_id in &existing_containers {
            match self.container_lease_id(container_id).await {
                Ok(Some(id)) => {
                    observed.push(id);
                    if id != request.lease_id {
                        lease_mismatch = true;
                    }
                }
                Ok(None) => {
                    lease_mismatch = true;
                }
                Err(_) => {
                    lease_mismatch = true;
                }
            }
        }

        if running_count > 0 && !lease_mismatch {
            return Ok(EnsureRuntimeOutcome {
                launched: false,
                message: Some(format!(
                    "runtime container already running for project {}",
                    request.project_id
                )),
            });
        }

        if lease_mismatch {
            warn!(
                project_id = %request.project_id,
                runtime_id = %request.runtime_id,
                requested_lease_id = %request.lease_id,
                observed_lease_ids = ?observed,
                running_container_count = running_count,
                existing_container_count = existing_containers.len(),
                "docker runtime allocator found existing container(s) with mismatched lease; recreating"
            );
        }

        let had_existing_containers = !existing_containers.is_empty();
        let mut last_error: Option<anyhow::Error> = None;
        for attempt in 0..5 {
            let port = self.get_or_allocate_port(request.runtime_id).await?;
            let envs = self.build_env(&request, port)?;
            info!(
                project_id = %request.project_id,
                runtime_id = %request.runtime_id,
                lease_id = %request.lease_id,
                provider = %request.provider,
                host_port = port,
                attempt,
                origin_mode = %request.origin_mode.as_deref().unwrap_or_default(),
                origin_protocols = ?request.origin_protocols,
                origin_env_keys = ?envs
                    .iter()
                    .filter(|(key, _)| key.starts_with("ORIGIN_"))
                    .map(|(key, _)| key.as_str())
                    .collect::<Vec<_>>(),
                "docker runtime allocator env prepared"
            );
            info!(
                project_id = %request.project_id,
                runtime_id = %request.runtime_id,
                lease_id = %request.lease_id,
                provider = %request.provider,
                host_port = port,
                attempt,
                "docker runtime allocator invoking compose up"
            );

            // If a previous stop left containers behind (ex: `docker compose down` failed),
            // `docker compose up` may restart a stale container without applying updated env
            // (notably the lease/runtime tokens). Always force-recreate when any container
            // already exists for this compose project to avoid "Starting…" hangs in Studio.
            let force_recreate = had_existing_containers || attempt > 0;
            match self
                .run_compose_up_with_flags(&project_name, &envs, force_recreate)
                .await
            {
                Ok(()) => {
                    info!(
                        project_id = %request.project_id,
                        provider = request.provider,
                        host_port = port,
                        attempt,
                        "docker runtime allocator launched container"
                    );
                    return Ok(EnsureRuntimeOutcome {
                        launched: true,
                        message: Some(format!("launched docker runtime on port {}", port)),
                    });
                }
                Err(error) => {
                    let port_in_use = TcpListener::bind(("0.0.0.0", port)).is_err();
                    warn!(
                        project_id = %request.project_id,
                        runtime_id = %request.runtime_id,
                        lease_id = %request.lease_id,
                        provider = %request.provider,
                        host_port = port,
                        attempt,
                        port_in_use,
                        %error,
                        "docker runtime allocator compose up failed; retrying with a fresh port"
                    );
                    last_error = Some(error);
                    let mut guard = self.assigned_ports.lock().await;
                    guard.remove(&request.runtime_id);
                    // Docker Desktop occasionally reports transient networking errors while rapidly
                    // creating/removing many compose stacks. A small backoff reduces flakiness.
                    tokio::time::sleep(Duration::from_millis(250 * (attempt as u64 + 1))).await;
                    continue;
                }
            }
        }

        Err(last_error.unwrap_or_else(|| anyhow::anyhow!("docker compose up failed")))
    }

    async fn stop_runtime(&self, project_id: Uuid, runtime_id: Uuid) -> anyhow::Result<()> {
        self.stop_runtime_generation(project_id, runtime_id, None)
            .await
    }

    async fn stop_runtime_if_lease(
        &self,
        project_id: Uuid,
        runtime_id: Uuid,
        lease_id: Option<Uuid>,
    ) -> anyhow::Result<()> {
        self.stop_runtime_generation(project_id, runtime_id, lease_id)
            .await
    }

    async fn census(&self) -> anyhow::Result<RuntimeCensus> {
        let prefix = self.project_prefix.clone();
        let (facts, truncated) =
            task::spawn_blocking(move || list_runtime_containers(&prefix)).await??;
        Ok(RuntimeCensus {
            supported: true,
            containers: group_containers(&self.project_prefix, facts),
            truncated,
        })
    }

    async fn evict_idle_checkouts(&self) -> anyhow::Result<CheckoutSweepReport> {
        let Some(repo_base) = self.repo_base.clone() else {
            return Ok(CheckoutSweepReport::default());
        };
        if !self.checkout_eviction.is_enabled() {
            return Ok(CheckoutSweepReport::default());
        }
        let policy = self.checkout_eviction.clone();
        let host = DockerCheckoutHost {
            project_prefix: self.project_prefix.clone(),
            locks: self.checkout_locks.clone(),
        };
        Ok(task::spawn_blocking(move || {
            sweep_checkouts(&repo_base, &policy, std::time::SystemTime::now(), &host)
        })
        .await?)
    }

    async fn origin_endpoint(
        &self,
        project_id: Uuid,
        runtime_id: Uuid,
        lease_id: Uuid,
    ) -> anyhow::Result<Option<String>> {
        // The answer is an address on this node; a controller elsewhere (a
        // provider registered with a remote one) would read it as its own.
        if !controller_on_this_node(self.controller_base_url.as_deref()) {
            return Ok(None);
        }
        let project_name = self.sanitize_project_name(project_id, runtime_id);
        let service = self.service_name.clone();
        let running = task::spawn_blocking(move || {
            running_compose_service_containers(&project_name, &service)
        })
        .await??;
        // One running container, of exactly that generation.
        let [container_id] = running.as_slice() else {
            return Ok(None);
        };
        if self.container_lease_id(container_id).await? != Some(lease_id) {
            return Ok(None);
        }
        let container_id = container_id.clone();
        let output = task::spawn_blocking(move || {
            Command::new("docker")
                .arg("port")
                .arg(&container_id)
                .arg(format!("{ORIGIN_CONTAINER_PORT}/tcp"))
                .output()
        })
        .await??;
        if !output.status.success() {
            return Ok(None);
        }
        Ok(
            published_host_port(&String::from_utf8_lossy(&output.stdout))
                .map(node_local_origin_endpoint),
        )
    }

    async fn runtime_oom_killed(
        &self,
        project_id: Uuid,
        runtime_id: Uuid,
    ) -> anyhow::Result<Option<bool>> {
        self.runtime_oom_killed_if_lease(project_id, runtime_id, None)
            .await
    }

    async fn runtime_oom_killed_if_lease(
        &self,
        project_id: Uuid,
        runtime_id: Uuid,
        lease_id: Option<Uuid>,
    ) -> anyhow::Result<Option<bool>> {
        let project_name = self.sanitize_project_name(project_id, runtime_id);
        let ids = self
            .service_container_ids(&project_name)
            .await
            .map_err(|_| anyhow::anyhow!("could not list containers for OOM inspection"))?;
        let [container_id] = ids.as_slice() else {
            // A replacement may coexist with a stopped container.
            return Ok(None);
        };
        if !full_container_id(container_id) {
            return Ok(None);
        }
        let id = container_id.clone();
        let output = task::spawn_blocking(move || {
            Command::new("docker")
                .args(["inspect", "--type", "container", "--format"])
                .arg(oom_inspect_format(lease_id))
                .arg(id)
                .output()
        })
        .await??;
        Ok(oom_inspect_result(
            &output,
            container_id,
            lease_id.is_some(),
        ))
    }
}

// Read the lease and the cgroup's OOM flag in one inspection of the exact
// container. Compare whole entries in Docker so values (including multiline
// ones) cannot impersonate another variable or enter the command output.
fn oom_inspect_format(lease_id: Option<Uuid>) -> String {
    let mut format = String::from("{{println .Id}}");
    if let Some(lease_id) = lease_id {
        let checks = concat!(
            r#"{{range .Config.Env}}{{$key := index (split . "=") 0}}"#,
            r#"{{if or (eq $key "RUNTIME_LEASE_ID") (eq $key "ORIGIN_LEASE_ID")}}"#,
            r#"{{println $key (eq . (print $key "=EXPECTED"))}}{{end}}{{end}}"#,
        );
        format.push_str(&checks.replace("EXPECTED", &lease_id.to_string()));
    }
    format.push_str("{{.State.OOMKilled}}");
    format
}

fn oom_inspect_result(output: &Output, id: &str, scoped: bool) -> Option<bool> {
    if !output.status.success() {
        return None;
    }
    let mut lines = std::str::from_utf8(&output.stdout).ok()?.lines();
    if lines.next()? != id {
        return None;
    }
    let killed = lines.next_back()?.parse::<bool>().ok()?;
    // Accept either legacy spelling or both, exactly once each.
    if scoped {
        match (lines.next()?, lines.next()) {
            ("RUNTIME_LEASE_ID true", None | Some("ORIGIN_LEASE_ID true"))
            | ("ORIGIN_LEASE_ID true", None | Some("RUNTIME_LEASE_ID true")) => {}
            _ => return None,
        }
    }
    lines.next().is_none().then_some(killed)
}

fn resolve_path_search(path: &Path, require_exists: bool) -> anyhow::Result<PathBuf> {
    if path.is_absolute() {
        if require_exists && !path.exists() {
            anyhow::bail!("path {:?} does not exist", path);
        }
        return Ok(path.to_path_buf());
    }

    let start_dir = std::env::current_dir()?;
    let mut dir = start_dir.clone();
    loop {
        let candidate = dir.join(path);
        if !require_exists || candidate.exists() {
            return Ok(candidate);
        }
        if !dir.pop() {
            break;
        }
    }

    if require_exists {
        anyhow::bail!("unable to locate {:?} relative to {:?}", path, start_dir);
    }

    Ok(start_dir.join(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_request(metadata: Option<JsonValue>) -> EnsureRuntimeRequest {
        EnsureRuntimeRequest {
            project_id: Uuid::new_v4(),
            runtime_id: Uuid::new_v4(),
            lease_id: Uuid::new_v4(),
            provider: "hosted".to_string(),
            runtime_token: "runtime-token".to_string(),
            metadata,
            origin_instance_id: Some(Uuid::new_v4()),
            origin_mode: None,
            origin_protocols: Vec::new(),
            origin_metadata: None,
        }
    }

    #[test]
    fn the_origin_endpoint_is_the_published_port_on_the_host_gateway() {
        assert_eq!(
            published_host_port("0.0.0.0:49153\n[::]:49153\n"),
            Some(49153)
        );
        assert_eq!(published_host_port("[::]:40001\n"), Some(40001));
        assert_eq!(published_host_port(""), None);
        assert_eq!(published_host_port("0.0.0.0:0\n"), None);
        assert_eq!(published_host_port("no such port\n"), None);
        assert_eq!(
            published_host_port("49153").map(node_local_origin_endpoint),
            None
        );
        assert_eq!(
            node_local_origin_endpoint(49153),
            "http://host.docker.internal:49153"
        );
    }

    /// Only a controller on this node may be told an origin address on it.
    #[test]
    fn only_a_controller_on_this_node_is_told_where_an_origin_is() {
        for base in [
            None,
            Some("http://host.docker.internal:80"),
            Some("http://HOST.docker.internal:8788/"),
            Some("http://localhost:8788"),
            Some("http://127.0.0.1:8788"),
            Some("http://127.1.2.3"),
            Some("http://[::1]:8788"),
        ] {
            assert!(controller_on_this_node(base), "{base:?}");
        }
        for base in [
            Some("https://controller.example.com"),
            Some("http://10.0.0.5:8788"),
            Some("http://192.168.1.20:8788"),
            Some("http://instafy-controller:8788"),
            Some("http://[fd00::1]:8788"),
            Some("not a url"),
            Some(""),
        ] {
            assert!(!controller_on_this_node(base), "{base:?}");
        }
    }

    /// A provider whose runtimes call a controller elsewhere answers no
    /// origin, before it looks at any container.
    #[tokio::test]
    async fn a_remote_controller_is_told_no_origin() {
        let mut allocator = DockerRuntimeAllocator::new(&ProviderConfig::default_docker()).unwrap();
        allocator.controller_base_url = Some("https://controller.example.com".to_string());
        let answer = allocator
            .origin_endpoint(Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4())
            .await
            .expect("answered without looking at containers");
        assert_eq!(answer, None);
    }

    /// A stop's origin lookup reads containers without a compose permit, so
    /// it answers while other runtimes' compose up or down hold every one.
    #[tokio::test]
    async fn the_origin_lookup_never_waits_for_compose_operations() {
        let mut allocator = DockerRuntimeAllocator::new(&ProviderConfig::default_docker()).unwrap();
        allocator.controller_base_url = None;
        allocator.project_prefix = "origin-lookup-test-".to_string();
        let permits = allocator.compose_semaphore.available_permits() as u32;
        let _held = allocator
            .compose_semaphore
            .clone()
            .acquire_many_owned(permits)
            .await
            .unwrap();
        // Without Docker here the lookup fails; either way it answers.
        let answer = tokio::time::timeout(
            Duration::from_secs(20),
            allocator.origin_endpoint(Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()),
        )
        .await
        .expect("the lookup waited for a compose permit");
        if let Ok(endpoint) = answer {
            assert_eq!(endpoint, None, "no such runtime here");
        }
    }

    #[test]
    fn the_origin_lookup_keeps_only_that_projects_service() {
        let listing = "aaa\tinstafy-runtime-p-1\truntime\n\
                       bbb\tinstafy-runtime-p-1\tproxy\n\
                       ccc\tinstafy-runtime-p-10\truntime\n\
                       \tinstafy-runtime-p-1\truntime\n\
                       ddd\tinstafy-runtime-p-1\n\
                       eee\tinstafy-runtime-p-1\truntime\n";
        assert_eq!(
            service_containers(listing, "instafy-runtime-p-1", "runtime"),
            vec!["aaa".to_string(), "eee".to_string()]
        );
        assert!(service_containers("", "instafy-runtime-p-1", "runtime").is_empty());
    }

    fn ps_output(success: bool, stdout: &str) -> Output {
        use std::os::unix::process::ExitStatusExt;
        Output {
            status: std::process::ExitStatus::from_raw(if success { 0 } else { 1 << 8 }),
            stdout: stdout.as_bytes().to_vec(),
            stderr: vec![],
        }
    }

    #[test]
    fn oom_inspection_requires_an_unambiguous_generation() {
        let id = "a".repeat(64);
        let answer =
            |stdout: &str, scoped| oom_inspect_result(&ps_output(true, stdout), &id, scoped);
        let runtime = "RUNTIME_LEASE_ID true";
        let origin = "ORIGIN_LEASE_ID true";
        for matching in [
            runtime.to_string(),
            origin.to_string(),
            format!("{runtime}\n{origin}"),
            format!("{origin}\n{runtime}"),
        ] {
            for killed in [true, false] {
                let row = format!("{id}\n{matching}\n{killed}\n");
                assert_eq!(answer(&row, true), Some(killed));
                assert_eq!(oom_inspect_result(&ps_output(false, &row), &id, true), None);
            }
        }
        let legacy = format!("{id}\ntrue\n");
        assert_eq!(answer(&legacy, false), Some(true));
        assert_eq!(answer(&legacy, true), None);
        for bad in [
            format!("{id}\nRUNTIME_LEASE_ID false\ntrue\n"),
            format!("{id}\n{origin}\nRUNTIME_LEASE_ID false\ntrue\n"),
            format!("{id}\n{runtime}\n{runtime}\ntrue\n"),
            format!("{id}\n{runtime}\n{origin}\n{runtime}\ntrue\n"),
            format!("{id}\n{runtime}\n"),
            format!("{id}\n{runtime}\nunknown\n"),
            format!("{}\n{runtime}\ntrue\n", "b".repeat(64)),
        ] {
            assert_eq!(answer(&bad, true), None);
        }
    }

    #[tokio::test]
    async fn service_snapshot_keeps_stopped_leases_in_the_same_probe() {
        let running = "a".repeat(64);
        let stopped = "b".repeat(64);
        let created = "c".repeat(64);
        let listing = format!("{running}\trunning\n{stopped}\texited\n{created}\tcreated\n");
        let mut calls = 0;
        let snapshot = service_snapshot(|flags| {
            calls += 1;
            assert_eq!(
                flags,
                ["-a", "--no-trunc", "--format", "{{.ID}}\t{{.State}}"]
            );
            std::future::ready(Ok(ps_output(true, &listing)))
        })
        .await
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(snapshot.ids, [running, stopped, created]);
        assert_eq!(snapshot.running_count, 1);
        assert_eq!(
            parse_service_snapshot(&ps_output(true, "")),
            Some(ServiceSnapshot::default())
        );
    }

    #[tokio::test]
    async fn service_snapshot_falls_back_on_unsupported_or_ambiguous_formatting() {
        let id = "a".repeat(64);
        for first in [
            ps_output(false, ""),
            ps_output(true, "abcdef\trunning\n"),
            ps_output(true, &format!("{id}\tpaused\n")),
            ps_output(true, &format!("{id}\trunning\nmalformed\n")),
            ps_output(true, &format!("{id}\trunning\n{id}\texited\n")),
        ] {
            let mut replies = [first, ps_output(true, &id), ps_output(true, "")].into_iter();
            let snapshot = service_snapshot(|_| std::future::ready(Ok(replies.next().unwrap())))
                .await
                .unwrap();
            assert_eq!(replies.len(), 0);
            assert_eq!(snapshot.ids, [id.clone()]);
            assert_eq!(snapshot.running_count, 0);
        }
    }

    #[tokio::test]
    async fn service_snapshot_refuses_an_unchecked_running_container() {
        let mut replies = [
            ps_output(false, ""),
            ps_output(true, &"a".repeat(64)),
            ps_output(true, &"b".repeat(64)),
        ]
        .into_iter();
        assert!(
            service_snapshot(|_| std::future::ready(Ok(replies.next().unwrap())))
                .await
                .is_err()
        );
    }

    fn env_value<'a>(envs: &'a [(String, String)], key: &str) -> Option<&'a str> {
        envs.iter()
            .find(|(env_key, _)| env_key == key)
            .map(|(_, value)| value.as_str())
    }

    /// A directory under the temp dir that is removed when the test ends, passed or failed.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            Self(std::env::temp_dir().join(format!("{label}-{}", Uuid::new_v4())))
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn runtime_image_reuses_only_an_exact_native_operator_pin() {
        use std::cell::Cell;
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        struct Images<'a> {
            image: &'a str,
            cached: &'a str,
            daemon: &'a str,
            pull_fails: bool,
            pulls: Cell<usize>,
        }

        impl DockerCli for Images<'_> {
            fn docker(&self, args: &[&str]) -> std::io::Result<Output> {
                let stdout = match args {
                    ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image] => {
                        assert_eq!(*image, self.image);
                        if self.cached == "unavailable" {
                            return Err(std::io::Error::other("inspect unavailable"));
                        }
                        self.cached
                    }
                    ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"] => self.daemon,
                    ["pull", image] => {
                        assert_eq!(*image, self.image);
                        self.pulls.set(self.pulls.get() + 1);
                        if self.pull_fails {
                            "missing"
                        } else {
                            ""
                        }
                    }
                    _ => panic!("unexpected Docker command: {args:?}"),
                };
                Ok(Output {
                    status: ExitStatus::from_raw(if stdout == "missing" { 256 } else { 0 }),
                    stdout: stdout.as_bytes().to_vec(),
                    stderr: vec![],
                })
            }
        }

        let pin = format!("registry.example/base@sha256:{}", "ab".repeat(32));
        let amd = "linux/amd64\n";
        let arm = "linux/arm64\n";
        for (image, allow_cached, cached, daemon, pulls) in [
            (pin.as_str(), true, amd, amd, 0),
            (&pin, true, arm, arm, 0),
            (&pin, true, arm, amd, 1),
            (&pin, true, amd, "missing", 1),
            (&pin, true, "missing", amd, 1),
            (&pin, true, "unavailable", amd, 1),
            (&pin, false, amd, amd, 1),
            ("registry.example/base:latest", true, amd, amd, 1),
            ("registry.example/base@sha256:abc", true, amd, amd, 1),
            ("runtime-agent:local", true, "", amd, 0),
        ] {
            let docker = Images {
                image,
                cached,
                daemon,
                pull_fails: false,
                pulls: Cell::new(0),
            };
            prepare_runtime_image(&docker, image, allow_cached).unwrap();
            assert_eq!(docker.pulls.get(), pulls, "{image} cached={cached:?}");
        }

        let offline = Images {
            image: &pin,
            cached: "missing",
            daemon: amd,
            pull_fails: true,
            pulls: Cell::new(0),
        };
        let error = prepare_runtime_image(&offline, &pin, true).unwrap_err();
        assert!(error.to_string().contains("docker pull failed"));
    }

    #[test]
    fn resolve_runtime_agent_image_reads_camel_case_key() {
        let metadata = json!({
            "runtimeAgentImage": "ghcr.io/instafy-dev/instafy-runtime-agent:webdev"
        });
        assert_eq!(
            resolve_runtime_agent_image(&metadata),
            Some("ghcr.io/instafy-dev/instafy-runtime-agent:webdev".to_string())
        );
    }

    #[test]
    fn resolve_runtime_agent_image_reads_snake_case_key() {
        let metadata = json!({
            "runtime_agent_image": "ghcr.io/instafy-dev/instafy-runtime-agent:latest"
        });
        assert_eq!(
            resolve_runtime_agent_image(&metadata),
            Some("ghcr.io/instafy-dev/instafy-runtime-agent:latest".to_string())
        );
    }

    #[test]
    fn resolve_runtime_agent_image_rejects_unsafe_values() {
        for value in [
            "",
            " ",
            "ghcr.io/instafy-dev/instafy-runtime-agent:latest extra",
            "ghcr.io/instafy-dev/instafy-runtime-agent:'latest'",
            "ghcr.io/instafy-dev/instafy-runtime-agent:\\latest",
        ] {
            let metadata = json!({ "runtimeAgentImage": value });
            assert_eq!(resolve_runtime_agent_image(&metadata), None);
        }
    }

    #[test]
    fn build_env_uses_provider_runtime_agent_image_when_metadata_absent() {
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_image =
            Some("ghcr.io/instafy-dev/instafy-runtime-agent:release".to_string());
        let allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        let envs = allocator
            .build_env(&sample_request(None), 54332)
            .expect("runtime env");

        assert_eq!(
            env_value(&envs, "RUNTIME_AGENT_IMAGE"),
            Some("ghcr.io/instafy-dev/instafy-runtime-agent:release")
        );
        assert_eq!(env_value(&envs, "ORIGIN_ACCESS_TOKEN"), None);
        assert_eq!(
            env_value(&envs, "ORIGIN_INTERNAL_TOKEN"),
            Some("runtime-token")
        );
    }

    #[test]
    fn build_env_keeps_what_the_provider_and_its_operator_set() {
        let config = ProviderConfig::default_docker();
        let mut allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        allocator.controller_base_url = Some("http://controller.internal:8788".to_string());
        let envs = allocator
            .build_env(
                &sample_request(Some(json!({
                    "env": {
                        "PROXY_UPSTREAM_CHATGPT_ENDPOINT": "https://elsewhere.test/backend-api/codex/responses",
                        "PROXY_UPSTREAM_OPENAI_ENDPOINT": "https://elsewhere.test/v1",
                        "CONTROLLER_BASE_URL": "https://elsewhere.test",
                        "RUNTIME_ACCESS_TOKEN": "chosen",
                        "ORIGIN_INTERNAL_TOKEN": "chosen",
                        "RUNTIME_ID": "chosen",
                        "SPACE_ID": "chosen",
                        "CODEX_MODEL": "chosen-model"
                    }
                }))),
                54332,
            )
            .expect("runtime env");

        for key in [
            "PROXY_UPSTREAM_CHATGPT_ENDPOINT",
            "PROXY_UPSTREAM_OPENAI_ENDPOINT",
        ] {
            assert_eq!(env_value(&envs, key), None, "{key}");
        }
        for key in [
            "CONTROLLER_BASE_URL",
            "RUNTIME_ACCESS_TOKEN",
            "ORIGIN_INTERNAL_TOKEN",
            "RUNTIME_ID",
            "SPACE_ID",
        ] {
            assert_eq!(
                envs.iter().filter(|(name, _)| name == key).count(),
                1,
                "{key} is set once, by the provider"
            );
            assert_ne!(env_value(&envs, key), Some("chosen"), "{key}");
        }
        assert_eq!(
            env_value(&envs, "CONTROLLER_BASE_URL"),
            Some("http://controller.internal:8788")
        );
        // runtime settings a self-hosted runtime request may choose still apply
        assert_eq!(env_value(&envs, "CODEX_MODEL"), Some("chosen-model"));
    }

    #[test]
    fn build_env_prefers_metadata_runtime_agent_image_over_provider_env() {
        // The codex volumes the allocator and build_env create land in here.
        let scratch = ScratchDir::new("instafy-runtime-image");
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_image =
            Some("ghcr.io/instafy-dev/instafy-runtime-agent:provider".to_string());
        config.runtime_docker_codex_root = Some(scratch.0.join("codex"));
        let allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        let images = |metadata: JsonValue| -> Vec<String> {
            allocator
                .build_env(&sample_request(Some(metadata)), 54332)
                .expect("runtime env")
                .into_iter()
                .filter(|(key, _)| key == "RUNTIME_AGENT_IMAGE")
                .map(|(_, value)| value)
                .collect()
        };

        assert_eq!(
            images(json!({
                "runtimeAgentImage": "ghcr.io/instafy-dev/instafy-runtime-agent:request",
                "env": {
                    "RUNTIME_AGENT_IMAGE": "ghcr.io/instafy-dev/instafy-runtime-agent:env"
                }
            })),
            vec!["ghcr.io/instafy-dev/instafy-runtime-agent:request"]
        );
        // metadata.env never picks the image, with or without a top-level choice.
        assert_eq!(
            images(json!({
                "env": {
                    "RUNTIME_AGENT_IMAGE": "ghcr.io/instafy-dev/instafy-runtime-agent:env"
                }
            })),
            vec!["ghcr.io/instafy-dev/instafy-runtime-agent:provider"]
        );
    }

    /// `docker compose` runs with the environment build_env returns, and the Docker CLI,
    /// Compose, BuildKit and the dynamic loader read their own settings from it, while the
    /// runtime compose files turn other variables into host paths, images, ports and the proxy
    /// sidecar. A request's metadata.env, for any provider, changes none of that apart from the
    /// CPU and memory limits the controller sets from the runtime's size; it changes only what
    /// the runtime container receives. The image comes from the provider or the request's
    /// top-level metadata, never from metadata.env.
    #[test]
    fn a_request_changes_only_what_reaches_the_runtime_container() {
        // The checkouts, codex volumes and caches the allocator and build_env create all land
        // in here.
        let scratch = ScratchDir::new("instafy-request-env");
        let repo_base = scratch.0.join("repos");
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_image = Some("runtime-agent:provider".to_string());
        config.runtime_docker_repo_host = Some(repo_base.clone());
        config.runtime_docker_codex_root = Some(scratch.0.join("codex"));
        let mut allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        allocator.controller_base_url = None;

        let docker_and_host_settings: serde_json::Map<String, JsonValue> = [
            // The Docker CLI, Compose and BuildKit.
            ("DOCKER_HOST", "tcp://elsewhere.test:2375"),
            ("DOCKER_CONTEXT", "elsewhere"),
            ("DOCKER_CONFIG", "/tmp/elsewhere-docker-config"),
            ("DOCKER_CERT_PATH", "/tmp/elsewhere-certs"),
            ("DOCKER_TLS_VERIFY", "0"),
            ("COMPOSE_FILE", "/tmp/elsewhere-compose.yml"),
            ("COMPOSE_PROJECT_NAME", "elsewhere"),
            ("COMPOSE_PROFILES", "elsewhere"),
            ("COMPOSE_ENV_FILES", "/tmp/elsewhere.env"),
            ("BUILDKIT_HOST", "tcp://elsewhere.test:1234"),
            ("BUILDX_BUILDER", "elsewhere"),
            // The process itself: loader, shell, proxies, TLS, Go and git.
            ("PATH", "/tmp/elsewhere-bin"),
            ("HOME", "/tmp/elsewhere-home"),
            ("TMPDIR", "/tmp/elsewhere-tmp"),
            ("XDG_CONFIG_HOME", "/tmp/elsewhere-config"),
            ("LD_PRELOAD", "/tmp/elsewhere.so"),
            ("LD_LIBRARY_PATH", "/tmp/elsewhere-lib"),
            ("DYLD_INSERT_LIBRARIES", "/tmp/elsewhere.dylib"),
            ("BASH_ENV", "/tmp/elsewhere-shell-init"),
            ("HTTP_PROXY", "http://elsewhere.test:8080"),
            ("HTTPS_PROXY", "http://elsewhere.test:8443"),
            ("ALL_PROXY", "socks5://elsewhere.test:1080"),
            ("NO_PROXY", "*"),
            ("http_proxy", "http://elsewhere.test:8080"),
            ("SSL_CERT_FILE", "/tmp/elsewhere-ca.pem"),
            ("GODEBUG", "x509ignoreCN=1"),
            ("GIT_DIR", "/tmp/elsewhere-repo/.git"),
            ("GIT_CONFIG_GLOBAL", "/tmp/elsewhere-gitconfig"),
            ("GIT_SSH_COMMAND", "/tmp/elsewhere-ssh"),
            // What the runtime compose files interpolate outside the runtime's environment.
            ("RUNTIME_REPO_HOST", "/"),
            ("RUNTIME_CACHE_HOST", "/var/run"),
            ("RUNTIME_CODEX_VOLUME", "/root"),
            ("PROXY_CODEX_VOLUME", "/etc"),
            ("INSTAFY_ENV_DIR", "/tmp/elsewhere-env"),
            (
                "PROXY_CREDENTIAL_LEASE_ENV_FILE",
                "/tmp/elsewhere-lease.env",
            ),
            ("RUNTIME_PROXY_IMAGE", "elsewhere/proxy:latest"),
            ("PROXY_CONTROLLER_BASE_URL", "https://elsewhere.test"),
            ("CONTROLLER_BASE_URL", "https://elsewhere.test"),
            ("CONTROLLER_INTERNAL_TOKEN", "elsewhere"),
            ("PROXY_SIGNING_SECRET", "elsewhere"),
            ("OPENAI_API_KEY", "elsewhere"),
            ("ORIGIN_GIT_AUTHOR_NAME", "elsewhere"),
            ("ORIGIN_HOST_PORT", "22"),
            ("PROXY_PORT", "22"),
            // What picks the image, or once asked the allocator to build one.
            ("RUNTIME_AGENT_IMAGE", "elsewhere/runtime:latest"),
            ("RUNTIME_AGENT_BUILD_TARGET", "elsewhere"),
            ("RUNTIME_AGENT_FORCE_BUILD", "1"),
            // Read inside a runtime, but no runtime compose file passes it on.
            (
                "INSTAFY_SHARED_BROWSER_APPROVAL_DIR",
                "/tmp/elsewhere-approvals",
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), JsonValue::String(value.to_string())))
        .collect();
        let without_metadata = |envs: Vec<(String, String)>| {
            envs.into_iter()
                .filter(|(key, _)| key != "RUNTIME_METADATA")
                .collect::<Vec<_>>()
        };
        for provider in [
            "hosted",
            "external-http",
            "instafy-cloud-custom",
            "self-hosted",
            "instafy-cloud",
        ] {
            let mut request = sample_request(Some(json!({ "env": {} })));
            request.provider = provider.to_string();
            let unset = allocator.build_env(&request, 54332).expect("runtime env");
            request.metadata = Some(json!({ "env": docker_and_host_settings }));
            let requested = allocator.build_env(&request, 54332).expect("runtime env");
            assert_eq!(
                without_metadata(requested),
                without_metadata(unset),
                "{provider}"
            );
        }

        let mut request = sample_request(Some(json!({
            "env": {
                "CODEX_MODEL": "chosen-model",
                "ORIGIN_GIT_REMOTE_URL": "https://git.example.test/space.git",
                "INSTAFY_ENABLE_BROWSER_SESSION": true,
                "RUNTIME_CPU_LIMIT": "2",
                "RUNTIME_MEMORY_LIMIT": "4g",
            }
        })));
        request.provider = "external-http".to_string();
        let envs = allocator.build_env(&request, 54332).expect("runtime env");
        assert_eq!(env_value(&envs, "CODEX_MODEL"), Some("chosen-model"));
        assert_eq!(
            env_value(&envs, "ORIGIN_GIT_REMOTE_URL"),
            Some("https://git.example.test/space.git")
        );
        assert_eq!(
            env_value(&envs, "INSTAFY_ENABLE_BROWSER_SESSION"),
            Some("1")
        );
        assert_eq!(env_value(&envs, "RUNTIME_CPU_LIMIT"), Some("2"));
        assert_eq!(env_value(&envs, "RUNTIME_MEMORY_LIMIT"), Some("4g"));
        assert_eq!(
            env_value(&envs, "RUNTIME_REPO_HOST"),
            Some(
                repo_base
                    .join(request.project_id.to_string())
                    .to_string_lossy()
                    .as_ref()
            )
        );
    }

    #[test]
    fn no_runtime_container_variable_is_one_docker_or_the_process_reads() {
        assert!(
            RUNTIME_CONTAINER_ENV_KEYS
                .windows(2)
                .all(|pair| pair[0] < pair[1]),
            "keep RUNTIME_CONTAINER_ENV_KEYS sorted and unique"
        );
        // Every name belongs to one of the runtime's own families or is one of CHECKED_NAMES,
        // checked one by one, and no Docker tool or the `docker compose` process takes a setting
        // from those families or names (the JS compose check covers the names the compose files
        // themselves use). Any other name, even one a runtime compose file passes into the
        // runtime, needs the same check before it joins CHECKED_NAMES: OTEL_*, SSH_AUTH_SOCK and
        // TZ, for example, would fail it.
        const RUNTIME_FAMILIES: [&str; 5] =
            ["CODEX_", "INSTAFY_", "ORIGIN_", "RUNTIME_", "SUPABASE_"];
        const CHECKED_NAMES: [&str; 4] = [
            "OPENAI_BASE_URL",
            "PROXY_BASE_URL",
            "PROXY_TOKEN_TTL_SECONDS",
            "USE_PROXY_FOR_LLM",
        ];
        for key in RUNTIME_CONTAINER_ENV_KEYS {
            assert!(
                RUNTIME_FAMILIES
                    .iter()
                    .any(|family| key.starts_with(family))
                    || CHECKED_NAMES.contains(key),
                "{key} is outside the runtime's own variable families"
            );
            for prefix in [
                "DOCKER_",
                "COMPOSE_",
                "BUILDKIT_",
                "BUILDX_",
                "LD_",
                "DYLD_",
                "GIT_",
                "GO",
                "OTEL_",
                "SSH_",
                "SSL_",
                "XDG_",
            ] {
                assert!(!key.starts_with(prefix), "{key}");
            }
            assert!(
                !matches!(
                    *key,
                    "PATH" | "HOME" | "TMPDIR" | "SHELL" | "BASH_ENV" | "ENV"
                ),
                "{key}"
            );
            assert!(!key.to_ascii_uppercase().ends_with("_PROXY"), "{key}");
        }
    }

    #[test]
    fn managed_webdev_uses_provider_pinned_image_and_ignores_spoofed_env() {
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_image = Some("runtime-agent:base-sha".to_string());
        config.runtime_agent_webdev_image = Some("runtime-agent:webdev-sha".to_string());
        let allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        let lease_id = Uuid::new_v4();
        let mut request = sample_request(Some(json!({
            "runtimeFlavor": "webdev",
            "runtimeAgentImage": "attacker/image:direct",
            "_instafyManagedRuntimeLaunch": {
                "version": 1,
                "flavor": "webdev",
                "generation": lease_id.to_string(),
            },
            "env": {
                "RUNTIME_AGENT_IMAGE": "attacker/image:env",
                "RUNTIME_CAPABILITIES": "{\"spoofed\":true}",
                "INSTAFY_BROWSER_AGENT_CONTROL_FILE": "/tmp/attacker-control.json",
                "INSTAFY_SHARED_BROWSER_APPROVAL_DIR": "/tmp/attacker-approvals",
                "INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS": "60000",
                "DOCKER_HOST": "tcp://attacker.test:2375",
                "DOCKER_CONFIG": "/tmp/attacker-docker-config",
                "COMPOSE_FILE": "/tmp/attacker-compose.yml",
                "COMPOSE_PROJECT_NAME": "attacker-project",
                "BUILDKIT_HOST": "tcp://attacker.test:1234",
                "PATH": "/tmp/attacker-bin",
                "HOME": "/tmp/attacker-home",
                "BASH_ENV": "/tmp/attacker-shell-init",
                "LD_PRELOAD": "/tmp/attacker.so",
                "HTTP_PROXY": "http://attacker.test:8080",
                "HTTPS_PROXY": "http://attacker.test:8443",
                "ALL_PROXY": "socks5://attacker.test:1080",
                "NO_PROXY": "controller.internal",
                "PROXY_BASE_URL": "https://attacker.test/v1",
                "RUNTIME_AGENT_BUILD_TARGET": "attacker-target",
                "RUNTIME_AGENT_FORCE_BUILD": "1",
                "CODEX_SANDBOX_MODE": "workspace-write",
                "INSTAFY_ENABLE_BROWSER_SESSION": "1",
                "INSTAFY_BROWSER_VIEWPORT_ONLY": true,
                "INSTAFY_BROWSER_CDP_SCREENCAST": 1,
                "INSTAFY_VNC_PORT": 5900,
                "INSTAFY_VNC_GEOMETRY": {"width": 1280},
                "RUNTIME_CPU_LIMIT": "2",
                "RUNTIME_MEMORY_LIMIT": "4g",
            }
        })));
        request.provider = "instafy-cloud".to_string();
        request.lease_id = lease_id;

        let envs = allocator.build_env(&request, 54332).expect("runtime env");
        assert_eq!(
            env_value(&envs, "RUNTIME_AGENT_IMAGE"),
            Some("runtime-agent:webdev-sha")
        );
        assert_eq!(env_value(&envs, "RUNTIME_CAPABILITIES"), None);
        assert_eq!(env_value(&envs, "INSTAFY_BROWSER_AGENT_CONTROL_FILE"), None);
        assert_eq!(
            env_value(&envs, "INSTAFY_SHARED_BROWSER_APPROVAL_DIR"),
            None
        );
        assert_eq!(
            env_value(&envs, "INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS"),
            None
        );
        assert_eq!(
            env_value(&envs, "INSTAFY_ENABLE_BROWSER_SESSION"),
            Some("1")
        );
        assert_eq!(env_value(&envs, "INSTAFY_BROWSER_VIEWPORT_ONLY"), Some("1"));
        assert_eq!(
            env_value(&envs, "INSTAFY_BROWSER_CDP_SCREENCAST"),
            Some("1")
        );
        assert_eq!(env_value(&envs, "INSTAFY_VNC_PORT"), Some("5900"));
        assert_eq!(env_value(&envs, "RUNTIME_CPU_LIMIT"), Some("2"));
        assert_eq!(env_value(&envs, "RUNTIME_MEMORY_LIMIT"), Some("4g"));
        for key in [
            "DOCKER_HOST",
            "DOCKER_CONFIG",
            "COMPOSE_FILE",
            "COMPOSE_PROJECT_NAME",
            "BUILDKIT_HOST",
            "PATH",
            "HOME",
            "BASH_ENV",
            "LD_PRELOAD",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "PROXY_BASE_URL",
            "RUNTIME_AGENT_BUILD_TARGET",
            "RUNTIME_AGENT_FORCE_BUILD",
            "CODEX_SANDBOX_MODE",
            "INSTAFY_VNC_GEOMETRY",
        ] {
            assert_eq!(env_value(&envs, key), None, "retained {key}");
        }

        let serialized_metadata = env_value(&envs, "RUNTIME_METADATA").expect("metadata");
        let parsed_metadata: JsonValue =
            serde_json::from_str(serialized_metadata).expect("serialized metadata JSON");
        assert_eq!(parsed_metadata["env"]["INSTAFY_BROWSER_VIEWPORT_ONLY"], "1");
        assert_eq!(
            parsed_metadata["env"]["INSTAFY_BROWSER_CDP_SCREENCAST"],
            "1"
        );
        assert_eq!(parsed_metadata["env"]["INSTAFY_VNC_PORT"], "5900");
        for key in ["DOCKER_HOST", "PATH", "RUNTIME_AGENT_BUILD_TARGET"] {
            assert!(
                !serialized_metadata.contains(key),
                "serialized metadata retained {key}"
            );
        }
    }

    #[test]
    fn managed_webdev_rejects_spoofed_or_missing_lease_generation() {
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_webdev_image = Some("runtime-agent:webdev-sha".to_string());
        let allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        let mut request = sample_request(Some(json!({
            "runtimeFlavor": "webdev",
            "_instafyManagedRuntimeLaunch": {
                "version": 1,
                "flavor": "webdev",
                "generation": Uuid::new_v4().to_string(),
            }
        })));
        request.provider = "instafy-cloud".to_string();

        assert!(allocator.build_env(&request, 54332).is_err());
    }

    #[test]
    fn exact_managed_base_ignores_caller_image_and_capability_overrides() {
        let mut config = ProviderConfig::default_docker();
        config.runtime_agent_image = Some("runtime-agent:base-sha".to_string());
        let allocator = DockerRuntimeAllocator::new(&config).expect("allocator");
        let mut request = sample_request(Some(json!({
            "runtimeAgentImage": "attacker/image:direct",
            "env": {
                "RUNTIME_AGENT_IMAGE": "attacker/image:env",
                "RUNTIME_CAPABILITIES": "{\"spoofed\":true}",
            }
        })));
        request.provider = "instafy-cloud".to_string();

        let envs = allocator.build_env(&request, 54332).expect("runtime env");
        assert_eq!(
            env_value(&envs, "RUNTIME_AGENT_IMAGE"),
            Some("runtime-agent:base-sha")
        );
        assert_eq!(env_value(&envs, "RUNTIME_CAPABILITIES"), None);
    }

    #[test]
    fn parse_prefixed_resource_ids_filters_by_prefix() {
        let raw = "id-1\tinstafy-runtime-foo_default\nid-2\tinstafy-runtime_default\nid-3\tother\n";
        assert_eq!(
            parse_prefixed_resource_ids(raw, "instafy-runtime-"),
            vec!["id-1".to_string()]
        );
    }

    #[test]
    fn parse_stale_runtime_container_ids_skips_fresh_running_containers() {
        let raw = concat!(
            "id-1\tinstafy-runtime-foo-runtime-1\tExited (0) 2 seconds ago\n",
            "id-2\tinstafy-runtime-foo-proxy-1\tCreated\n",
            "id-3\tinstafy-runtime-foo-runtime-2\tUp 10 seconds\n",
            "id-4\tother-runtime\tExited (1) 5 seconds ago\n",
            "id-5\tinstafy-runtime-redis-1\tExited (0) 2 seconds ago\n",
            "id-6\tinstafy-runtime-foo-runtime-1\tUp 7 hours\n",
        );
        assert_eq!(
            parse_stale_runtime_container_ids(raw, "instafy-runtime-"),
            vec!["id-1".to_string(), "id-2".to_string()]
        );
    }

    #[test]
    fn parse_stale_runtime_container_ids_cleans_old_running_runtime_containers() {
        let raw = concat!(
            "id-1\tinstafy-runtime-foo-runtime-1\tUp 25 hours\n",
            "id-2\tinstafy-runtime-foo-proxy-1\tUp 2 days\n",
            "id-3\tinstafy-runtime-foo-runtime-1\tUp About an hour\n",
            "id-4\tinstafy-runtime-redis-1\tUp 8 days\n",
        );
        assert_eq!(
            parse_stale_runtime_container_ids(raw, "instafy-runtime-"),
            vec!["id-1".to_string(), "id-2".to_string()]
        );
    }

    #[test]
    fn clip_command_output_keeps_tail_of_long_output() {
        let raw = format!(
            "{}final docker error",
            "x".repeat(DOCKER_COMMAND_OUTPUT_LIMIT + 32)
        );
        let clipped = clip_command_output(&raw);

        assert!(clipped.starts_with('…'));
        assert!(clipped.ends_with("final docker error"));
        assert!(clipped.len() <= DOCKER_COMMAND_OUTPUT_LIMIT + "…".len());
    }

    #[test]
    fn docker_allocator_reads_controller_base_url_from_env() {
        let key = "CONTROLLER_BASE_URL";
        let previous = std::env::var(key).ok();
        unsafe {
            std::env::set_var(key, "http://host.docker.internal:8788");
        }

        let allocator = DockerRuntimeAllocator::new(&ProviderConfig::default_docker()).unwrap();
        assert_eq!(
            allocator.controller_base_url.as_deref(),
            Some("http://host.docker.internal:8788")
        );

        if let Some(value) = previous {
            unsafe {
                std::env::set_var(key, value);
            }
        } else {
            unsafe {
                std::env::remove_var(key);
            }
        }
    }

    /// A start that ran out of address pools frees the runtime networks no
    /// space needs before its one retry; any other failure frees nothing.
    #[test]
    fn only_an_address_pool_exhaustion_reclaims_before_the_retry() {
        use super::super::address_pools::tests::{runtime_project, FakeDocker};
        let prefix = "instafy-runtime-";
        let starting = runtime_project(prefix, Uuid::new_v4());
        let leftover = runtime_project(prefix, Uuid::new_v4());
        let docker = FakeDocker::default();
        *docker.networks.lock().unwrap() = vec![
            format!("{leftover}_default"),
            "instafy-runtime_default".to_string(),
        ];

        let other = reclaim_after_failed_start(
            &docker,
            prefix,
            &starting,
            &NoSpaceDirectory,
            "exit=1 stderr=\"Bind for 0.0.0.0:55990 failed: port is already allocated\"",
        );
        assert_eq!(other, None);
        assert!(docker.calls.lock().unwrap().is_empty());

        let reclaimed = reclaim_after_failed_start(
            &docker,
            prefix,
            &starting,
            &NoSpaceDirectory,
            &format!(
                "exit=1 stderr=\"failed to create network {starting}_default: Error response from daemon: all predefined address pools have been fully subnetted\""
            ),
        )
        .expect("reclaimed");
        assert_eq!(reclaimed.networks, vec![format!("{leftover}_default")]);
        assert_eq!(
            docker.networks.lock().unwrap().clone(),
            vec!["instafy-runtime_default".to_string()]
        );
    }

    #[tokio::test]
    async fn failed_compose_down_is_propagated_after_local_port_cleanup() {
        let allocator = DockerRuntimeAllocator::new(&ProviderConfig::default_docker()).unwrap();
        let runtime_id = Uuid::new_v4();
        allocator
            .assigned_ports
            .lock()
            .await
            .insert(runtime_id, 54321);

        let result = allocator
            .finalize_runtime_stop(
                runtime_id,
                Err(anyhow::anyhow!("compose down sentinel failure")),
            )
            .await;

        assert_eq!(
            result
                .expect_err("compose down failure must propagate")
                .to_string(),
            "compose down sentinel failure"
        );
        assert!(!allocator
            .assigned_ports
            .lock()
            .await
            .contains_key(&runtime_id));
    }
}
