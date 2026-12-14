use serde_json::{json, Map as JsonMap, Value as JsonValue};
use uuid::Uuid;

pub(crate) const MANAGED_RUNTIME_FLAVOR_KEY: &str = "runtimeFlavor";
pub(crate) const MANAGED_RUNTIME_WEBDEV_FLAVOR: &str = "webdev";
pub(crate) const MANAGED_RUNTIME_LAUNCH_ATTESTATION: &str = "_instafyManagedRuntimeLaunch";
pub(crate) const SHARED_BROWSER_AGENT_CONSENT_CAPABILITY: &str =
    "_instafySharedBrowserAgentConsent";

const MANAGED_RUNTIME_LAUNCH_ATTESTATION_VERSION: u64 = 1;
pub(crate) const SHARED_BROWSER_AGENT_CONSENT_VERSION: u64 = 1;

/// Controller-owned proof that a lease generation of a space's own managed
/// machine was launched ready to host Instafy's browser on demand. It is a
/// separate key from [`MANAGED_RUNTIME_LAUNCH_ATTESTATION`]: the provider
/// refuses that key without the webdev flavor, and the reuse flavor rule
/// answers 409 when the two disagree.
pub(crate) const MANAGED_BROWSER_HOST_ATTESTATION: &str = "_instafyManagedBrowserHost";
const MANAGED_BROWSER_HOST_ATTESTATION_VERSION: u64 = 1;
/// The browser starts inside the space's own runtime container on first use.
pub(crate) const MANAGED_BROWSER_HOST_LAZY_MODE: &str = "lazy";
/// The `source` a multi-agent spread writes on each worker slot it ensures.
pub(crate) const MULTI_AGENT_WORKER_LEASE_SOURCE: &str = "skill_multi_agent_plan";

/// What the controller decided about hosting the browser for one new lease,
/// before the request itself is looked at (see
/// [`attest_new_managed_runtime_launch`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BrowserHostLaunch {
    /// The policy does not cover this launch.
    Off,
    /// The policy covers this space's machine. A covered space always keeps
    /// its browser sign-ins, so the attestation carries no persistence switch.
    Host,
}

pub(crate) fn runtime_supports_shared_browser_agent_consent(capabilities: &JsonValue) -> bool {
    capabilities
        .get(SHARED_BROWSER_AGENT_CONSENT_CAPABILITY)
        .and_then(JsonValue::as_object)
        .and_then(|capability| capability.get("version"))
        .and_then(JsonValue::as_u64)
        == Some(SHARED_BROWSER_AGENT_CONSENT_VERSION)
}

/// Client-selected metadata that is meaningful to an Instafy-managed runtime.
///
/// Keep this list deliberately small. Exact-managed request metadata is later
/// merged with controller/provider policy and reaches a privileged allocator;
/// accepting arbitrary top-level fields would make newly-added allocator
/// controls caller-selectable by accident.
fn allowed_managed_runtime_request_metadata_key(key: &str) -> bool {
    matches!(
        key,
        MANAGED_RUNTIME_FLAVOR_KEY | "source" | "runtimeImagePreset" | "sizeId" | "env"
    )
}

/// Runtime-container settings that a browser/client may select for an exact
/// managed allocation. These names are not interpreted by Docker, Compose,
/// BuildKit, the provider shell, or the provider executable itself.
///
/// Controller-derived resource limits, git remotes, profile persistence and
/// TURN credentials are intentionally absent: their authoritative values are
/// injected only after this request boundary.
pub(crate) fn allowed_managed_runtime_request_env_key(key: &str) -> bool {
    matches!(
        key,
        // Shared Browser launch and rendering preferences.
        "INSTAFY_ENABLE_BROWSER_SESSION"
            | "INSTAFY_BROWSER_VIEWPORT_ONLY"
            | "INSTAFY_BROWSER_RENDER_SCALE"
            | "INSTAFY_BROWSER_MAX_FRAMEBUFFER_PIXELS"
            | "INSTAFY_BROWSER_CDP_SCREENCAST"
            | "INSTAFY_BROWSER_WEBRTC_ENABLED"
            | "INSTAFY_BROWSER_PREFERRED_VIEWER"
            | "INSTAFY_BROWSER_DISPLAY"
            | "INSTAFY_VNC_PORT"
            | "INSTAFY_VNC_GEOMETRY"
    )
}

fn canonical_managed_runtime_env_value(value: &JsonValue) -> Option<JsonValue> {
    let rendered = match value {
        JsonValue::String(value) => value.clone(),
        JsonValue::Number(value) => value.to_string(),
        JsonValue::Bool(value) => {
            if *value {
                "1".to_string()
            } else {
                "0".to_string()
            }
        }
        JsonValue::Null | JsonValue::Array(_) | JsonValue::Object(_) => return None,
    };
    Some(JsonValue::String(rendered))
}

fn exact_managed_provider(provider: &str) -> bool {
    crate::provider_identifiers::is_trusted_instafy_cloud_provider_id(provider)
}

fn metadata_object(metadata: Option<JsonValue>) -> JsonMap<String, JsonValue> {
    match metadata {
        Some(JsonValue::Object(map)) => map,
        Some(other) => {
            let mut map = JsonMap::new();
            map.insert("runtimeMetadata".to_string(), other);
            map
        }
        None => JsonMap::new(),
    }
}

/// Give every managed runtime policy one representation to evaluate before the
/// metadata reaches the allocator. Docker and cloud-init ultimately render
/// scalar JSON values as strings, so leaving booleans/numbers in the controller
/// would let (for example) `true` bypass an exact `"1"` policy check and become
/// `1` only after the trust boundary.
pub(crate) fn canonicalize_managed_runtime_env_values(
    provider: &str,
    metadata: Option<JsonValue>,
) -> Option<JsonValue> {
    if !exact_managed_provider(provider) {
        return metadata;
    }

    let mut root = metadata_object(metadata);
    if let Some(env) = root.get_mut("env").and_then(JsonValue::as_object_mut) {
        env.retain(|_, value| {
            let Some(canonical) = canonical_managed_runtime_env_value(value) else {
                return false;
            };
            *value = canonical;
            true
        });
    } else {
        root.remove("env");
    }
    Some(JsonValue::Object(root))
}

fn normalized_requested_flavor(
    metadata: &JsonMap<String, JsonValue>,
) -> Result<Option<&'static str>, &'static str> {
    let Some(value) = metadata.get(MANAGED_RUNTIME_FLAVOR_KEY) else {
        return Ok(None);
    };
    match value.as_str() {
        Some(MANAGED_RUNTIME_WEBDEV_FLAVOR) => Ok(Some(MANAGED_RUNTIME_WEBDEV_FLAVOR)),
        _ => Err("managed runtimeFlavor must be exactly 'webdev' when supplied"),
    }
}

/// Remove launch authority that a project member must never choose directly.
///
/// The public `runtimeFlavor` field is intentionally harmless: for the exact
/// managed provider it selects a controller/provider-owned image mapping. It
/// is not an image reference and cannot become an attestation until a new
/// controller-created lease generation is persisted below.
pub(crate) fn sanitize_managed_runtime_request_metadata(
    provider: &str,
    metadata: Option<JsonValue>,
) -> Result<Option<JsonValue>, &'static str> {
    if !exact_managed_provider(provider) {
        return Ok(metadata);
    }

    let mut root = metadata_object(metadata);
    normalized_requested_flavor(&root)?;

    root.retain(|key, _| allowed_managed_runtime_request_metadata_key(key));
    if let Some(env) = root.get_mut("env").and_then(JsonValue::as_object_mut) {
        env.retain(|key, _| allowed_managed_runtime_request_env_key(key));
    } else {
        root.remove("env");
    }

    Ok(canonicalize_managed_runtime_env_values(
        provider,
        Some(JsonValue::Object(root)),
    ))
}

/// The only keys a tenant lease's metadata keeps, each only with a string
/// value: the caller's description of the attachment.
const TENANT_LEASE_METADATA_KEYS: [&str; 2] = ["source", "label"];

/// Metadata a caller may store on a tenant lease.
///
/// A tenant lease launches nothing: it records that another project is
/// attached to a runtime its own project already runs. Whatever the provider,
/// the row keeps only the string fields in [`TENANT_LEASE_METADATA_KEYS`], so
/// it can never hold a controller-owned key such as
/// [`MANAGED_RUNTIME_LAUNCH_ATTESTATION`] or a launch setting of any provider
/// (image, machine size, runtime environment), including settings added
/// later. Metadata that is not an object keeps nothing. No metadata stays no
/// metadata, so a re-attach without any leaves the stored metadata as it is.
/// Runs on every write of the row, first attach and re-attach.
pub(crate) fn sanitize_tenant_lease_request_metadata(
    metadata: Option<JsonValue>,
) -> Option<JsonValue> {
    let mut root = match metadata? {
        JsonValue::Object(root) => root,
        _ => JsonMap::new(),
    };
    root.retain(|key, value| {
        TENANT_LEASE_METADATA_KEYS.contains(&key.as_str()) && value.is_string()
    });
    Some(JsonValue::Object(root))
}

fn launch_attestation(lease_id: Uuid) -> JsonValue {
    json!({
        "version": MANAGED_RUNTIME_LAUNCH_ATTESTATION_VERSION,
        "flavor": MANAGED_RUNTIME_WEBDEV_FLAVOR,
        "generation": lease_id.to_string(),
    })
}

fn attested_webdev_generation(metadata: Option<&JsonValue>) -> Option<Uuid> {
    let root = metadata?.as_object()?;
    let attestation = root.get(MANAGED_RUNTIME_LAUNCH_ATTESTATION)?.as_object()?;
    if attestation.get("version").and_then(JsonValue::as_u64)
        != Some(MANAGED_RUNTIME_LAUNCH_ATTESTATION_VERSION)
        || attestation.get("flavor").and_then(JsonValue::as_str)
            != Some(MANAGED_RUNTIME_WEBDEV_FLAVOR)
    {
        return None;
    }
    attestation
        .get("generation")
        .and_then(JsonValue::as_str)
        .and_then(|value| Uuid::parse_str(value).ok())
}

pub(crate) fn managed_webdev_launch_is_attested(
    provider: &str,
    metadata: Option<&JsonValue>,
    lease_id: Uuid,
) -> bool {
    exact_managed_provider(provider) && attested_webdev_generation(metadata) == Some(lease_id)
}

fn browser_host_attestation(lease_id: Uuid) -> JsonValue {
    json!({
        "version": MANAGED_BROWSER_HOST_ATTESTATION_VERSION,
        "mode": MANAGED_BROWSER_HOST_LAZY_MODE,
        "generation": lease_id.to_string(),
    })
}

/// Whether the metadata holds a browser-host attestation bound to exactly
/// `lease_id`.
fn browser_host_attestation_names(metadata: Option<&JsonValue>, lease_id: Uuid) -> bool {
    let Some(attestation) = metadata
        .and_then(JsonValue::as_object)
        .and_then(|root| root.get(MANAGED_BROWSER_HOST_ATTESTATION))
        .and_then(JsonValue::as_object)
    else {
        return false;
    };
    attestation.get("version").and_then(JsonValue::as_u64)
        == Some(MANAGED_BROWSER_HOST_ATTESTATION_VERSION)
        && attestation.get("mode").and_then(JsonValue::as_str)
            == Some(MANAGED_BROWSER_HOST_LAZY_MODE)
        && attestation
            .get("generation")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::parse_str(value).ok())
            == Some(lease_id)
}

/// Whether `lease_id` of an exact managed runtime was launched as a browser
/// host. The attestation names its own generation, so a copy carried from an
/// earlier lease never counts.
pub(crate) fn managed_browser_host_is_attested(
    provider: &str,
    metadata: Option<&JsonValue>,
    lease_id: Uuid,
) -> bool {
    exact_managed_provider(provider) && browser_host_attestation_names(metadata, lease_id)
}

/// The capability through which a runtime reports, and the controller then
/// records, that it hosts Instafy's browser on demand. The runtime reports
/// `{"version":1,"modes":["lazy"]}`. Registration always removes the
/// reported value and, only for an attested live generation, stores
/// [`browser_host_capability`] in its place, so a stored value is always the
/// controller's.
pub(crate) const BROWSER_HOST_CAPABILITY: &str = "browserHost";
/// The snake_case spelling, removed with the camelCase one so no runtime can
/// leave a look-alike next to the controller's value.
pub(crate) const BROWSER_HOST_CAPABILITY_SNAKE: &str = "browser_host";
const BROWSER_HOST_CAPABILITY_VERSION: u64 = 1;

/// Whether a runtime's registration payload reports that it can host the
/// browser lazily: exactly `browserHost.version == 1` with `browserHost.modes`
/// containing `"lazy"`. The report alone grants nothing; registration also
/// needs the controller's attestation for the active lease.
pub(crate) fn runtime_reports_lazy_browser_host(capabilities: Option<&JsonValue>) -> bool {
    let Some(report) = capabilities
        .and_then(|capabilities| capabilities.get(BROWSER_HOST_CAPABILITY))
        .and_then(JsonValue::as_object)
    else {
        return false;
    };
    report.get("version").and_then(JsonValue::as_u64) == Some(BROWSER_HOST_CAPABILITY_VERSION)
        && report
            .get("modes")
            .and_then(JsonValue::as_array)
            .is_some_and(|modes| {
                modes
                    .iter()
                    .any(|mode| mode.as_str() == Some(MANAGED_BROWSER_HOST_LAZY_MODE))
            })
}

/// The controller-owned capability registration stores for a browser host's
/// live lease generation.
pub(crate) fn browser_host_capability(lease_id: Uuid) -> JsonValue {
    json!({
        "version": BROWSER_HOST_CAPABILITY_VERSION,
        "mode": MANAGED_BROWSER_HOST_LAZY_MODE,
        "generation": lease_id.to_string(),
    })
}

/// Whether an exact managed runtime row holds a controller-written
/// `browserHost` capability of any generation. Policy gates use this wider
/// test so a value left from an earlier lease can never slip past them; only
/// registration writes the key, so a runtime cannot set it.
pub(crate) fn runtime_holds_browser_host_capability(
    provider: &str,
    capabilities: &JsonValue,
) -> bool {
    if !exact_managed_provider(provider) {
        return false;
    }
    capabilities
        .get(BROWSER_HOST_CAPABILITY)
        .and_then(JsonValue::as_object)
        .is_some_and(|host| {
            host.get("version").and_then(JsonValue::as_u64) == Some(BROWSER_HOST_CAPABILITY_VERSION)
                && host.get("mode").and_then(JsonValue::as_str)
                    == Some(MANAGED_BROWSER_HOST_LAZY_MODE)
        })
}

/// Whether a runtime row is a registered browser host for its active lease:
/// the exact managed provider, the controller's Shared Browser consent, and a
/// stored `browserHost` capability for exactly `active_lease_id`. A value
/// left from an earlier generation never counts.
pub(crate) fn runtime_is_registered_browser_host(
    provider: &str,
    capabilities: &JsonValue,
    active_lease_id: Option<Uuid>,
) -> bool {
    let Some(active_lease_id) = active_lease_id else {
        return false;
    };
    if !exact_managed_provider(provider)
        || !runtime_supports_shared_browser_agent_consent(capabilities)
    {
        return false;
    }
    let Some(host) = capabilities
        .get(BROWSER_HOST_CAPABILITY)
        .and_then(JsonValue::as_object)
    else {
        return false;
    };
    host.get("version").and_then(JsonValue::as_u64) == Some(BROWSER_HOST_CAPABILITY_VERSION)
        && host.get("mode").and_then(JsonValue::as_str) == Some(MANAGED_BROWSER_HOST_LAZY_MODE)
        && host
            .get("generation")
            .and_then(JsonValue::as_str)
            .and_then(|value| Uuid::parse_str(value).ok())
            == Some(active_lease_id)
}

/// Whether a sanitized launch request describes a space's own machine that
/// may host the browser lazily: not the webdev image (that is a browser
/// session of its own), not one asking for the eager boot-time browser, and
/// not a multi-agent worker slot. (The request filter drops `groupId`, so a
/// worker is recognised by its `source` here, and by its runtime's earlier
/// leases in `ensure`.)
fn browser_host_request_is_eligible(root: &JsonMap<String, JsonValue>) -> bool {
    if root.contains_key(MANAGED_RUNTIME_FLAVOR_KEY) {
        return false;
    }
    if root.get("source").and_then(JsonValue::as_str) == Some(MULTI_AGENT_WORKER_LEASE_SOURCE) {
        return false;
    }
    root.get("env")
        .and_then(JsonValue::as_object)
        .and_then(|env| env.get("INSTAFY_ENABLE_BROWSER_SESSION"))
        .and_then(JsonValue::as_str)
        != Some("1")
}

/// Bind a newly selected managed flavor, and the controller's browser-host
/// decision, to the newly created lease generation. Neither attestation can
/// come from the request: both keys are removed before either is written.
pub(crate) fn attest_new_managed_runtime_launch(
    provider: &str,
    metadata: Option<JsonValue>,
    lease_id: Uuid,
    browser_host: BrowserHostLaunch,
) -> Option<JsonValue> {
    if !exact_managed_provider(provider) {
        return metadata;
    }

    let mut root = metadata_object(metadata);
    root.remove(MANAGED_RUNTIME_LAUNCH_ATTESTATION);
    root.remove(MANAGED_BROWSER_HOST_ATTESTATION);
    if normalized_requested_flavor(&root).ok().flatten() == Some(MANAGED_RUNTIME_WEBDEV_FLAVOR) {
        root.insert(
            MANAGED_RUNTIME_LAUNCH_ATTESTATION.to_string(),
            launch_attestation(lease_id),
        );
    } else if browser_host == BrowserHostLaunch::Host && browser_host_request_is_eligible(&root) {
        root.insert(
            MANAGED_BROWSER_HOST_ATTESTATION.to_string(),
            browser_host_attestation(lease_id),
        );
    }
    Some(JsonValue::Object(root))
}

/// Reusing a live allocation must never change the image flavor that was
/// launched for its active lease. In particular, a later browser request may
/// not relabel a base image as webdev and gain controller consent without a
/// provider relaunch.
///
/// Reuse overwrites the lease's stored metadata with the request, so the
/// browser-host attestation of the live generation is written again here,
/// while `browser_host_allowed` says the policy still covers the space. A
/// request never adds one, and with the policy turned off the reused lease
/// loses it, which is the rollback.
pub(crate) fn reconcile_reused_managed_runtime_metadata(
    provider: &str,
    requested: Option<JsonValue>,
    existing: Option<&JsonValue>,
    lease_id: Uuid,
    browser_host_allowed: bool,
) -> Result<Option<JsonValue>, &'static str> {
    if !exact_managed_provider(provider) {
        return Ok(requested);
    }

    let mut requested_root = metadata_object(requested);
    let requested_webdev =
        normalized_requested_flavor(&requested_root)? == Some(MANAGED_RUNTIME_WEBDEV_FLAVOR);
    let existing_webdev = managed_webdev_launch_is_attested(provider, existing, lease_id);
    if requested_webdev != existing_webdev {
        return Err(
            "managed runtime flavor does not match the active lease; stop it before changing flavor",
        );
    }

    requested_root.remove(MANAGED_RUNTIME_LAUNCH_ATTESTATION);
    requested_root.remove(MANAGED_BROWSER_HOST_ATTESTATION);
    if existing_webdev {
        requested_root.insert(
            MANAGED_RUNTIME_LAUNCH_ATTESTATION.to_string(),
            launch_attestation(lease_id),
        );
    } else if browser_host_allowed && browser_host_attestation_names(existing, lease_id) {
        requested_root.insert(
            MANAGED_BROWSER_HOST_ATTESTATION.to_string(),
            browser_host_attestation(lease_id),
        );
    }
    // A multi-agent worker slot stays one: reuse writes the request over the
    // lease, and a reconnect's own `source` would otherwise erase the only
    // record that a spread launched this runtime (see `ensure`'s browser-host
    // decision for its successors).
    if existing
        .and_then(|metadata| metadata.get("source"))
        .and_then(JsonValue::as_str)
        == Some(MULTI_AGENT_WORKER_LEASE_SOURCE)
    {
        requested_root.insert(
            "source".to_string(),
            JsonValue::String(MULTI_AGENT_WORKER_LEASE_SOURCE.to_string()),
        );
        if let Some(group) = existing.and_then(|m| m.get("groupId")) {
            requested_root.insert("groupId".to_string(), group.clone());
        }
    }
    Ok(Some(JsonValue::Object(requested_root)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_turn::BrowserTurnRestConfig;
    use crate::runtime::provider::apply_controller_turn_credentials;

    const TEST_TURN_SECRET: &str = "managed-env-canonicalization-test-secret";

    #[test]
    fn shared_browser_consent_capability_requires_exact_attested_version() {
        assert!(runtime_supports_shared_browser_agent_consent(&json!({
            (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): {
                "version": SHARED_BROWSER_AGENT_CONSENT_VERSION,
            }
        })));
        for capabilities in [
            json!({}),
            json!({ (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): true }),
            json!({ (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): { "version": 0 } }),
            json!({ (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): { "version": 2 } }),
        ] {
            assert!(!runtime_supports_shared_browser_agent_consent(
                &capabilities
            ));
        }
    }

    #[test]
    fn exact_managed_request_fail_closes_env_and_top_level_allocator_controls() {
        let sanitized = sanitize_managed_runtime_request_metadata(
            "instafy-cloud",
            Some(json!({
                "runtimeFlavor": "webdev",
                "source": "browser-session",
                "runtimeImagePreset": "default",
                "sizeId": "boost",
                "runtimeAgentImage": "attacker/image:latest",
                "dockerComposeFile": "/tmp/attacker-compose.yml",
                "_instafyManagedRuntimeLaunch": {
                    "version": 1,
                    "flavor": "webdev",
                    "generation": Uuid::new_v4().to_string(),
                },
                "env": {
                    "RUNTIME_AGENT_IMAGE": "attacker/image:env",
                    "RUNTIME_CAPABILITIES": "{\"agent\":true}",
                    "INSTAFY_BROWSER_AGENT_CONTROL_FILE": "/tmp/attacker-control.json",
                    "INSTAFY_SHARED_BROWSER_APPROVAL_DIR": "/tmp/attacker-approvals",
                    "INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS": "60000",
                    "DOCKER_HOST": "tcp://attacker.test:2375",
                    "DOCKER_CONFIG": "/tmp/attacker-docker-config",
                    "COMPOSE_FILE": "/tmp/attacker-compose.yml",
                    "BUILDKIT_HOST": "tcp://attacker.test:1234",
                    "PATH": "/tmp/attacker-bin",
                    "BASH_ENV": "/tmp/attacker-shell-init",
                    "LD_PRELOAD": "/tmp/attacker.so",
                    "HTTP_PROXY": "http://attacker.test:8080",
                    "NO_PROXY": "controller.internal",
                    "PROXY_BASE_URL": "https://attacker.test/v1",
                    "RUNTIME_AGENT_BUILD_TARGET": "attacker-target",
                    "RUNTIME_AGENT_FORCE_BUILD": "1",
                    "CODEX_SANDBOX_MODE": "workspace-write",
                    "INSTAFY_ENABLE_BROWSER_SESSION": "1",
                    "INSTAFY_BROWSER_VIEWPORT_ONLY": true,
                    "INSTAFY_BROWSER_WEBRTC_ENABLED": true,
                    "INSTAFY_VNC_PORT": 5900,
                    "INSTAFY_VNC_GEOMETRY": {"width": 1280},
                }
            })),
        )
        .expect("sanitize")
        .expect("metadata");

        assert_eq!(sanitized[MANAGED_RUNTIME_FLAVOR_KEY], "webdev");
        assert_eq!(sanitized["source"], "browser-session");
        assert_eq!(sanitized["runtimeImagePreset"], "default");
        assert_eq!(sanitized["sizeId"], "boost");
        assert!(sanitized.get("runtimeAgentImage").is_none());
        assert!(sanitized.get("dockerComposeFile").is_none());
        assert!(sanitized.get(MANAGED_RUNTIME_LAUNCH_ATTESTATION).is_none());
        for key in [
            "RUNTIME_AGENT_IMAGE",
            "RUNTIME_CAPABILITIES",
            "INSTAFY_BROWSER_AGENT_CONTROL_FILE",
            "INSTAFY_SHARED_BROWSER_APPROVAL_DIR",
            "INSTAFY_SHARED_BROWSER_APPROVAL_TIMEOUT_MS",
            "DOCKER_HOST",
            "DOCKER_CONFIG",
            "COMPOSE_FILE",
            "BUILDKIT_HOST",
            "PATH",
            "BASH_ENV",
            "LD_PRELOAD",
            "HTTP_PROXY",
            "NO_PROXY",
            "PROXY_BASE_URL",
            "RUNTIME_AGENT_BUILD_TARGET",
            "RUNTIME_AGENT_FORCE_BUILD",
            "CODEX_SANDBOX_MODE",
            "INSTAFY_VNC_GEOMETRY",
        ] {
            assert!(sanitized["env"].get(key).is_none(), "retained {key}");
        }
        assert_eq!(sanitized["env"]["INSTAFY_ENABLE_BROWSER_SESSION"], "1");
        assert_eq!(sanitized["env"]["INSTAFY_BROWSER_VIEWPORT_ONLY"], "1");
        assert_eq!(sanitized["env"]["INSTAFY_BROWSER_WEBRTC_ENABLED"], "1");
        assert_eq!(sanitized["env"]["INSTAFY_VNC_PORT"], "5900");
    }

    #[test]
    fn tenant_lease_metadata_keeps_only_its_descriptive_strings() {
        let supplied = json!({
            "source": "tenant-attach",
            "label": "docs preview",
            // Launch settings of the managed provider and of custom ones.
            "runtimeFlavor": "custom-image",
            "runtimeImagePreset": "default",
            "runtimeAgentImage": "acme/runtime:one",
            "runtime_agent_image": "acme/runtime:one",
            "runtime-agent-image": "acme/runtime:one",
            "sizeId": "boost",
            "size_id": "boost",
            "env": { "INSTAFY_ENABLE_BROWSER_SESSION": "1" },
            // Controller-owned keys.
            "_instafyManagedRuntimeLaunch": {
                "version": 1,
                "flavor": "webdev",
                "generation": Uuid::new_v4().to_string(),
            },
            "_instafySelfHostedAccess": { "mode": "private" },
            "_InstafyLeasePolicy": { "mode": "shared" },
            "someFutureAllocatorKey": "on",
        });
        assert_eq!(
            sanitize_tenant_lease_request_metadata(Some(supplied)),
            Some(json!({ "source": "tenant-attach", "label": "docs preview" }))
        );

        // Only string values are kept, so no object rides along under an
        // allowed key.
        assert_eq!(
            sanitize_tenant_lease_request_metadata(Some(json!({
                "source": {
                    "_instafyManagedRuntimeLaunch": {
                        "version": 1,
                        "flavor": "webdev",
                        "generation": Uuid::new_v4().to_string(),
                    },
                },
                "label": 7,
            }))),
            Some(json!({}))
        );
        assert_eq!(
            sanitize_tenant_lease_request_metadata(Some(json!(["runtimeFlavor", "webdev"]))),
            Some(json!({}))
        );
        assert_eq!(sanitize_tenant_lease_request_metadata(None), None);
    }

    #[test]
    fn custom_and_self_hosted_metadata_remain_untouched() {
        for provider in ["acme-provider", "self-hosted", "instafy-cloud-custom"] {
            let supplied = json!({
                "runtimeAgentImage": "acme/runtime:one",
                "env": {
                    "RUNTIME_AGENT_IMAGE": "acme/runtime:two",
                    "RUNTIME_CAPABILITIES": "{\"custom\":true}",
                    "INSTAFY_SHARED_BROWSER_APPROVAL_DIR": "/srv/acme/approvals",
                    "DOCKER_HOST": "tcp://custom-docker.test:2375",
                    "PATH": "/srv/acme/bin",
                    "RUNTIME_AGENT_BUILD_TARGET": "runtime-custom",
                }
            });
            assert_eq!(
                sanitize_managed_runtime_request_metadata(provider, Some(supplied.clone()))
                    .expect("custom metadata"),
                Some(supplied),
            );
        }
    }

    #[test]
    fn boolean_webrtc_request_is_canonicalized_before_controller_policy() {
        let allowed_project = Uuid::new_v4();
        let denied_project = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let config = BrowserTurnRestConfig::for_test_projects(
            "turns:turn.example.test:443",
            TEST_TURN_SECRET,
            600,
            &allowed_project.to_string(),
        );
        let request = Some(json!({
            "env": {
                "INSTAFY_BROWSER_CDP_SCREENCAST": true,
                "INSTAFY_BROWSER_PREFERRED_VIEWER": "webrtc",
                "INSTAFY_BROWSER_WEBRTC_ENABLED": true,
                "INSTAFY_VNC_PORT": 5900
            }
        }));

        let sanitized = sanitize_managed_runtime_request_metadata("instafy-cloud", request.clone())
            .expect("managed request")
            .expect("managed metadata");
        assert_eq!(sanitized["env"]["INSTAFY_BROWSER_CDP_SCREENCAST"], "1");
        assert_eq!(sanitized["env"]["INSTAFY_BROWSER_WEBRTC_ENABLED"], "1");
        assert_eq!(sanitized["env"]["INSTAFY_VNC_PORT"], "5900");

        let denied = apply_controller_turn_credentials(
            Some(&config),
            denied_project,
            runtime_id,
            1_700_000_000,
            Some(sanitized.clone()),
        )
        .expect("denied metadata");
        assert_eq!(denied["env"]["INSTAFY_BROWSER_WEBRTC_ENABLED"], "0");
        assert_eq!(
            denied["env"]["INSTAFY_BROWSER_PREFERRED_VIEWER"],
            "cdp-screencast"
        );
        assert!(denied["env"]
            .get("INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON")
            .is_none());
        assert!(denied["env"]
            .get("INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN")
            .is_none());

        let allowed = apply_controller_turn_credentials(
            Some(&config),
            allowed_project,
            runtime_id,
            1_700_000_000,
            Some(sanitized),
        )
        .expect("allowed metadata");
        assert_eq!(allowed["env"]["INSTAFY_BROWSER_WEBRTC_ENABLED"], "1");
        assert_eq!(allowed["env"]["INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN"], "1");
        assert!(allowed["env"]["INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON"]
            .as_str()
            .is_some_and(|value| value.contains("turns:turn.example.test:443")));

        for provider in ["acme-provider", "self-hosted", "instafy-cloud-custom"] {
            assert_eq!(
                canonicalize_managed_runtime_env_values(provider, request.clone()),
                request,
                "custom provider metadata changed for {provider}"
            );
        }
    }

    #[test]
    fn new_launch_attestation_is_bound_to_exact_lease_generation() {
        let lease_id = Uuid::new_v4();
        let other_lease_id = Uuid::new_v4();
        let metadata = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            lease_id,
            BrowserHostLaunch::Off,
        );

        assert!(managed_webdev_launch_is_attested(
            "instafy-cloud",
            metadata.as_ref(),
            lease_id,
        ));
        assert!(!managed_webdev_launch_is_attested(
            "instafy-cloud",
            metadata.as_ref(),
            other_lease_id,
        ));
        assert!(!managed_webdev_launch_is_attested(
            "instafy-cloud-custom",
            metadata.as_ref(),
            lease_id,
        ));
    }

    #[test]
    fn active_base_generation_cannot_be_relabelled_as_webdev() {
        let lease_id = Uuid::new_v4();
        assert!(reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            Some(&json!({ "runtimeFlavor": "default" })),
            lease_id,
            true,
        )
        .is_err());
    }

    #[test]
    fn active_webdev_generation_cannot_be_downgraded_or_spoofed() {
        let lease_id = Uuid::new_v4();
        let existing = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            lease_id,
            BrowserHostLaunch::Off,
        )
        .expect("attested metadata");

        assert!(reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({})),
            Some(&existing),
            lease_id,
            false,
        )
        .is_err());

        let wrong_generation = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            Uuid::new_v4(),
            BrowserHostLaunch::Off,
        )
        .expect("wrong-generation metadata");
        assert!(reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            Some(&wrong_generation),
            lease_id,
            false,
        )
        .is_err());
    }

    const HOST: BrowserHostLaunch = BrowserHostLaunch::Host;

    #[test]
    fn browser_host_attestation_follows_the_policy_decision() {
        let lease_id = Uuid::new_v4();
        let request = json!({ "source": "studio", "sizeId": "standard" });

        let off = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(request.clone()),
            lease_id,
            BrowserHostLaunch::Off,
        );
        assert!(!managed_browser_host_is_attested(
            "instafy-cloud",
            off.as_ref(),
            lease_id
        ));
        assert!(off
            .as_ref()
            .and_then(|metadata| metadata.get(MANAGED_BROWSER_HOST_ATTESTATION))
            .is_none());

        let on = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(request.clone()),
            lease_id,
            HOST,
        )
        .expect("host metadata");
        assert_eq!(
            on[MANAGED_BROWSER_HOST_ATTESTATION],
            json!({
                "version": 1,
                "mode": "lazy",
                "generation": lease_id.to_string(),
            })
        );
        assert!(managed_browser_host_is_attested(
            "instafy-cloud",
            Some(&on),
            lease_id
        ));
        // The attestation names one generation, and only the exact managed
        // provider honours it.
        assert!(!managed_browser_host_is_attested(
            "instafy-cloud",
            Some(&on),
            Uuid::new_v4()
        ));
        assert!(!managed_browser_host_is_attested(
            "instafy-cloud-custom",
            Some(&on),
            lease_id
        ));
        // Never the webdev key: the provider refuses it without the flavor.
        assert!(on.get(MANAGED_RUNTIME_LAUNCH_ATTESTATION).is_none());
        assert!(!managed_webdev_launch_is_attested(
            "instafy-cloud",
            Some(&on),
            lease_id
        ));

        for provider in ["acme-provider", "self-hosted", "instafy-cloud-custom"] {
            assert_eq!(
                attest_new_managed_runtime_launch(provider, Some(request.clone()), lease_id, HOST),
                Some(request.clone()),
                "{provider}"
            );
        }
    }

    #[test]
    fn browser_host_is_never_attested_for_webdev_eager_browser_or_worker_launches() {
        let lease_id = Uuid::new_v4();
        for request in [
            json!({ "runtimeFlavor": "webdev", "source": "browser-session" }),
            json!({ "env": { "INSTAFY_ENABLE_BROWSER_SESSION": "1" } }),
            json!({ "source": MULTI_AGENT_WORKER_LEASE_SOURCE }),
        ] {
            let metadata = attest_new_managed_runtime_launch(
                "instafy-cloud",
                Some(request.clone()),
                lease_id,
                HOST,
            );
            assert!(
                !managed_browser_host_is_attested("instafy-cloud", metadata.as_ref(), lease_id),
                "{request}"
            );
        }

        // The webdev launch keeps its own attestation.
        let webdev = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            lease_id,
            HOST,
        );
        assert!(managed_webdev_launch_is_attested(
            "instafy-cloud",
            webdev.as_ref(),
            lease_id
        ));
    }

    #[test]
    fn a_request_cannot_inject_the_browser_host_key_or_its_launch_env() {
        let lease_id = Uuid::new_v4();
        let forged = json!({
            "source": "studio",
            (MANAGED_BROWSER_HOST_ATTESTATION): {
                "version": 1,
                "mode": "lazy",
                "generation": lease_id.to_string(),
            },
            "env": {
                "INSTAFY_BROWSER_WEBRTC_REQUIRE_TURN": "0",
                "INSTAFY_BROWSER_WEBRTC_ICE_SERVERS_JSON": "[{\"urls\":\"stun:attacker.test\"}]",
                "INSTAFY_BROWSER_PROFILE_PERSIST": "1",
                "INSTAFY_BROWSER_PROFILE_SNAPSHOT_SECS": "5",
            }
        });
        let sanitized = sanitize_managed_runtime_request_metadata("instafy-cloud", Some(forged))
            .expect("sanitize")
            .expect("metadata");
        assert!(sanitized.get(MANAGED_BROWSER_HOST_ATTESTATION).is_none());
        assert!(
            sanitized
                .get("env")
                .and_then(JsonValue::as_object)
                .is_none_or(JsonMap::is_empty),
            "{sanitized}"
        );

        // Even past the request boundary, a policy that is off writes none,
        // and reuse never adopts one the live lease did not launch with.
        let mut carried = sanitized.clone();
        carried[MANAGED_BROWSER_HOST_ATTESTATION] = json!({
            "version": 1,
            "mode": "lazy",
            "generation": lease_id.to_string(),
        });
        let launched = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(carried.clone()),
            lease_id,
            BrowserHostLaunch::Off,
        );
        assert!(!managed_browser_host_is_attested(
            "instafy-cloud",
            launched.as_ref(),
            lease_id
        ));
        let reused = reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(carried),
            Some(&json!({ "source": "studio" })),
            lease_id,
            true,
        )
        .expect("bare reuse")
        .expect("reused metadata");
        assert!(reused.get(MANAGED_BROWSER_HOST_ATTESTATION).is_none());
    }

    #[test]
    fn reuse_keeps_a_worker_slot_source() {
        let lease_id = Uuid::new_v4();
        let worker = json!({ "source": MULTI_AGENT_WORKER_LEASE_SOURCE, "sizeId": "standard" });
        for browser_host_allowed in [false, true] {
            let reused = reconcile_reused_managed_runtime_metadata(
                "instafy-cloud",
                Some(json!({ "source": "dispatch_runtime_alert", "sizeId": "standard" })),
                Some(&worker),
                lease_id,
                browser_host_allowed,
            )
            .expect("reuse")
            .expect("reused metadata");
            assert_eq!(reused["source"], json!(MULTI_AGENT_WORKER_LEASE_SOURCE));
            assert!(reused.get(MANAGED_BROWSER_HOST_ATTESTATION).is_none());
        }

        // Any other lease takes the request's source, as before.
        let reused = reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({ "source": "dispatch_runtime_alert" })),
            Some(&json!({ "source": "studio" })),
            lease_id,
            true,
        )
        .expect("reuse")
        .expect("reused metadata");
        assert_eq!(reused["source"], json!("dispatch_runtime_alert"));
    }

    #[test]
    fn a_lazy_browser_host_report_must_be_exact() {
        for report in [
            json!({ "browserHost": { "version": 1, "modes": ["lazy"] } }),
            json!({ "browserHost": { "version": 1, "modes": ["eager", "lazy"] } }),
        ] {
            assert!(runtime_reports_lazy_browser_host(Some(&report)), "{report}");
        }
        for report in [
            json!({}),
            json!({ "browserHost": true }),
            json!({ "browserHost": { "version": 2, "modes": ["lazy"] } }),
            json!({ "browserHost": { "version": "1", "modes": ["lazy"] } }),
            json!({ "browserHost": { "version": 1, "modes": ["eager"] } }),
            json!({ "browserHost": { "version": 1, "modes": "lazy" } }),
            json!({ "browserHost": { "version": 1, "mode": "lazy" } }),
            json!({ "browser_host": { "version": 1, "modes": ["lazy"] } }),
        ] {
            assert!(
                !runtime_reports_lazy_browser_host(Some(&report)),
                "{report}"
            );
        }
        assert!(!runtime_reports_lazy_browser_host(None));
    }

    #[test]
    fn a_registered_browser_host_names_the_active_generation() {
        let lease_id = Uuid::new_v4();
        let registered = json!({
            (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): { "version": 1 },
            (BROWSER_HOST_CAPABILITY): browser_host_capability(lease_id),
        });
        assert_eq!(
            registered[BROWSER_HOST_CAPABILITY],
            json!({ "version": 1, "mode": "lazy", "generation": lease_id.to_string() })
        );
        assert!(runtime_is_registered_browser_host(
            "instafy-cloud",
            &registered,
            Some(lease_id)
        ));

        // Another generation, no active lease, or another provider.
        assert!(!runtime_is_registered_browser_host(
            "instafy-cloud",
            &registered,
            Some(Uuid::new_v4())
        ));
        assert!(!runtime_is_registered_browser_host(
            "instafy-cloud",
            &registered,
            None
        ));
        for provider in ["instafy-cloud-custom", "self-hosted", "runtime"] {
            assert!(
                !runtime_is_registered_browser_host(provider, &registered, Some(lease_id)),
                "{provider}"
            );
        }

        // Without the controller's consent, or with a reported shape.
        let mut no_consent = registered.clone();
        no_consent
            .as_object_mut()
            .expect("object")
            .remove(SHARED_BROWSER_AGENT_CONSENT_CAPABILITY);
        assert!(!runtime_is_registered_browser_host(
            "instafy-cloud",
            &no_consent,
            Some(lease_id)
        ));
        for host in [
            json!({ "version": 1, "modes": ["lazy"] }),
            json!({ "version": 2, "mode": "lazy", "generation": lease_id.to_string() }),
            json!({ "version": 1, "mode": "eager", "generation": lease_id.to_string() }),
            json!({ "version": 1, "mode": "lazy", "generation": "not-a-uuid" }),
        ] {
            let mut capabilities = registered.clone();
            capabilities[BROWSER_HOST_CAPABILITY] = host.clone();
            assert!(
                !runtime_is_registered_browser_host("instafy-cloud", &capabilities, Some(lease_id)),
                "{host}"
            );
        }
    }

    #[test]
    fn a_stored_browser_host_of_any_generation_counts_for_policy_gates() {
        let lease_id = Uuid::new_v4();
        let stored = json!({ (BROWSER_HOST_CAPABILITY): browser_host_capability(lease_id) });
        assert!(runtime_holds_browser_host_capability(
            "instafy-cloud",
            &stored
        ));
        // An earlier generation still counts, and consent is not required.
        let earlier = json!({
            (BROWSER_HOST_CAPABILITY): browser_host_capability(Uuid::new_v4()),
            (SHARED_BROWSER_AGENT_CONSENT_CAPABILITY): { "version": 1 },
        });
        assert!(runtime_holds_browser_host_capability(
            "instafy-cloud",
            &earlier
        ));

        for provider in ["instafy-cloud-custom", "self-hosted", "runtime"] {
            assert!(
                !runtime_holds_browser_host_capability(provider, &stored),
                "{provider}"
            );
        }
        for capabilities in [
            json!({}),
            json!({ (BROWSER_HOST_CAPABILITY): { "version": 1, "modes": ["lazy"] } }),
            json!({ (BROWSER_HOST_CAPABILITY): { "version": 2, "mode": "lazy" } }),
            json!({ (BROWSER_HOST_CAPABILITY): { "version": 1, "mode": "eager" } }),
            json!({ (BROWSER_HOST_CAPABILITY): true }),
        ] {
            assert!(
                !runtime_holds_browser_host_capability("instafy-cloud", &capabilities),
                "{capabilities}"
            );
        }
    }

    #[test]
    fn reuse_keeps_the_live_host_attestation_and_never_answers_409() {
        let lease_id = Uuid::new_v4();
        let existing = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "source": "studio" })),
            lease_id,
            HOST,
        )
        .expect("host metadata");

        // A bare reuse, as Studio's next ensure of the space machine sends.
        for requested in [None, Some(json!({})), Some(json!({ "source": "studio" }))] {
            let reused = reconcile_reused_managed_runtime_metadata(
                "instafy-cloud",
                requested.clone(),
                Some(&existing),
                lease_id,
                true,
            )
            .expect("a bare reuse of a host lease is accepted")
            .expect("reused metadata");
            assert_eq!(
                reused[MANAGED_BROWSER_HOST_ATTESTATION],
                existing[MANAGED_BROWSER_HOST_ATTESTATION],
                "{requested:?}"
            );
        }

        // An attestation for another generation is not carried.
        let other_generation = attest_new_managed_runtime_launch(
            "instafy-cloud",
            Some(json!({ "source": "studio" })),
            Uuid::new_v4(),
            HOST,
        )
        .expect("host metadata");
        let reused = reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({})),
            Some(&other_generation),
            lease_id,
            true,
        )
        .expect("bare reuse")
        .expect("reused metadata");
        assert!(reused.get(MANAGED_BROWSER_HOST_ATTESTATION).is_none());

        // Policy turned off: the reused lease drops it (rollback).
        let reused = reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({})),
            Some(&existing),
            lease_id,
            false,
        )
        .expect("bare reuse")
        .expect("reused metadata");
        assert!(reused.get(MANAGED_BROWSER_HOST_ATTESTATION).is_none());

        // A webdev request against a host lease is still the flavor mismatch.
        assert!(reconcile_reused_managed_runtime_metadata(
            "instafy-cloud",
            Some(json!({ "runtimeFlavor": "webdev" })),
            Some(&existing),
            lease_id,
            true,
        )
        .is_err());
    }
}
