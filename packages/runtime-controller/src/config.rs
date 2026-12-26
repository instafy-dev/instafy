use std::collections::HashMap;
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as BASE64URL;
use base64::Engine;
use serde::Deserialize;
use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use bb8::Pool;
use bb8_postgres::PostgresConnectionManager;
use rand::distributions::Alphanumeric;
use rand::Rng;
use tokio_postgres_rustls::MakeRustlsConnect;
use tracing::{info, warn};

use crate::credential_keys::{CredentialKeyRing, CredentialKeySlot};
use crate::jwks;
use crate::model_defaults::{
    default_managed_ai_model_id, default_managed_ai_model_label,
    DEFAULT_MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K, DEFAULT_MANAGED_AI_CHAT_REASONING_EFFORT,
    DEFAULT_MANAGED_AI_INPUT_USD_MICROS_PER_1K, DEFAULT_MANAGED_AI_OUTPUT_USD_MICROS_PER_1K,
    DEFAULT_MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH,
};

/// Supabase-managed Postgres endpoints (including the shared session pooler)
/// present certificate chains rooted in Supabase's own authority rather than
/// a public one, so the public web roots alone cannot verify them.
const SUPABASE_PROD_CA_2021: &str = include_str!("../certs/supabase-prod-ca-2021.pem");

pub type PgConnectionManager = PostgresConnectionManager<MakeRustlsConnect>;
pub type PgPool = Pool<PgConnectionManager>;

fn database_root_store() -> rustls::RootCertStore {
    let mut roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    for certificate in rustls_pemfile::certs(&mut SUPABASE_PROD_CA_2021.as_bytes()) {
        let certificate = certificate.expect("embedded Supabase CA certificate parses");
        roots
            .add(certificate)
            .expect("embedded Supabase CA certificate is a valid trust anchor");
    }
    roots
}

pub(crate) fn database_tls() -> MakeRustlsConnect {
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(database_root_store())
        .with_no_client_auth();
    MakeRustlsConnect::new(config)
}

/// How long an event stream takes its subscriber's project and conversation
/// access, once checked, as current. Every matching event used to take a pool
/// connection to recheck it, so a burst (a machine's stop publishes several at
/// once) queued every open stream behind the pool. A change that publishes
/// `project.access_changed` or `project.members_changed` takes effect at once;
/// any other revocation within this long.
pub(crate) const EVENT_ACCESS_RECHECK_AFTER: Duration = Duration::from_secs(5);

fn database_pool_size_from_values(
    configured_pool_size: Option<&str>,
    dev_mode: Option<&str>,
) -> u32 {
    let dev_mode_hint = dev_mode
        .map(str::to_lowercase)
        .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);

    configured_pool_size
        .and_then(|raw| raw.trim().parse::<u32>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(if dev_mode_hint { 12 } else { 4 })
}

/// A declined skill-mode ambient evaluation is free up to this many units
/// unless `MANAGED_AI_DECLINE_WAIVER_UNITS` says otherwise.
const DEFAULT_MANAGED_AI_DECLINE_WAIVER_UNITS: i32 = 2;

/// `MANAGED_AI_DECLINE_WAIVER_UNITS`: the units of a declined skill-mode
/// ambient evaluation that are not charged while it records no answer.
/// Unset, malformed or negative means the default.
fn managed_ai_decline_waiver_units(configured: Option<&str>) -> i32 {
    configured
        .and_then(|raw| raw.trim().parse::<i32>().ok())
        .filter(|value| *value >= 0)
        .unwrap_or(DEFAULT_MANAGED_AI_DECLINE_WAIVER_UNITS)
}

/// `MANAGED_AI_CHAT_REASONING_EFFORT`: the reasoning effort the controller
/// sends with a chat turn on the managed lane. Unset means the default
/// (`medium`). Empty or `off` sends none, so the runtime keeps its own `high`,
/// as for a turn on a person's own login or key. The runtime reads only
/// `minimal`, `low`, `medium` and `high`; any other value means the default.
fn managed_ai_chat_reasoning_effort(configured: Option<&str>) -> Option<String> {
    let Some(raw) = configured else {
        return Some(DEFAULT_MANAGED_AI_CHAT_REASONING_EFFORT.to_string());
    };
    let value = raw.trim().to_ascii_lowercase();
    match value.as_str() {
        "" | "off" => None,
        "minimal" | "low" | "medium" | "high" => Some(value),
        _ => {
            warn!(
                configured = raw,
                default = DEFAULT_MANAGED_AI_CHAT_REASONING_EFFORT,
                "MANAGED_AI_CHAT_REASONING_EFFORT is not minimal, low, medium, high or off; \
                 using the default"
            );
            Some(DEFAULT_MANAGED_AI_CHAT_REASONING_EFFORT.to_string())
        }
    }
}

/// The switch that lets managed (Instafy AI) jobs use the AI's own web search.
pub(crate) const MANAGED_AI_NATIVE_WEB_SEARCH_ENV: &str = "MANAGED_AI_NATIVE_WEB_SEARCH";

/// `MANAGED_AI_NATIVE_WEB_SEARCH`: unset or empty is off. A value that is not
/// a boolean stops the controller at startup, as the proxy's own switch
/// (`PROXY_MANAGED_NATIVE_WEB_SEARCH`) stops the proxy, so a typo never
/// leaves an operator believing search is on, or off.
fn managed_ai_native_web_search(configured: Option<&str>) -> anyhow::Result<bool> {
    let value = configured.unwrap_or_default().trim().to_ascii_lowercase();
    match value.as_str() {
        "" | "0" | "false" | "no" | "off" => Ok(false),
        "1" | "true" | "yes" | "on" => Ok(true),
        _ => anyhow::bail!(
            "{MANAGED_AI_NATIVE_WEB_SEARCH_ENV} must be a boolean (1/0, true/false, yes/no, on/off)"
        ),
    }
}

/// Which networks the controller reaches people's own machines on.
pub(crate) const SELF_HOSTED_ORIGIN_NETWORKS_ENV: &str = "SELF_HOSTED_ORIGIN_NETWORKS";

/// `SELF_HOSTED_ORIGIN_NETWORKS`: unset or empty reaches a person's own
/// machine only through its tunnel; `private` also reaches it at the address
/// it registered, for an operator whose own network it is on. Any other value
/// stops the controller at startup, so a typo never hides which one is on.
fn self_hosted_origin_private_networks(configured: Option<&str>) -> anyhow::Result<bool> {
    let value = configured.unwrap_or_default().trim().to_ascii_lowercase();
    match value.as_str() {
        "" => Ok(false),
        "private" => Ok(true),
        other => Err(anyhow::anyhow!(
            "{SELF_HOSTED_ORIGIN_NETWORKS_ENV} must be private or left unset, not '{other}'"
        )),
    }
}

/// `SUPABASE_JWKS_ON_DEMAND_INTERVAL_SECONDS`: how soon after a JWKS fetch a
/// request with an unknown key id may cause another. Anything under the floor
/// means the default: the interval is what keeps such requests from turning
/// into a stream of outbound fetches.
fn jwks_on_demand_interval_seconds(configured: Option<&str>) -> u64 {
    configured
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|value| *value >= 5)
        .unwrap_or(30)
}

#[derive(Clone)]
pub struct CredentialEncryptionKey([u8; 32]);

impl CredentialEncryptionKey {
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// The DEV_MODE fallback. The key is the digest itself: never a buffer
    /// filled with a constant and overwritten, which static analysis rightly
    /// cannot tell apart from a hard-coded key.
    fn derive_from_user_token_secret(user_token_secret: &str) -> Self {
        Self(
            Sha256::new()
                .chain_update(b"instafy:credential-encryption-key:v1:")
                .chain_update(user_token_secret.as_bytes())
                .finalize()
                .into(),
        )
    }

    #[cfg(test)]
    pub(crate) fn for_test(seed: &str) -> Self {
        Self::derive_from_user_token_secret(seed)
    }

    /// A fresh random key, for tests that must not depend on any fixed key.
    #[cfg(test)]
    pub(crate) fn random_for_test() -> Self {
        Self(rand::random())
    }

    /// Decode a configured key. The error never carries decoder detail, which
    /// would quote a byte and its offset from the value.
    fn from_base64(raw: &str) -> Option<Self> {
        let decoded = BASE64.decode(raw.trim().as_bytes()).ok()?;
        let key: [u8; 32] = decoded.try_into().ok()?;
        Some(Self(key))
    }
}

impl std::fmt::Debug for CredentialEncryptionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<redacted>")
    }
}

/// The value USER_TOKEN_SECRET falls back to when unset. It is published in
/// this repository, so it is acceptable only under DEV_MODE.
const DEV_USER_TOKEN_SECRET: &str = "dev-user-token-secret";

/// RFC 7518 section 3.2: an HS256 key must be at least as long as the hash
/// output, which also rules out short placeholders such as the one above.
const MIN_USER_TOKEN_SECRET_BYTES: usize = 32;

/// Resolve the HS256 secret that signs controller session tokens.
///
/// `authenticate_request` accepts any token that verifies against this secret
/// and returns a full user session for whatever `sub` it names; there is no
/// session table or revocation list behind it. A secret anyone can read
/// therefore lets anyone who can reach the controller act as any user.
/// Outside DEV_MODE the controller refuses to start instead of signing with a
/// missing, published or short secret. Messages never include the value.
fn resolve_user_token_secret(dev_mode: bool, configured: Option<&str>) -> anyhow::Result<String> {
    let configured = configured.map(str::trim).filter(|value| !value.is_empty());
    if dev_mode {
        return Ok(match configured {
            Some(secret) => secret.to_string(),
            None => {
                warn!(
                    "DEV_MODE: USER_TOKEN_SECRET is unset, so session tokens are signed with the \
                     published development value; anyone who can reach this controller can sign \
                     in as any user"
                );
                DEV_USER_TOKEN_SECRET.to_string()
            }
        });
    }
    match configured {
        None => anyhow::bail!(
            "USER_TOKEN_SECRET must be set outside DEV_MODE. It signs controller session tokens; \
             generate one with `openssl rand -hex 32`, or set DEV_MODE=1 for local development"
        ),
        Some(DEV_USER_TOKEN_SECRET) => anyhow::bail!(
            "USER_TOKEN_SECRET is the development value published in the Instafy source; anyone \
             could forge a session with it. Generate a new one with `openssl rand -hex 32`"
        ),
        Some(secret) if secret.len() < MIN_USER_TOKEN_SECRET_BYTES => anyhow::bail!(
            "USER_TOKEN_SECRET must be at least {MIN_USER_TOKEN_SECRET_BYTES} bytes outside \
             DEV_MODE. Generate one with `openssl rand -hex 32`"
        ),
        Some(secret) => Ok(secret.to_string()),
    }
}

/// Resolve the key that encrypts stored credentials, project secrets, OAuth
/// tokens, saved browser profiles and GitHub device-login sessions.
///
/// Earlier releases derived it from USER_TOKEN_SECRET whenever it was unset.
/// That couples two secrets with opposite lifecycles: the signing secret must
/// be rotatable at any time (the cost is a sign-in), while this key cannot
/// change without re-encrypting every stored row. Rotating the signing secret
/// would therefore silently make every stored credential unreadable, and so
/// would the first real USER_TOKEN_SECRET on a controller that ran without one.
/// Outside DEV_MODE the key must be configured explicitly.
fn resolve_credential_encryption_key(
    dev_mode: bool,
    configured: Option<&str>,
    user_token_secret: &str,
) -> anyhow::Result<CredentialEncryptionKey> {
    match configured.map(str::trim).filter(|value| !value.is_empty()) {
        Some(raw) => CredentialEncryptionKey::from_base64(raw).ok_or_else(|| {
            anyhow::anyhow!("CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key")
        }),
        None if dev_mode => Ok(CredentialEncryptionKey::derive_from_user_token_secret(
            user_token_secret,
        )),
        None => anyhow::bail!(
            "CREDENTIAL_ENCRYPTION_KEY must be set outside DEV_MODE to a base64-encoded 32-byte \
             key (`openssl rand -base64 32`). A controller that previously ran without it stored \
             credentials under a key derived from USER_TOKEN_SECRET; see the runtime-controller \
             README before choosing a value, or those credentials become unreadable"
        ),
    }
}

/// The warning to log on every boot while the key earlier releases derived
/// from the published development USER_TOKEN_SECRET is configured, given
/// where the ring holds it (see
/// [`CredentialKeyRing::published_development_key_slot`], which recognises it
/// by its one-way id; the controller does not know the key itself).
///
/// Anyone can compute that key, so rows under it are readable by anyone who
/// can read them at all: a service-role key, a database role, a backup or any
/// other SQL read path. It is still accepted, because refusing it would strand
/// those rows until they are re-encrypted. As the primary key it is expected
/// under DEV_MODE, which derives it when nothing else is configured.
fn published_development_key_warning(
    slot: Option<CredentialKeySlot>,
    dev_mode: bool,
) -> Option<&'static str> {
    match slot? {
        CredentialKeySlot::Primary if dev_mode => None,
        CredentialKeySlot::Primary => Some(
            "CREDENTIAL_ENCRYPTION_KEY is the key derived from the published development \
             USER_TOKEN_SECRET. Anyone who can read the encrypted rows, through any \
             service-role or SQL read path, can decrypt them; re-encrypt them under a \
             freshly generated key: set it as CREDENTIAL_ENCRYPTION_KEY, move this one to \
             CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS and run the credential re-encryption",
        ),
        CredentialKeySlot::Previous(_) => Some(
            "CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS lists the key derived from the published \
             development USER_TOKEN_SECRET. Rows under it stay readable to anyone who can \
             read them until the credential re-encryption moves them to the primary key; \
             remove it once the census reports none under it",
        ),
    }
}

/// Build the key ring from the primary key and
/// `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`: comma-separated base64 32-byte keys
/// that only decrypt, so rows sealed before a rotation stay readable until the
/// re-encryption pass moves them to the primary key. Empty entries are ignored;
/// every other entry must be a valid, distinct key that is not the primary.
/// Messages name entries by position and never include a value.
fn resolve_credential_key_ring(
    primary: CredentialEncryptionKey,
    configured_previous: Option<&str>,
) -> anyhow::Result<CredentialKeyRing> {
    let previous = configured_previous
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .enumerate()
        .map(|(index, entry)| {
            CredentialEncryptionKey::from_base64(entry).ok_or_else(|| {
                anyhow::anyhow!(
                    "CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS entry {} must be a base64-encoded \
                     32-byte key",
                    index + 1
                )
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    CredentialKeyRing::new(primary, previous)
        .map_err(|error| anyhow::anyhow!("CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: {error}"))
}

pub(crate) const DEFAULT_SERVICE_RUNTIME_USER_EMAIL: &str = "service-runtime@instafy.dev";

fn parse_project_id_list(variable: &str, raw: &str) -> anyhow::Result<Vec<Uuid>> {
    let mut project_ids = raw
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            Uuid::parse_str(value).map_err(|error| {
                anyhow::anyhow!("{variable} contains invalid UUID '{value}': {error}")
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    project_ids.sort_unstable();
    project_ids.dedup();
    Ok(project_ids)
}

fn parse_browser_profile_persist_project_ids(raw: &str) -> anyhow::Result<Vec<Uuid>> {
    parse_project_id_list("BROWSER_PROFILE_PERSIST_PROJECT_IDS", raw)
}

pub(crate) const HOSTED_BROWSER_HOST_ENV: &str = "HOSTED_BROWSER_HOST";
pub(crate) const HOSTED_BROWSER_HOST_PROJECT_IDS_ENV: &str = "HOSTED_BROWSER_HOST_PROJECT_IDS";

/// Which spaces' own managed machines are launched ready to host Instafy's
/// browser on demand (`HOSTED_BROWSER_HOST`).
///
/// `off` (the default) changes nothing. `projects` covers exactly the UUIDs in
/// `HOSTED_BROWSER_HOST_PROJECT_IDS`; `all` covers every space. A covered
/// space's next managed lease carries the controller-owned browser-host
/// attestation and launch settings, and the space also keeps its shared
/// browser sign-ins through the existing encrypted profile store. Turning the
/// policy off is the rollback: the next lease, or the next reuse of a live
/// one, carries no attestation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum HostedBrowserHostPolicy {
    #[default]
    Off,
    Projects(Vec<Uuid>),
    All,
}

impl HostedBrowserHostPolicy {
    pub(crate) fn from_values(
        mode: Option<&str>,
        project_ids: Option<&str>,
    ) -> anyhow::Result<Self> {
        let mode = mode.map(str::trim).unwrap_or_default().to_ascii_lowercase();
        match mode.as_str() {
            "" | "off" => Ok(Self::Off),
            "all" => Ok(Self::All),
            "projects" => {
                let project_ids = parse_project_id_list(
                    HOSTED_BROWSER_HOST_PROJECT_IDS_ENV,
                    project_ids.unwrap_or_default(),
                )?;
                anyhow::ensure!(
                    !project_ids.is_empty(),
                    "{HOSTED_BROWSER_HOST_ENV}=projects requires at least one UUID in \
                     {HOSTED_BROWSER_HOST_PROJECT_IDS_ENV}"
                );
                Ok(Self::Projects(project_ids))
            }
            other => Err(anyhow::anyhow!(
                "{HOSTED_BROWSER_HOST_ENV} must be off, projects or all, not '{other}'"
            )),
        }
    }

    fn from_env() -> anyhow::Result<Self> {
        Self::from_values(
            std::env::var(HOSTED_BROWSER_HOST_ENV).ok().as_deref(),
            std::env::var(HOSTED_BROWSER_HOST_PROJECT_IDS_ENV)
                .ok()
                .as_deref(),
        )
    }

    pub(crate) fn allows_project(&self, project_id: &Uuid) -> bool {
        match self {
            Self::Off => false,
            Self::Projects(project_ids) => project_ids.binary_search(project_id).is_ok(),
            Self::All => true,
        }
    }
}

/// Users asked for per page when the service runtime user is looked up in the
/// Supabase admin user list.
const ADMIN_USER_LOOKUP_PER_PAGE: usize = 200;
/// Pages that lookup reads before it gives up without a decision. With the
/// `filter` hint a lookup is normally one short page.
const ADMIN_USER_LOOKUP_MAX_PAGES: u32 = 50;

/// An email as the service runtime user lookups compare it: trimmed and
/// ASCII-lowercased, the way `SERVICE_RUNTIME_USER_EMAIL` is read.
fn normalized_admin_user_email(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

/// One page of `GET /auth/v1/admin/users`, checked against the service
/// runtime user's email.
#[derive(Debug, PartialEq, Eq)]
struct AdminUsersPage {
    /// How many users the page listed, matching or not. A page shorter than
    /// the page size asked for is the last one.
    listed: usize,
    /// The id of the listed user whose email is exactly the wanted one.
    matched: Option<Uuid>,
}

/// Find the user whose `email` equals `wanted` (already normalized) on one
/// page of the admin user list.
///
/// GoTrue's list endpoint ignores an `email` parameter, and its `filter`
/// parameter is a substring match that also searches the user-editable
/// `full_name`, so a listed user proves nothing by being listed. Only an
/// entry's own `email` counts. A page with no `users` array, an entry with
/// the wanted email but no valid id, or two different ids with that email
/// is an error, never a pick.
fn match_admin_users_page(payload: &JsonValue, wanted: &str) -> Result<AdminUsersPage, String> {
    if wanted.is_empty() {
        return Err("the service runtime email is empty".to_string());
    }
    let users = payload
        .get("users")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| "the admin user list response has no users array".to_string())?;
    let mut matched = None;
    for entry in users {
        let Some(email) = entry.get("email").and_then(JsonValue::as_str) else {
            continue;
        };
        if normalized_admin_user_email(email) != wanted {
            continue;
        }
        let id = entry
            .get("id")
            .and_then(JsonValue::as_str)
            .and_then(|raw| Uuid::parse_str(raw.trim()).ok())
            .ok_or_else(|| {
                "the admin user list names the service runtime email without a valid id".to_string()
            })?;
        match matched {
            None => matched = Some(id),
            Some(existing) if existing == id => {}
            Some(_) => {
                return Err("several admin users have the service runtime email".to_string());
            }
        }
    }
    Ok(AdminUsersPage {
        listed: users.len(),
        matched,
    })
}

/// What a lookup of the service runtime user in the admin user list decided.
#[derive(Debug, PartialEq, Eq)]
enum AdminUserLookup {
    /// Exactly one user has the email.
    Found(Uuid),
    /// The list was read to its end and no user has the email.
    NotFound,
    /// No decision: a page could not be read or was malformed, the email
    /// belongs to more than one user, or the list did not end within the
    /// page cap. Nobody may be adopted and nobody should be created.
    Unknown(String),
}

/// Page through the admin user list, `per_page` users at a time and at most
/// `max_pages` pages, for the one user whose email is exactly `wanted`.
/// `fetch_page` returns the parsed body of the given 1-based page.
fn find_admin_user_by_email(
    wanted: &str,
    per_page: usize,
    max_pages: u32,
    mut fetch_page: impl FnMut(u32) -> Result<JsonValue, String>,
) -> AdminUserLookup {
    if per_page == 0 {
        return AdminUserLookup::Unknown("the admin user page size is zero".to_string());
    }
    let mut found = None;
    for page in 1..=max_pages {
        let checked = fetch_page(page).and_then(|payload| match_admin_users_page(&payload, wanted));
        let checked = match checked {
            Ok(checked) => checked,
            Err(reason) => return AdminUserLookup::Unknown(reason),
        };
        if let Some(id) = checked.matched {
            match found {
                None => found = Some(id),
                // A signup between two pages shifts the list, so a user can
                // appear on two pages in a row.
                Some(existing) if existing == id => {}
                Some(_) => {
                    return AdminUserLookup::Unknown(
                        "several admin users have the service runtime email".to_string(),
                    );
                }
            }
        }
        if checked.listed < per_page {
            return found.map_or(AdminUserLookup::NotFound, AdminUserLookup::Found);
        }
    }
    AdminUserLookup::Unknown(format!(
        "the admin user list did not end within {max_pages} pages of {per_page} users"
    ))
}

/// The id a `POST /auth/v1/admin/users` response names, accepted only when the
/// response is a single user whose email is exactly `wanted`.
fn created_admin_user_id(payload: &JsonValue, wanted: &str) -> Option<Uuid> {
    if wanted.is_empty() {
        return None;
    }
    let user = payload.as_object()?;
    let email = user.get("email")?.as_str()?;
    if normalized_admin_user_email(email) != wanted {
        return None;
    }
    Uuid::parse_str(user.get("id")?.as_str()?.trim()).ok()
}

fn fetch_admin_users_page(
    client: &reqwest::blocking::Client,
    base: &str,
    service_role_key: &str,
    filter: &str,
    page: u32,
) -> Result<JsonValue, String> {
    let page = page.to_string();
    let per_page = ADMIN_USER_LOOKUP_PER_PAGE.to_string();
    let response = client
        .get(format!("{base}/auth/v1/admin/users"))
        .query(&[
            ("page", page.as_str()),
            ("per_page", per_page.as_str()),
            // Only narrows the list; match_admin_users_page decides.
            ("filter", filter),
        ])
        .header("apikey", service_role_key)
        .bearer_auth(service_role_key)
        .send()
        .map_err(|error| format!("the admin user list request failed: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the admin user list returned {status}"));
    }
    response
        .json::<JsonValue>()
        .map_err(|error| format!("the admin user list response is not JSON: {error}"))
}

fn generate_service_runtime_password() -> String {
    let suffix: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    format!("Instafy-{suffix}!")
}

/// Resolve the service runtime user through the Supabase admin API: the one
/// user whose email is exactly `email` (ignoring case and surrounding
/// spaces), or a user created with that email when the whole list shows none.
/// When the list cannot be read to a decision this returns `None` rather than
/// adopt or create anyone; callers then fall back to the database lookup.
pub(crate) fn ensure_service_runtime_user_id_via_supabase(
    supabase_project_url: &str,
    service_role_key: &str,
    email: &str,
    password_override: Option<&str>,
) -> Option<Uuid> {
    let base = supabase_project_url.trim().trim_end_matches('/');
    let wanted = normalized_admin_user_email(email);
    if base.is_empty() || service_role_key.trim().is_empty() || wanted.is_empty() {
        return None;
    }

    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            warn!(
                ?error,
                "failed to build Supabase admin client for service runtime user"
            );
            return None;
        }
    };

    let lookup = || {
        find_admin_user_by_email(
            &wanted,
            ADMIN_USER_LOOKUP_PER_PAGE,
            ADMIN_USER_LOOKUP_MAX_PAGES,
            |page| fetch_admin_users_page(&client, base, service_role_key, &wanted, page),
        )
    };

    match lookup() {
        AdminUserLookup::Found(id) => {
            info!(
                service_runtime_user_id = %id,
                "found the service runtime user by its exact email"
            );
            return Some(id);
        }
        AdminUserLookup::NotFound => {}
        AdminUserLookup::Unknown(reason) => {
            warn!(
                %reason,
                "could not look up the service runtime user by email via Supabase admin API; adopting and creating no user"
            );
            return None;
        }
    }

    let create_url = format!("{}/auth/v1/admin/users", base);
    let password = password_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string())
        .unwrap_or_else(generate_service_runtime_password);
    let create_payload = serde_json::json!({
        "email": wanted,
        "password": password,
        "email_confirm": true,
    });

    let created = client
        .post(&create_url)
        .header("apikey", service_role_key)
        .bearer_auth(service_role_key)
        .json(&create_payload)
        .send();

    match created {
        Ok(response) if response.status().is_success() => match response.json::<JsonValue>() {
            Ok(payload) => {
                let id = created_admin_user_id(&payload, &wanted);
                match id {
                    Some(id) => info!(
                        service_runtime_user_id = %id,
                        "created the service runtime user via Supabase admin API"
                    ),
                    None => warn!(
                        "Supabase admin user create response did not name a user with the service runtime email"
                    ),
                }
                id
            }
            Err(error) => {
                warn!(
                    ?error,
                    "failed to parse Supabase admin user create response"
                );
                None
            }
        },
        Ok(response) => {
            let status = response.status();
            let body = response.text().unwrap_or_default();
            if status == reqwest::StatusCode::UNPROCESSABLE_ENTITY && body.contains("email_exists")
            {
                // Most likely created since the first lookup. Only an exact
                // match is adopted; an email stored in a case the
                // case-sensitive `filter` misses stays unresolved here and is
                // left to the database lookup.
                match lookup() {
                    AdminUserLookup::Found(id) => {
                        info!(
                            service_runtime_user_id = %id,
                            "found the service runtime user by its exact email"
                        );
                        return Some(id);
                    }
                    AdminUserLookup::NotFound => warn!(
                        "Supabase admin API reports the service runtime email exists, but no listed user has it exactly"
                    ),
                    AdminUserLookup::Unknown(reason) => warn!(
                        %reason,
                        "could not look up the service runtime user by email via Supabase admin API; adopting no user"
                    ),
                }
            }

            warn!(
                %status,
                response_body = %body.trim().chars().take(240).collect::<String>(),
                "failed to create service runtime user via Supabase admin API"
            );
            None
        }
        Err(error) => {
            warn!(
                ?error,
                "failed to create service runtime user via Supabase admin API"
            );
            None
        }
    }
}

/// Fixed id the proxy leases for the managed ("Instafy AI") lane. It is not
/// a `user_credentials` row, and the `user_credentials_id_not_reserved` check
/// keeps any new or updated row from taking it: the internal credential-lease
/// route answers it from `AppConfig::managed_ai_openai_api_key` without any
/// user lookup, and `agent_jobs.credential_id` (a foreign key to
/// `user_credentials`) keeps `NULL` for managed jobs. The same string is a
/// constant in the proxy (`openai_proxy_server::proxy::MANAGED_AI_CREDENTIAL_ID`);
/// keep them equal.
pub const MANAGED_AI_CREDENTIAL_ID: &str = "4d414e41-4745-4441-8949-4e5354414659";

pub fn managed_ai_credential_id() -> Uuid {
    Uuid::from_u128(0x4d41_4e41_4745_4441_8949_4e53_5441_4659)
}

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub port: u16,
    pub database_url: String,
    pub database_pool_size: u32,
    /// How long an event stream's project and conversation access, once
    /// checked, holds for its next events ([`EVENT_ACCESS_RECHECK_AFTER`]).
    pub event_access_recheck_after: Duration,
    pub redis_url: Option<String>,
    pub redis_namespace: Option<String>,
    pub redis_events_channel: Option<String>,
    pub _supabase_project_url: String,
    /// Read once at startup, where the JWKS refresher takes its own copy.
    /// Requests never fetch from it: see [`jwks::SupabaseJwksCache`].
    pub supabase_jwks_url: jwks::SupabaseJwksUrl,
    pub supabase_jwks: jwks::SupabaseJwksCache,
    pub supabase_jwks_refresh_seconds: u64,
    /// Floor between a JWKS fetch and one a request with an unknown key id
    /// asks for.
    pub supabase_jwks_on_demand_interval_seconds: u64,
    pub supabase_jwks_refresh_enabled: bool,
    pub controller_internal_token: Option<String>,
    pub proxy_credential_lease_token: Option<String>,
    pub supabase_service_role_key: Option<String>,
    pub agent_token_ttl_seconds: i64,
    pub user_token_ttl_seconds: i64,
    pub user_token_secret: String,
    /// PEM encoded Ed25519 private key for origin access token signing.
    pub origin_token_private_key: Option<String>,
    /// PEM encoded Ed25519 public key that matches `origin_token_private_key`.
    pub origin_token_public_key: Option<String>,
    /// Optional key identifier advertised via JWKS.
    pub origin_token_key_id: Option<String>,
    /// Lifetime (seconds) for origin access tokens.
    pub origin_token_ttl_seconds: i64,
    pub lease_path: String,
    pub heartbeat_path: String,
    pub stop_path: String,
    pub proxy_signing_secret: Option<String>,
    pub proxy_base_url: Option<String>,
    pub proxy_token_ttl_seconds: i64,
    /// Seals stored secrets under `CREDENTIAL_ENCRYPTION_KEY` and also opens
    /// rows under `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`. `None` only in tests.
    pub credential_keys: Option<CredentialKeyRing>,
    /// Projects explicitly permitted to persist the shared hosted-browser
    /// profile. Empty by default: durable shared logins are a privacy-sensitive
    /// capability and must never be enabled from client-supplied metadata.
    pub browser_profile_persist_project_ids: Vec<Uuid>,
    /// Controller-owned interval forwarded to allowlisted runtimes. The client
    /// cannot override this value through runtime metadata.
    pub browser_profile_snapshot_secs: u64,
    /// Spaces whose own managed machine is launched ready to host Instafy's
    /// browser (`HOSTED_BROWSER_HOST`). Off by default.
    pub hosted_browser_host: HostedBrowserHostPolicy,
    pub git_remote_base_url: Option<String>,
    pub git_remote_public_base_url: Option<String>,
    pub git_shards: Vec<String>,
    pub hosted_origin_endpoint: Option<String>,
    /// Whether the controller may contact a person's own machine without its
    /// tunnel (`SELF_HOSTED_ORIGIN_NETWORKS=private`). Off by default.
    pub self_hosted_origin_private_networks: bool,
    /// `INSTAFY_AUTHOR_PSEUDONYM_KEYS`: versioned keys for the per-space
    /// author pseudonyms signed into users' workspace-write tokens. `None`
    /// (unset) mints no author claims, so origins keep their own identity.
    pub author_pseudonym_keys: Option<crate::author_identity::AuthorPseudonymKeyring>,
    #[allow(dead_code)] // Only the binary's browser routes read it; the lib has none.
    pub(crate) browser_turn_rest: Option<crate::browser_turn::BrowserTurnRestConfig>,
    pub sandbox_credit_seed_amount: i32,
    pub sandbox_credit_seed_limit: i32,
    pub billing_unit_label: String,
    pub billing_units_per_usd: i64,
    pub tunnel_credit_burn_amount: i32,
    pub tunnel_credit_burn_interval_seconds: i64,
    pub tunnel_credit_burn_lead_seconds: i64,
    pub hosted_runtime_credit_burn_amount: i32,
    pub hosted_runtime_credit_burn_interval_seconds: i64,
    pub managed_ai_enabled: bool,
    /// A running write job may save its working folder every two minutes
    /// through a `workspace.persist` grant, and a stop ends with the
    /// folder's own save (`WORKING_STATE_SAVES`, default `on`; `off`
    /// refuses the grant with `rolling_saves_off` and asks no stop for a
    /// save).
    pub working_state_saves: bool,
    /// A reply that ends with a question and its options keeps what Studio
    /// shows them as buttons from (`CHAT_CHOICE_BUTTONS`, default `on`; with
    /// `off` every app shows the reply's own text). See
    /// `crate::choice_question`.
    pub chat_choice_buttons: bool,
    pub managed_ai_label: String,
    pub managed_ai_credit_burn_amount: i32,
    pub managed_ai_daily_prompt_limit: i32,
    /// `decline_waiver_units` of a skill-mode ambient evaluation's platform
    /// job record (`MANAGED_AI_DECLINE_WAIVER_UNITS`, default 2).
    pub managed_ai_decline_waiver_units: i32,
    pub managed_ai_model_id: String,
    pub managed_ai_model_label: String,
    /// Reasoning effort a managed chat turn carries to the runtime as
    /// `CODEX_MANAGED_AI_REASONING_EFFORT` (`MANAGED_AI_CHAT_REASONING_EFFORT`,
    /// default `medium`). `None` sends none, and the runtime keeps its own
    /// `high`.
    pub managed_ai_chat_reasoning_effort: Option<String>,
    pub managed_ai_input_usd_micros_per_1k: i64,
    pub managed_ai_cached_input_usd_micros_per_1k: i64,
    pub managed_ai_output_usd_micros_per_1k: i64,
    /// What one web search Instafy AI runs costs, in USD micros
    /// (`MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH`, default 10,000: OpenAI's
    /// $10 per 1,000 searches). Each is charged this on top of its tokens, at
    /// the managed rates ([`crate::credits::calculate_managed_ai_web_search_charge`]).
    pub managed_ai_web_search_usd_micros_per_search: i64,
    pub managed_ai_startup_check: bool,
    /// `MANAGED_AI_NATIVE_WEB_SEARCH`, off by default: whether a managed
    /// (Instafy AI) job's proxy grant lets it use the AI's own web search, as
    /// a person's own ChatGPT login does (see
    /// [`crate::credentials::managed_job_allows_native_web_search`]), and
    /// whether the proxy's check before each search lets it run
    /// (`managed_web_search.rs`): off, the next search on every machine
    /// is refused, and the jobs running there go on without it. The proxy
    /// serves those searches only with its own `PROXY_MANAGED_NATIVE_WEB_SEARCH`
    /// on as well.
    pub managed_ai_native_web_search: bool,
    /// Controller-owned OpenAI API key for the managed lane. Proxies lease it
    /// through the internal credential-lease route under
    /// [`MANAGED_AI_CREDENTIAL_ID`], so a per-runtime proxy sidecar with no
    /// static credentials of its own can still serve managed turns. Unset
    /// keeps the static-proxy path: managed turns then need a proxy that
    /// holds its own `OPENAI_API_KEY` or `auth.json`, and `PROXY_PINNED_MODEL`
    /// to pin them to the managed model.
    pub managed_ai_openai_api_key: Option<String>,
    pub tunnel_broker_hook_secret: Option<String>,
    pub git_event_hook_secret: Option<String>,
    pub _controller_external_url: Option<String>,
    /// Canonical public Studio origin used for links that leave the app, such
    /// as invitation emails. This is validated at startup so invitation tokens
    /// are never accidentally placed in an unsupported or insecure URL.
    pub public_app_url: String,
    /// `PUBLIC_APP_URL_ALIASES`: the other origins this same Studio is opened
    /// at, such as a second domain or the desktop app's start page. A site
    /// from `instafy bind serve` lets only Studio, and the `parentOrigins` it
    /// names itself, frame it, so a Studio at an origin that is not listed
    /// shows an empty frame. Links never use one.
    pub public_app_url_aliases: Vec<String>,
    /// Private site previews. Off (every preview route answers 503) unless
    /// a preview domain is set.
    pub previews: PreviewSettings,
    pub workspace_root: Option<PathBuf>,
    pub strict_mode: bool,
    pub dev_isolation_mode: bool,
    pub dev_mode: bool,
    /// Who may let their agents use their own devices
    /// (`DEVICE_GRANTS_USER_IDS`): nobody by default.
    pub device_grants: DeviceGrantUsers,
    /// Who may send a turn that their own Claude Code carries out on their
    /// own computer (`CLAUDE_CODE_LANE_USER_IDS`, docs/Local-Engine-Turns.md):
    /// nobody by default.
    pub claude_code_lane: ClaudeCodeLaneUsers,
    pub runtime_idle_release_seconds: i64,
    /// Stop a healthy hosted runtime after this many seconds with no user
    /// activity and no leased job. Without this, an abandoned runtime bills
    /// credits until the org runs dry. 0 disables. Distinct from
    /// runtime_idle_release_seconds, which only releases job leases.
    pub runtime_idle_stop_seconds: i64,
    /// How long a hosted runtime in another space must have been idle before a
    /// space that is blocked by the org's runtime limit may reclaim its slot.
    /// 0 disables demand-driven reclaim and restores the plain refusal.
    pub runtime_limit_reclaim_idle_seconds: i64,
    /// Max organizations a single non-service user may own. Bounds open-signup
    /// abuse: every org auto-subscribes to Starter (daily credits + runtime
    /// slots), so unbounded org creation multiplies free compute. 0 disables.
    pub max_orgs_per_user: i64,
    /// Platform-wide ceiling on concurrently-active Instafy Cloud runtimes.
    /// Hosted runtimes run as containers on the controller box, so open signup
    /// without this can OOM the host. Checked before per-org limits at the
    /// runtime-allocation gate; over it, allocation is refused with a clean
    /// "at capacity". 0 disables (no global cap).
    pub max_active_hosted_runtimes_global: i64,
    pub auto_create_projects: bool,
    pub service_runtime_user_id: Option<Uuid>,
    pub dev_project_registry_path: Option<PathBuf>,
    pub runtime_providers: Vec<RuntimeProviderConfig>,
    pub self_hosted_tunnel_broker: Option<SelfHostedTunnelConfig>,
    pub stripe: Option<StripeConfig>,
    pub operator_console_org_id: Option<Uuid>,
    pub operator_console_allowed_user_ids: Vec<Uuid>,
    /// User ids granted the operator projection and triage updates on the
    /// bug-report routes only. Unlike `operator_console_allowed_user_ids`,
    /// this list grants nothing else (no OTA, desktop-update, telemetry or
    /// operator-admin access). Empty/unset means nobody holds the role.
    pub bug_reports_operator_user_ids: Vec<Uuid>,
    pub desktop_release_github_owner: Option<String>,
    pub desktop_release_github_repo: Option<String>,
    pub desktop_release_github_token: Option<String>,
    pub desktop_release_promote_workflow: String,
    pub cloudflare_api_token: Option<String>,
    pub cloudflare_zone_id: Option<String>,
    pub downloads_public_host: String,
    pub desktop_downloads_prefix: String,
    pub mobile_ota_downloads_prefix: String,
    pub web_push_vapid_public_key: Option<String>,
    pub web_push_vapid_private_key: Option<String>,
    pub web_push_vapid_subject: Option<String>,
    pub apns_key_id: Option<String>,
    pub apns_team_id: Option<String>,
    pub apns_bundle_id: Option<String>,
    pub apns_private_key: Option<String>,
    pub apns_use_sandbox: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProviderConfig {
    pub id: String,
    pub display_name: String,
    pub kind: String,
    #[serde(default)]
    pub owner_org_id: Option<Uuid>,
    #[serde(default)]
    pub allowed_org_ids: Vec<Uuid>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub auth_token: Option<String>,
    #[serde(default)]
    pub metadata: Option<JsonValue>,
}

/// Private site previews: where viewer hosts live and which ports they may
/// not reach. See `previews` for how they are served.
#[derive(Clone, Debug, Default)]
pub struct PreviewSettings {
    /// `PREVIEW_BASE_URL`: the viewer origin with scheme and port, for a
    /// local stack (`http://preview.localhost:8083`). Wins over the domain.
    pub base_url: Option<String>,
    /// `PREVIEW_DOMAIN`: viewers open `https://p-<label>--<id>.<domain>`.
    pub domain: Option<String>,
    /// `PREVIEW_DENY_PORTS`: more ports no preview may expose, on top of the
    /// built-in list. It never removes one.
    pub deny_ports: Vec<u16>,
    /// `PREVIEW_DENY_PORTS` entries that are not ports. Startup refuses any,
    /// so a typo never leaves a moved service exposed.
    pub invalid_deny_ports: Vec<String>,
    /// `TUNNEL_DOMAIN`, the same setting as the tunnel broker's: public tunnel
    /// hosts are this domain or names under it (see
    /// [`AppConfig::is_tunnel_host`]). The preview domain may equal it but must
    /// not sit above, below or next to it.
    pub tunnel_domain: Option<String>,
}

/// A domain setting (`PREVIEW_DOMAIN`, `TUNNEL_DOMAIN`) lowercased, without
/// a leading `*.` or surrounding dots, or `None` when it is not made of
/// letters, digits, dots and hyphens.
pub(crate) fn normalize_domain_setting(raw: &str) -> Option<String> {
    let domain = raw
        .trim()
        .trim_start_matches("*.")
        .trim_matches('.')
        .to_ascii_lowercase();
    let valid = !domain.is_empty()
        && domain
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'));
    valid.then_some(domain)
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host
            .trim_matches(|ch| ch == '[' || ch == ']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The local tunnel broker's default domain. `.test` never resolves on the
/// public internet, so it is recognised without any setting.
const LOCAL_TUNNEL_DOMAIN: &str = "rt.test";

/// Whether `host` is `domain` or a name under it.
fn host_is_within(host: &str, domain: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|rest| rest.len() > 1 && rest.ends_with('.'))
}

impl AppConfig {
    /// Every origin Studio is opened at, `public_app_url` first.
    pub fn studio_origins(&self) -> Vec<String> {
        std::iter::once(&self.public_app_url)
            .chain(&self.public_app_url_aliases)
            .cloned()
            .collect()
    }

    /// Whether `host` is a tunnel host: `TUNNEL_DOMAIN` or a name under it,
    /// or the local broker's `rt.test`. With `TUNNEL_DOMAIN` unset only local
    /// tunnels count, and a value that is unreadable or a public suffix (see
    /// [`PreviewSettings::usable_tunnel_domain`]) matches nothing.
    pub fn is_tunnel_host(&self, host: &str) -> bool {
        host_is_within(host, LOCAL_TUNNEL_DOMAIN) || self.is_configured_tunnel_host(host)
    }

    /// Whether `host` is a tunnel of the broker this controller is set up
    /// with. `rt.test` counts only where `TUNNEL_DOMAIN` names it, which says
    /// that the local broker is the one in use.
    pub fn is_configured_tunnel_host(&self, host: &str) -> bool {
        self.previews
            .usable_tunnel_domain()
            .is_some_and(|domain| host_is_within(host, &domain))
    }

    /// A startup warning when there is a tunnel broker but no usable
    /// `TUNNEL_DOMAIN`, so no person's own machine is contacted at all.
    pub fn own_machines_warning(&self) -> Option<&'static str> {
        (self.self_hosted_tunnel_broker.is_some()
            && self.previews.usable_tunnel_domain().is_none()
            && !self.self_hosted_origin_private_networks)
            .then_some(
                "there is no usable TUNNEL_DOMAIN, so people's own machines are not contacted, \
                 even through a tunnel; set it to the tunnel broker's domain",
            )
    }
}

impl PreviewSettings {
    /// `TUNNEL_DOMAIN` read the same way as `PREVIEW_DOMAIN` (lowercase, no
    /// leading `*.` or surrounding dots), or `None` when it is unset or
    /// unusable: unreadable, a single label, or a public suffix that is not a
    /// private one (`site`, `co.uk`), which would make every site under it a
    /// tunnel. A domain listed in the Public Suffix List's private section,
    /// as a user-content domain should be, stays usable.
    pub fn usable_tunnel_domain(&self) -> Option<String> {
        let domain = normalize_domain_setting(self.tunnel_domain.as_deref()?)?;
        let public_suffix = psl::suffix(domain.as_bytes()).is_some_and(|suffix| {
            suffix.as_bytes() == domain.as_bytes() && suffix.typ() != Some(psl::Type::Private)
        });
        (domain.contains('.') && !public_suffix).then_some(domain)
    }

    /// A startup warning when `TUNNEL_DOMAIN` is set but unusable, so public
    /// tunnels quietly losing Studio's browser view and speech has a cause in
    /// the log.
    pub fn tunnel_domain_warning(&self) -> Option<String> {
        let raw = self.tunnel_domain.as_deref()?;
        self.usable_tunnel_domain().is_none().then(|| {
            format!(
                "TUNNEL_DOMAIN ({raw}) is not a domain that can hold tunnels (it is \
                 unreadable, a single label or a public suffix), so only local rt.test \
                 tunnels are proxied; set it to the tunnel broker's domain"
            )
        })
    }

    pub(crate) fn from_values(
        base_url: Option<&str>,
        domain: Option<&str>,
        deny_ports: Option<&str>,
        tunnel_domain: Option<&str>,
    ) -> Self {
        let present = |value: Option<&str>| {
            value
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        };
        let mut ports = Vec::new();
        let mut invalid = Vec::new();
        for entry in deny_ports
            .unwrap_or_default()
            .split(|ch: char| ch == ',' || ch.is_whitespace())
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
        {
            match entry.parse::<u16>() {
                Ok(port) => ports.push(port),
                Err(_) => invalid.push(entry.to_string()),
            }
        }
        Self {
            base_url: present(base_url),
            domain: present(domain),
            deny_ports: ports,
            invalid_deny_ports: invalid,
            tunnel_domain: present(tunnel_domain),
        }
    }
}

/// The Studio dev server, and the name the desktop app opens it by. A browser
/// counts them as two origins.
const DEV_PUBLIC_APP_URL: &str = "http://localhost:5173";
const DEV_PUBLIC_APP_URL_ALIAS: &str = "http://127.0.0.1:5173";

fn normalize_public_app_url(configured: Option<&str>, dev_mode: bool) -> anyhow::Result<String> {
    let default = if dev_mode {
        DEV_PUBLIC_APP_URL
    } else {
        "https://instafy.dev"
    };
    let parsed = parse_app_origin("PUBLIC_APP_URL", configured.unwrap_or(default), dev_mode)?;
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// An origin Studio is opened at; `setting` is what the error names.
fn parse_app_origin(setting: &str, raw: &str, dev_mode: bool) -> anyhow::Result<reqwest::Url> {
    let parsed = reqwest::Url::parse(raw.trim())
        .map_err(|error| anyhow::anyhow!("{setting} must be an absolute URL: {error}"))?;

    if !matches!(parsed.scheme(), "http" | "https") {
        anyhow::bail!("{setting} must use http or https");
    }
    if parsed.host_str().is_none() {
        anyhow::bail!("{setting} must include a host");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        anyhow::bail!("{setting} must not include credentials");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        anyhow::bail!("{setting} must not include a query or fragment");
    }
    if parsed.path() != "/" && !parsed.path().is_empty() {
        anyhow::bail!("{setting} must be an origin without a path");
    }
    if parsed.scheme() == "http" && !dev_mode {
        anyhow::bail!("{setting} must use https outside development mode");
    }
    Ok(parsed)
}

/// `PUBLIC_APP_URL_ALIASES`: origins separated by commas or spaces. Each keeps
/// the rules of `PUBLIC_APP_URL` and two more, because all an alias does is let
/// a Studio frame the sites people make:
/// - its host is one exact name. A `*` would reach the site's
///   `frame-ancestors` header and let in every subdomain, users' own sites
///   under a tunnel domain among them;
/// - a loopback host has a port other than the default. `https://localhost`
///   is no address of Studio's: any app built on a web view can have it.
fn normalize_public_app_url_aliases(
    configured: Option<&str>,
    public_app_url: &str,
    dev_mode: bool,
) -> anyhow::Result<Vec<String>> {
    let default = if dev_mode && public_app_url == DEV_PUBLIC_APP_URL {
        DEV_PUBLIC_APP_URL_ALIAS
    } else {
        ""
    };
    let mut aliases = Vec::new();
    for (index, raw) in configured
        .unwrap_or(default)
        .split(|ch: char| ch == ',' || ch.is_whitespace())
        .filter(|raw| !raw.is_empty())
        .enumerate()
    {
        // Named by its place, so credentials in one never reach the log.
        let setting = format!("PUBLIC_APP_URL_ALIASES entry {}", index + 1);
        let parsed = parse_app_origin(&setting, raw, dev_mode)?;
        let host = parsed.host_str().unwrap_or_default();
        let exact = host.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        });
        if !exact {
            anyhow::bail!(
                "{setting} must name one exact host (letters, digits, hyphens and dots; no wildcard)"
            );
        }
        if is_loopback_host(host) && parsed.port().is_none() {
            anyhow::bail!(
                "{setting} must include a port other than the default on a loopback host: without \
                 one, any app on the device can have that address"
            );
        }
        let alias = parsed.as_str().trim_end_matches('/').to_string();
        if alias != public_app_url && !aliases.contains(&alias) {
            aliases.push(alias);
        }
    }
    Ok(aliases)
}

/// `WORKING_STATE_SAVES` and `CHAT_CHOICE_BUTTONS`: on unless set to `off` (or `0`, `false`,
/// `no`).
pub(crate) fn on_unless_switched_off(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|value| value.trim().to_ascii_lowercase())
            .as_deref(),
        Some("off" | "0" | "false" | "no")
    )
}

/// Who device grants are on for: nobody, everyone, or only the listed users.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum DeviceGrantUsers {
    #[default]
    Nobody,
    Everyone,
    Only(Vec<Uuid>),
}

impl DeviceGrantUsers {
    /// `DEVICE_GRANTS_USER_IDS`: unset or empty is nobody, `*` everyone, and
    /// anything else a comma-separated list of user ids. A malformed value is
    /// logged and means nobody: the switch that turns grants off must never
    /// keep the controller from starting.
    pub(crate) fn from_env_value(raw: Option<&str>) -> Self {
        Self::from_switch_value("DEVICE_GRANTS_USER_IDS", "device grants", raw)
    }

    /// A switch named `variable` that turns `feature` on for users, read as
    /// [`Self::from_env_value`] says.
    fn from_switch_value(variable: &str, feature: &str, raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or_default() {
            "" => Self::Nobody,
            "*" => Self::Everyone,
            ids => match ids
                .split(',')
                .map(|id| Uuid::parse_str(id.trim()))
                .collect()
            {
                Ok(ids) => Self::Only(ids),
                Err(_) => {
                    tracing::error!(
                        "{variable} must be * or a comma-separated list of user ids; \
                         {feature} are off for everyone"
                    );
                    Self::Nobody
                }
            },
        }
    }

    /// Whether device grants are on for anyone: the switch for the rules that
    /// hold whoever the caller is.
    pub fn on(&self) -> bool {
        *self != Self::Nobody
    }

    /// Whether device grants are on for `user_id`.
    pub fn allow(&self, user_id: Uuid) -> bool {
        match self {
            Self::Nobody => false,
            Self::Everyone => true,
            Self::Only(user_ids) => user_ids.contains(&user_id),
        }
    }
}

/// The longest message, in characters (Unicode scalar values), that one
/// local-engine turn carries: the dispatch gate refuses a longer one, and
/// runtime-agent checks the same limit before it starts `claude`
/// (docs/Local-Engine-Turns.md 2.2 G5 and 3.9).
pub const CLAUDE_CODE_LANE_MAX_PROMPT_CHARS: usize = 100_000;

/// Who local-engine turns are on for (docs/Local-Engine-Turns.md 2.11):
/// nobody, everyone, or only the listed users, as for device grants.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ClaudeCodeLaneUsers(pub DeviceGrantUsers);

impl ClaudeCodeLaneUsers {
    /// `CLAUDE_CODE_LANE_USER_IDS`, read exactly as `DEVICE_GRANTS_USER_IDS`
    /// is ([`DeviceGrantUsers::from_env_value`]): unset or empty is nobody,
    /// `*` everyone, anything else a comma-separated list of user ids, and a
    /// malformed value is logged and means nobody.
    pub(crate) fn from_env_value(raw: Option<&str>) -> Self {
        Self(DeviceGrantUsers::from_switch_value(
            "CLAUDE_CODE_LANE_USER_IDS",
            "local-engine turns",
            raw,
        ))
    }

    /// Whether local-engine turns are on for `user_id`.
    pub fn allow(&self, user_id: Uuid) -> bool {
        self.0.allow(user_id)
    }
}

impl AppConfig {
    pub fn from_env() -> anyhow::Result<Self> {
        fn read_first_env(vars: &[&str]) -> Option<String> {
            vars.iter().find_map(|name| {
                std::env::var(name)
                    .ok()
                    .map(|raw| raw.trim().to_string())
                    .filter(|value| !value.is_empty())
            })
        }

        fn read_first_env_b64(vars: &[&str]) -> anyhow::Result<Option<String>> {
            for name in vars {
                let raw = match std::env::var(name) {
                    Ok(value) => value,
                    Err(_) => continue,
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }

                let decoded = BASE64
                    .decode(trimmed.as_bytes())
                    .map_err(|error| anyhow::anyhow!("{name} must be valid base64: {error}"))?;
                let decoded = String::from_utf8(decoded)
                    .map_err(|error| anyhow::anyhow!("{name} must decode to UTF-8: {error}"))?;
                let decoded = decoded.trim().to_string();
                if !decoded.is_empty() {
                    return Ok(Some(decoded));
                }
            }

            Ok(None)
        }

        fn parse_jwt_role(token: &str) -> Option<String> {
            let mut parts = token.split('.');
            let _header = parts.next()?;
            let payload = parts.next()?;
            if payload.trim().is_empty() {
                return None;
            }
            let decoded = BASE64URL.decode(payload.as_bytes()).ok()?;
            let json: JsonValue = serde_json::from_slice(&decoded).ok()?;
            json.get("role")
                .and_then(JsonValue::as_str)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        }

        fn parse_uuid_list(raw: &str) -> Vec<Uuid> {
            raw.split(',')
                .filter_map(|value| Uuid::parse_str(value.trim()).ok())
                .collect()
        }

        // Parse controller-only TURN secrets before any network-dependent
        // startup work so partial or unsafe configuration fails immediately.
        let browser_turn_rest = crate::browser_turn::BrowserTurnRestConfig::from_env()?;
        let self_hosted_origin_private_networks = self_hosted_origin_private_networks(
            std::env::var(SELF_HOSTED_ORIGIN_NETWORKS_ENV)
                .ok()
                .as_deref(),
        )?;

        let dev_mode = std::env::var("DEV_MODE")
            .ok()
            .map(|value| value.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);
        // The session signing secret and the credential encryption key are
        // checked here, before any network IO, for the same reason: a
        // controller running on a published or missing value must not start.
        let user_token_secret = resolve_user_token_secret(
            dev_mode,
            std::env::var("USER_TOKEN_SECRET").ok().as_deref(),
        )?;
        let credential_encryption_key = resolve_credential_encryption_key(
            dev_mode,
            std::env::var("CREDENTIAL_ENCRYPTION_KEY").ok().as_deref(),
            &user_token_secret,
        )?;
        let credential_keys = resolve_credential_key_ring(
            credential_encryption_key,
            std::env::var("CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS")
                .ok()
                .as_deref(),
        )?;
        if !credential_keys.previous().is_empty() {
            info!(
                previous_keys = credential_keys.previous().len(),
                "credential encryption previous keys configured for decryption only"
            );
        }
        if let Some(warning) = published_development_key_warning(
            credential_keys.published_development_key_slot(),
            dev_mode,
        ) {
            warn!("{warning}");
        }
        // Checked with the other secrets, before any network IO: a malformed
        // keyring (including one that is not UTF-8) refuses to start, a
        // missing one only warns.
        let author_pseudonym_keys = crate::author_identity::resolve_author_pseudonym_keys_env(
            std::env::var(crate::author_identity::AUTHOR_PSEUDONYM_KEYS_ENV),
        )?;

        let port = std::env::var("PORT")
            .ok()
            .and_then(|raw| raw.parse::<u16>().ok())
            .unwrap_or(8788);
        let database_url = std::env::var("DATABASE_URL")
            .map_err(|_| anyhow::anyhow!("DATABASE_URL must be set"))?;
        // Playwright/local dev runs can fan out many concurrent controller requests. If callers
        // don't explicitly size the pool, default to a slightly larger pool in dev mode to avoid
        // bb8 timeouts during e2e runs.
        let configured_database_pool_size = std::env::var("DATABASE_POOL_SIZE").ok();
        let dev_mode_hint = std::env::var("DEV_MODE").ok();
        let database_pool_size = database_pool_size_from_values(
            configured_database_pool_size.as_deref(),
            dev_mode_hint.as_deref(),
        );
        let redis_url = std::env::var("REDIS_URL")
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());
        let redis_namespace = std::env::var("REDIS_NAMESPACE")
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());
        let redis_events_channel = std::env::var("REDIS_EVENTS_CHANNEL")
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());
        let (redis_namespace, redis_events_channel) = if redis_url.is_some() {
            let namespace = redis_namespace.unwrap_or_else(|| "instafy".to_string());
            let channel =
                redis_events_channel.unwrap_or_else(|| format!("{namespace}:controller:events"));
            (Some(namespace), Some(channel))
        } else {
            (None, None)
        };
        let supabase_project_url = std::env::var("SUPABASE_PROJECT_URL")
            .or_else(|_| std::env::var("SUPABASE_URL"))
            .or_else(|_| std::env::var("VITE_SUPABASE_URL"))
            .or_else(|_| std::env::var("NEXT_PUBLIC_SUPABASE_URL"))
            .map_err(|_| {
                anyhow::anyhow!(
                    "SUPABASE_PROJECT_URL must be set (or SUPABASE_URL / VITE_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_URL)"
                )
            })?;
        let supabase_project_url = supabase_project_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        // Every JWKS fetch, at startup and on refresh, goes to this validated
        // URL: the key set it serves decides which access tokens are accepted.
        let supabase_jwks_url = jwks::SupabaseJwksUrl::resolve(
            &supabase_project_url,
            std::env::var("SUPABASE_JWKS_URL").ok().as_deref(),
            jwks::JwksUrlPolicy {
                dev_mode,
                allow_other_host: std::env::var("SUPABASE_JWKS_URL_ALLOW_OTHER_HOST")
                    .ok()
                    .map(|value| value.trim().to_lowercase())
                    .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on")),
            },
        )?;
        let shared_hmac_secret = std::env::var("SUPABASE_JWT_SECRET")
            .or_else(|_| std::env::var("JWT_SECRET"))
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());

        let (supabase_jwks, supabase_jwks_refresh_enabled) = match thread::spawn({
            let url = supabase_jwks_url.clone();
            move || jwks::SupabaseJwks::load(&url)
        })
        .join()
        {
            Ok(Ok(value)) => (value, true),
            Ok(Err(error)) => {
                if let Some(secret) = shared_hmac_secret.clone() {
                    warn!(
                        %error,
                        jwks_url = %supabase_jwks_url,
                        "initial Supabase JWKS load failed; falling back to HS256 shared secret and RETRYING (see https://github.com/supabase/cli/issues/4098)"
                    );
                    // Refresh stays ENABLED. Returning false here latched the
                    // process into HS256 for its whole lifetime: both recovery
                    // paths (the refresher's periodic fetch and the fetch an
                    // unknown key id asks it for) exist only when this flag
                    // spawns the refresher in main.rs, and nothing ever set it
                    // back. A transient fetch failure
                    // at boot therefore became permanent, and stayed invisible
                    // until the project rotated to asymmetric signing keys --
                    // at which point every token failed and the outage was
                    // 16 hours rather than the <=5 minutes one refresh cycle
                    // would have cost (2026-08-11).
                    (jwks::SupabaseJwks::from_hmac_secret(&secret), true)
                } else {
                    return Err(error.context(
                        "failed to load Supabase JWKS and no SUPABASE_JWT_SECRET / JWT_SECRET fallback provided",
                    ));
                }
            }
            Err(panic) => {
                if let Some(secret) = shared_hmac_secret.clone() {
                    warn!(
                        ?panic,
                        jwks_url = %supabase_jwks_url,
                        "JWKS loader panicked; falling back to HS256 shared secret and RETRYING (see https://github.com/supabase/cli/issues/4098)"
                    );
                    // Enabled for the same reason as the arm above: a fallback
                    // must be temporary, never a latch.
                    (jwks::SupabaseJwks::from_hmac_secret(&secret), true)
                } else {
                    return Err(anyhow::anyhow!(
                        "failed to load Supabase JWKS: loader thread panicked"
                    ));
                }
            }
        };
        let supabase_jwks_refresh_seconds = std::env::var("SUPABASE_JWKS_REFRESH_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            .filter(|value| *value >= 30)
            .unwrap_or(300);
        let supabase_jwks_on_demand_interval_seconds = jwks_on_demand_interval_seconds(
            std::env::var("SUPABASE_JWKS_ON_DEMAND_INTERVAL_SECONDS")
                .ok()
                .as_deref(),
        );
        let controller_internal_token = std::env::var("CONTROLLER_INTERNAL_TOKEN")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let proxy_credential_lease_token = std::env::var("PROXY_CREDENTIAL_LEASE_TOKEN")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let supabase_service_role_key = std::env::var("SUPABASE_SERVICE_ROLE_KEY")
            .or_else(|_| std::env::var("SERVICE_ROLE_KEY"))
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if let Some(token) = supabase_service_role_key.as_deref() {
            if let Some(role) = parse_jwt_role(token) {
                if role == "anon" {
                    return Err(anyhow::anyhow!(
                        "SUPABASE_SERVICE_ROLE_KEY appears to be an anon key; use the service_role key instead"
                    ));
                }
            }
        }
        let agent_token_ttl_seconds = std::env::var("AGENT_TOKEN_TTL_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|ttl| *ttl > 0)
            .unwrap_or(3600);
        let user_token_ttl_seconds = std::env::var("USER_TOKEN_TTL_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|ttl| *ttl > 0)
            .unwrap_or(900);
        let origin_token_private_key = read_first_env_b64(&["RUNTIME_SIGNING_PRIVATE_KEY_B64"])?
            .or_else(|| read_first_env(&["RUNTIME_SIGNING_PRIVATE_KEY"]));
        let origin_token_public_key = read_first_env_b64(&["RUNTIME_SIGNING_PUBLIC_KEY_B64"])?
            .or_else(|| read_first_env(&["RUNTIME_SIGNING_PUBLIC_KEY"]));
        let origin_token_key_id = read_first_env(&["RUNTIME_SIGNING_KEY_ID"]);

        let origin_token_ttl_seconds = std::env::var("RUNTIME_SIGNING_TOKEN_TTL_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .unwrap_or(300);

        let lease_path = std::env::var("RUNTIME_LEASE_PATH")
            .ok()
            .unwrap_or_else(|| "/agent/lease".to_string());
        let heartbeat_path = std::env::var("RUNTIME_HEARTBEAT_PATH")
            .ok()
            .unwrap_or_else(|| "/agent/heartbeat".to_string());
        let stop_path = std::env::var("RUNTIME_STOP_PATH")
            .ok()
            .unwrap_or_else(|| "/runtime/stop".to_string());

        let proxy_signing_secret = std::env::var("PROXY_SIGNING_SECRET")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let operator_console_org_id = std::env::var("OPERATOR_CONSOLE_ORG_ID")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(|value| Uuid::parse_str(&value))
            .transpose()
            .map_err(|error| {
                anyhow::anyhow!("OPERATOR_CONSOLE_ORG_ID must be a valid UUID: {error}")
            })?;
        let operator_console_allowed_user_ids = std::env::var("OPERATOR_CONSOLE_ALLOWED_USER_IDS")
            .ok()
            .map(|value| parse_uuid_list(&value))
            .unwrap_or_default();
        let bug_reports_operator_user_ids = std::env::var("BUG_REPORTS_OPERATOR_USER_IDS")
            .ok()
            .map(|value| parse_uuid_list(&value))
            .unwrap_or_default();
        let device_grants = DeviceGrantUsers::from_env_value(
            std::env::var("DEVICE_GRANTS_USER_IDS").ok().as_deref(),
        );
        let claude_code_lane = ClaudeCodeLaneUsers::from_env_value(
            std::env::var("CLAUDE_CODE_LANE_USER_IDS").ok().as_deref(),
        );
        let desktop_release_github_owner = read_first_env(&["DESKTOP_RELEASE_GITHUB_OWNER"]);
        let desktop_release_github_repo = read_first_env(&["DESKTOP_RELEASE_GITHUB_REPO"]);
        let desktop_release_github_token = read_first_env(&["DESKTOP_RELEASE_GITHUB_TOKEN"]);
        let desktop_release_promote_workflow =
            read_first_env(&["DESKTOP_RELEASE_PROMOTE_WORKFLOW"])
                .unwrap_or_else(|| "desktop-promote.yml".to_string());
        let cloudflare_api_token = read_first_env(&["CLOUDFLARE_API_TOKEN"]);
        let cloudflare_zone_id = read_first_env(&["CLOUDFLARE_ZONE_ID"]);
        let downloads_public_host = read_first_env(&["DOWNLOADS_PUBLIC_HOST"])
            .unwrap_or_else(|| "downloads.instafy.dev".to_string());
        let desktop_downloads_prefix = read_first_env(&["DESKTOP_DOWNLOADS_PREFIX"])
            .unwrap_or_else(|| "desktop-app".to_string());
        let mobile_ota_downloads_prefix = read_first_env(&["MOBILE_OTA_DOWNLOADS_PREFIX"])
            .unwrap_or_else(|| "mobile".to_string());
        let proxy_base_url = std::env::var("PROXY_BASE_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let proxy_token_ttl_seconds = std::env::var("PROXY_TOKEN_TTL_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|ttl| *ttl > 0)
            .unwrap_or(1800);

        let browser_profile_persist_project_ids =
            std::env::var("BROWSER_PROFILE_PERSIST_PROJECT_IDS")
                .ok()
                .map(|raw| parse_browser_profile_persist_project_ids(&raw))
                .transpose()?
                .unwrap_or_default();
        let browser_profile_snapshot_secs = match std::env::var("BROWSER_PROFILE_SNAPSHOT_SECS") {
            Ok(raw) if !raw.trim().is_empty() => {
                let value = raw.trim().parse::<u64>().map_err(|error| {
                    anyhow::anyhow!(
                        "BROWSER_PROFILE_SNAPSHOT_SECS must be an integer from 5 to 3600: {error}"
                    )
                })?;
                anyhow::ensure!(
                    (5..=3600).contains(&value),
                    "BROWSER_PROFILE_SNAPSHOT_SECS must be between 5 and 3600"
                );
                value
            }
            _ => 30,
        };
        let hosted_browser_host = HostedBrowserHostPolicy::from_env()?;

        let git_remote_base_url = read_first_env(&["GIT_REMOTE_BASE_URL"])
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());

        // Base advertised to runtimes outside the cluster network (Desktop/CLI);
        // falls back to GIT_REMOTE_BASE_URL when unset.
        let git_remote_public_base_url = read_first_env(&["GIT_REMOTE_PUBLIC_BASE_URL"])
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());

        let git_shards = read_first_env(&["GIT_SHARDS"])
            .map(|raw| {
                raw.split(',')
                    .map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty())
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();

        let hosted_origin_endpoint = read_first_env(&["HOSTED_ORIGIN_ENDPOINT"])
            .map(|value| value.trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());

        let sandbox_credit_seed_amount = std::env::var("SANDBOX_CREDIT_SEED_AMOUNT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(25);
        let sandbox_credit_seed_limit = std::env::var("SANDBOX_CREDIT_SEED_LIMIT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(25);

        let tunnel_credit_burn_amount = std::env::var("TUNNEL_CREDIT_BURN_AMOUNT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(0);
        let tunnel_credit_burn_interval_seconds =
            std::env::var("TUNNEL_CREDIT_BURN_INTERVAL_SECONDS")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .filter(|value| *value > 0)
                .unwrap_or(600);
        let tunnel_credit_burn_lead_seconds = std::env::var("TUNNEL_CREDIT_BURN_LEAD_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value >= 0)
            .unwrap_or(60);

        let hosted_runtime_credit_burn_amount = std::env::var("HOSTED_RUNTIME_CREDIT_BURN_AMOUNT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(0);
        let hosted_runtime_credit_burn_interval_seconds =
            std::env::var("HOSTED_RUNTIME_CREDIT_BURN_INTERVAL_SECONDS")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .filter(|value| *value > 0)
                .unwrap_or(600);
        let billing_unit_label =
            read_first_env(&["BILLING_UNIT_LABEL"]).unwrap_or_else(|| "credits".to_string());
        let billing_units_per_usd = std::env::var("BILLING_UNITS_PER_USD")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(1_000);
        let managed_ai_enabled = std::env::var("MANAGED_AI_ENABLED")
            .ok()
            .map(|value| value.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(true);
        let working_state_saves =
            on_unless_switched_off(std::env::var("WORKING_STATE_SAVES").ok().as_deref());
        let chat_choice_buttons =
            on_unless_switched_off(std::env::var("CHAT_CHOICE_BUTTONS").ok().as_deref());
        let managed_ai_label =
            read_first_env(&["MANAGED_AI_LABEL"]).unwrap_or_else(|| "Instafy AI".to_string());
        let managed_ai_credit_burn_amount = std::env::var("MANAGED_AI_CREDIT_BURN_AMOUNT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(1);
        let managed_ai_daily_prompt_limit = std::env::var("MANAGED_AI_DAILY_PROMPT_LIMIT")
            .ok()
            .and_then(|raw| raw.parse::<i32>().ok())
            .unwrap_or(20);
        let managed_ai_decline_waiver_units = managed_ai_decline_waiver_units(
            std::env::var("MANAGED_AI_DECLINE_WAIVER_UNITS")
                .ok()
                .as_deref(),
        );
        // Managed "Instafy AI" tier (operator-paid): model and list prices default
        // to Luna. BYO credential defaults live in credentials.rs and stay on Sol.
        let managed_ai_model_id = read_first_env(&["MANAGED_AI_MODEL_ID"])
            .unwrap_or_else(|| default_managed_ai_model_id().to_string());
        let managed_ai_model_label = read_first_env(&["MANAGED_AI_MODEL_LABEL"])
            .unwrap_or_else(|| default_managed_ai_model_label().to_string());
        // Read raw: an empty value means "send none", not "unset".
        let managed_ai_chat_reasoning_effort = managed_ai_chat_reasoning_effort(
            std::env::var("MANAGED_AI_CHAT_REASONING_EFFORT")
                .ok()
                .as_deref(),
        );
        let managed_ai_input_usd_micros_per_1k =
            std::env::var("MANAGED_AI_INPUT_USD_MICROS_PER_1K")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .unwrap_or(DEFAULT_MANAGED_AI_INPUT_USD_MICROS_PER_1K);
        let managed_ai_cached_input_usd_micros_per_1k =
            std::env::var("MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .unwrap_or(DEFAULT_MANAGED_AI_CACHED_INPUT_USD_MICROS_PER_1K);
        let managed_ai_output_usd_micros_per_1k =
            std::env::var("MANAGED_AI_OUTPUT_USD_MICROS_PER_1K")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .unwrap_or(DEFAULT_MANAGED_AI_OUTPUT_USD_MICROS_PER_1K);
        let managed_ai_web_search_usd_micros_per_search =
            std::env::var("MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH")
                .ok()
                .and_then(|raw| raw.trim().parse::<i64>().ok())
                .unwrap_or(DEFAULT_MANAGED_AI_WEB_SEARCH_USD_MICROS_PER_SEARCH);
        // Platform key served to proxies as the managed credential lease. Kept
        // on the controller only; it never reaches runtime containers.
        // Hosted deployments hand the managed key to the controller as
        // OPENAI_API_KEY (it is also copied into the controller-side proxy),
        // so honour that name as the fallback and keep the lease and the
        // static proxy on one key.
        let managed_ai_openai_api_key =
            read_first_env(&["MANAGED_AI_OPENAI_API_KEY", "OPENAI_API_KEY"]);

        let tunnel_broker_hook_secret = std::env::var("TUNNEL_BROKER_HOOK_SECRET")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let git_event_hook_secret = read_first_env(&["GIT_EVENT_HOOK_SECRET"])
            .or_else(|| controller_internal_token.clone())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let workspace_root = std::env::var("WORKSPACE_ROOT")
            .ok()
            .map(|value| PathBuf::from(value.trim()))
            .filter(|value| value.exists());

        let strict_mode = std::env::var("STRICT_MODE")
            .ok()
            .map(|value| value.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);
        let dev_isolation_mode = std::env::var("DEV_ISOLATION_MODE")
            .ok()
            .map(|value| value.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);
        let configured_public_app_url = read_first_env(&["PUBLIC_APP_URL", "VITE_PUBLIC_APP_URL"]);
        let public_app_url =
            normalize_public_app_url(configured_public_app_url.as_deref(), dev_mode)?;
        let public_app_url_aliases = normalize_public_app_url_aliases(
            read_first_env(&["PUBLIC_APP_URL_ALIASES"]).as_deref(),
            &public_app_url,
            dev_mode,
        )?;
        let managed_ai_startup_check = std::env::var("MANAGED_AI_STARTUP_CHECK")
            .ok()
            .map(|value| value.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(managed_ai_enabled && !dev_mode);
        let managed_ai_native_web_search = managed_ai_native_web_search(
            std::env::var(MANAGED_AI_NATIVE_WEB_SEARCH_ENV)
                .ok()
                .as_deref(),
        )?;
        if managed_ai_native_web_search {
            tracing::warn!(
                "{MANAGED_AI_NATIVE_WEB_SEARCH_ENV} is on: managed AI jobs may use the AI's own web search where the proxy allows it; the proxy asks this controller before each search, and each one is charged"
            );
        }

        let runtime_idle_release_seconds = std::env::var("RUNTIME_IDLE_RELEASE_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(if strict_mode { 15 } else { 150 });
        // "Paused after N min of inactivity" — full stop, not lease release.
        // 0 disables (explicitly setting 0 keeps old always-on behavior).
        let runtime_idle_stop_seconds = std::env::var("RUNTIME_IDLE_STOP_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value >= 0)
            .unwrap_or(1800);
        // Demand-driven slot reclaim. Deliberately far shorter than the idle
        // sweep above: nobody is waiting during a background sweep, whereas
        // here a person is staring at a blocked prompt. Short enough to help
        // when they moved to another space, long enough that a machine someone
        // is still using (or that just booted) is never taken. 0 disables.
        let runtime_limit_reclaim_idle_seconds =
            std::env::var("RUNTIME_LIMIT_RECLAIM_IDLE_SECONDS")
                .ok()
                .and_then(|raw| raw.parse::<i64>().ok())
                .filter(|value| *value >= 0)
                .unwrap_or(120);
        // 0 disables the cap. Default 5: a legit user has 1 auto-created
        // personal org plus room for a few team/project orgs; well below the
        // volume an abuser needs to multiply free Starter credits.
        let max_orgs_per_user = std::env::var("MAX_ORGS_PER_USER")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value >= 0)
            .unwrap_or(5);
        // 0 disables the platform cap. Defaults off so no environment changes
        // behavior implicitly; production sets a real value sized to the host
        // (see deploy.yml). Negative values are ignored.
        let max_active_hosted_runtimes_global = std::env::var("MAX_ACTIVE_HOSTED_RUNTIMES_GLOBAL")
            .ok()
            .and_then(|raw| raw.parse::<i64>().ok())
            .filter(|value| *value >= 0)
            .unwrap_or(0);
        let auto_create_projects = std::env::var("AUTO_CREATE_PROJECTS")
            .map(|raw| raw.to_lowercase())
            .map(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);

        let service_runtime_user_id = std::env::var("SERVICE_RUNTIME_USER_ID")
            .ok()
            .and_then(|raw| {
                let cleaned = raw.trim();
                if cleaned.is_empty() {
                    None
                } else {
                    Some(cleaned.to_string())
                }
            })
            .and_then(|raw| {
                let decoded = BASE64
                    .decode(raw.as_bytes())
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes).ok());
                decoded.unwrap_or(raw).parse().ok()
            });
        let service_runtime_user_email = std::env::var("SERVICE_RUNTIME_USER_EMAIL")
            .ok()
            .map(|raw| raw.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_SERVICE_RUNTIME_USER_EMAIL.to_string());
        let service_runtime_user_password = std::env::var("SERVICE_RUNTIME_USER_PASSWORD")
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|value| !value.is_empty());
        let service_runtime_user_id = service_runtime_user_id.or_else(|| {
            let Some(service_role_key) = supabase_service_role_key.as_deref() else {
                warn!("SERVICE_RUNTIME_USER_ID is unset and SUPABASE_SERVICE_ROLE_KEY is unavailable; runtime agents cannot sync workspace changes.");
                return None;
            };
            let ensured = ensure_service_runtime_user_id_via_supabase(
                &supabase_project_url,
                service_role_key,
                &service_runtime_user_email,
                service_runtime_user_password.as_deref(),
            );
            if let Some(id) = ensured {
                info!(service_runtime_user_id = %id, "bootstrapped SERVICE_RUNTIME_USER_ID via Supabase admin API");
            } else {
                warn!("failed to bootstrap SERVICE_RUNTIME_USER_ID via Supabase admin API; runtime agents may not sync workspace changes");
            }
            ensured
        });

        let dev_project_registry_path = std::env::var("DEV_PROJECT_REGISTRY_PATH")
            .ok()
            .map(|value| PathBuf::from(value.trim()))
            .filter(|value| value.exists());
        let mut runtime_providers: Vec<RuntimeProviderConfig> = std::env::var("RUNTIME_PROVIDERS")
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| {
                let kind = std::env::var("RUNTIME_PROVIDER_KIND")
                    .ok()
                    .map(|value| crate::provider_identifiers::canonical_provider_kind(&value))
                    .filter(|value| !value.is_empty())
                    .unwrap_or_else(|| "external_http".to_string());
                let endpoint = std::env::var("RUNTIME_PROVIDER_ENDPOINT").ok();
                let auth_token = std::env::var("RUNTIME_PROVIDER_AUTH_TOKEN").ok();

                vec![RuntimeProviderConfig {
                    id: "default".to_string(),
                    display_name: "Default".to_string(),
                    kind,
                    owner_org_id: None,
                    allowed_org_ids: vec![],
                    endpoint,
                    auth_token,
                    metadata: None,
                }]
            });
        for provider in &mut runtime_providers {
            provider.kind = crate::provider_identifiers::canonical_provider_kind(&provider.kind);
        }

        let self_hosted_tunnel_broker = std::env::var("TUNNEL_BROKER_BASE_URL").ok().map(|base| {
            let token =
                std::env::var("TUNNEL_BROKER_TOKEN").unwrap_or_else(|_| "dev-token".to_string());
            SelfHostedTunnelConfig {
                base_url: base.trim_end_matches('/').to_string(),
                api_token: token,
            }
        });

        let stripe = StripeConfig::from_env();

        let web_push_vapid_public_key =
            read_first_env(&["WEB_PUSH_VAPID_PUBLIC_KEY", "VAPID_PUBLIC_KEY"]);
        let web_push_vapid_private_key =
            read_first_env(&["WEB_PUSH_VAPID_PRIVATE_KEY", "VAPID_PRIVATE_KEY"]);
        let web_push_vapid_subject = read_first_env(&["WEB_PUSH_VAPID_SUBJECT", "VAPID_SUBJECT"]);

        let apns_key_id = read_first_env(&["APNS_KEY_ID"]);
        let apns_team_id = read_first_env(&["APNS_TEAM_ID"]);
        let apns_bundle_id = read_first_env(&["APNS_BUNDLE_ID"]);
        let apns_private_key = read_first_env_b64(&["APNS_PRIVATE_KEY_B64"])?
            .or_else(|| read_first_env(&["APNS_PRIVATE_KEY"]));
        let apns_use_sandbox = std::env::var("APNS_USE_SANDBOX")
            .ok()
            .map(|raw| raw.trim().eq_ignore_ascii_case("true") || raw.trim() == "1")
            .unwrap_or(false);

        Ok(Self {
            port,
            database_url,
            database_pool_size,
            event_access_recheck_after: EVENT_ACCESS_RECHECK_AFTER,
            redis_url,
            redis_namespace,
            redis_events_channel,
            _supabase_project_url: supabase_project_url,
            supabase_jwks_url,
            supabase_jwks: jwks::SupabaseJwksCache::new(supabase_jwks),
            supabase_jwks_refresh_seconds,
            supabase_jwks_on_demand_interval_seconds,
            supabase_jwks_refresh_enabled,
            controller_internal_token,
            proxy_credential_lease_token,
            supabase_service_role_key,
            agent_token_ttl_seconds,
            user_token_ttl_seconds,
            user_token_secret,
            origin_token_private_key,
            origin_token_public_key,
            origin_token_key_id,
            origin_token_ttl_seconds,
            lease_path,
            heartbeat_path,
            stop_path,
            proxy_signing_secret,
            proxy_base_url,
            proxy_token_ttl_seconds,
            credential_keys: Some(credential_keys),
            browser_profile_persist_project_ids,
            browser_profile_snapshot_secs,
            hosted_browser_host,
            git_remote_base_url,
            git_remote_public_base_url,
            git_shards,
            hosted_origin_endpoint,
            self_hosted_origin_private_networks,
            author_pseudonym_keys,
            browser_turn_rest,
            sandbox_credit_seed_amount,
            sandbox_credit_seed_limit,
            billing_unit_label,
            billing_units_per_usd,
            tunnel_credit_burn_amount,
            tunnel_credit_burn_interval_seconds,
            tunnel_credit_burn_lead_seconds,
            hosted_runtime_credit_burn_amount,
            hosted_runtime_credit_burn_interval_seconds,
            managed_ai_enabled,
            working_state_saves,
            chat_choice_buttons,
            managed_ai_label,
            managed_ai_credit_burn_amount,
            managed_ai_daily_prompt_limit,
            managed_ai_decline_waiver_units,
            managed_ai_model_id,
            managed_ai_model_label,
            managed_ai_chat_reasoning_effort,
            managed_ai_input_usd_micros_per_1k,
            managed_ai_cached_input_usd_micros_per_1k,
            managed_ai_output_usd_micros_per_1k,
            managed_ai_web_search_usd_micros_per_search,
            managed_ai_startup_check,
            managed_ai_native_web_search,
            managed_ai_openai_api_key,
            tunnel_broker_hook_secret,
            git_event_hook_secret,
            _controller_external_url: std::env::var("CONTROLLER_EXTERNAL_URL").ok(),
            public_app_url,
            public_app_url_aliases,
            previews: PreviewSettings::from_values(
                std::env::var("PREVIEW_BASE_URL").ok().as_deref(),
                std::env::var("PREVIEW_DOMAIN").ok().as_deref(),
                std::env::var("PREVIEW_DENY_PORTS").ok().as_deref(),
                std::env::var("TUNNEL_DOMAIN").ok().as_deref(),
            ),
            workspace_root,
            strict_mode,
            dev_isolation_mode,
            dev_mode,
            device_grants,
            claude_code_lane,
            runtime_idle_release_seconds,
            runtime_idle_stop_seconds,
            runtime_limit_reclaim_idle_seconds,
            max_orgs_per_user,
            max_active_hosted_runtimes_global,
            auto_create_projects,
            service_runtime_user_id,
            dev_project_registry_path,
            runtime_providers,
            self_hosted_tunnel_broker,
            stripe,
            operator_console_org_id,
            operator_console_allowed_user_ids,
            bug_reports_operator_user_ids,
            desktop_release_github_owner,
            desktop_release_github_repo,
            desktop_release_github_token,
            desktop_release_promote_workflow,
            cloudflare_api_token,
            cloudflare_zone_id,
            downloads_public_host,
            desktop_downloads_prefix,
            mobile_ota_downloads_prefix,
            web_push_vapid_public_key,
            web_push_vapid_private_key,
            web_push_vapid_subject,
            apns_key_id,
            apns_team_id,
            apns_bundle_id,
            apns_private_key,
            apns_use_sandbox,
        })
    }

    pub async fn build_pool(&self) -> anyhow::Result<PgPool> {
        let manager =
            PostgresConnectionManager::new_from_stringlike(&self.database_url, database_tls())
                .map_err(|error| anyhow::anyhow!("failed to parse DATABASE_URL: {error}"))?;
        Pool::builder()
            .max_size(self.database_pool_size)
            .connection_timeout(Duration::from_secs(10))
            .build(manager)
            .await
            .map_err(|error| anyhow::anyhow!("failed to create postgres pool: {error}"))
    }

    /// Whether the project's shared browser profile is saved and restored.
    ///
    /// A space the browser-host policy covers keeps its sign-ins too: its own
    /// machine hosts the browser, and the person signs in to a provider once.
    /// Both cases use the same encrypted store, token scope and launch
    /// settings, so this one answer gates all three.
    pub fn browser_profile_persistence_enabled_for_project(&self, project_id: &Uuid) -> bool {
        self.browser_profile_persist_project_ids
            .iter()
            .any(|allowed| allowed == project_id)
            || self.hosted_browser_host.allows_project(project_id)
    }
}

#[derive(Clone, Debug)]
pub struct SelfHostedTunnelConfig {
    pub base_url: String,
    pub api_token: String,
}

#[derive(Clone, Debug)]
pub struct StripeConfig {
    pub secret_key: String,
    pub api_base_url: String,
    pub price_lookup: HashMap<String, String>,
    pub webhook_secret: Option<String>,
    /// Explicit billing-portal configuration (bpc_…). When unset, portal
    /// sessions use the account's default configuration, which can drift.
    pub portal_configuration_id: Option<String>,
    /// Max age (seconds) accepted for the `t=` timestamp in Stripe-Signature
    /// headers; older/newer deliveries are rejected to prevent replay.
    pub webhook_tolerance_seconds: i64,
    /// Require the Stripe-hosted checkout to collect terms-of-service consent
    /// (needs the ToS URL configured in the Stripe dashboard first).
    pub checkout_tos_consent: bool,
}

impl StripeConfig {
    pub fn from_env() -> Option<Self> {
        let secret_key = std::env::var("STRIPE_SECRET_KEY").ok()?.trim().to_string();
        if secret_key.is_empty() {
            return None;
        }
        let api_base_url = std::env::var("STRIPE_API_BASE_URL")
            .unwrap_or_else(|_| "https://api.stripe.com".to_string());

        let mut price_lookup = HashMap::new();
        if let Ok(mapping) = std::env::var("STRIPE_PRICE_MAPPING") {
            for pair in mapping.split(',') {
                let mut parts = pair.splitn(2, ':');
                if let (Some(key), Some(value)) = (parts.next(), parts.next()) {
                    let plan_key = key.trim().to_ascii_lowercase();
                    let price_id = value.trim();
                    if !plan_key.is_empty() && !price_id.is_empty() {
                        price_lookup.insert(plan_key, price_id.to_string());
                    }
                }
            }
        }

        for (key, value) in std::env::vars() {
            let Some(plan_suffix) = key.strip_prefix("STRIPE_PRICE_ID_") else {
                continue;
            };
            let plan_key = plan_suffix.trim().to_ascii_lowercase();
            let price_id = value.trim();
            if plan_key.is_empty() || price_id.is_empty() {
                continue;
            }
            price_lookup.insert(plan_key, price_id.to_string());
        }

        let webhook_secret = std::env::var("STRIPE_WEBHOOK_SECRET").ok();
        let portal_configuration_id = std::env::var("STRIPE_PORTAL_CONFIGURATION_ID")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let webhook_tolerance_seconds = std::env::var("STRIPE_WEBHOOK_TOLERANCE_SECONDS")
            .ok()
            .and_then(|value| value.trim().parse::<i64>().ok())
            .filter(|value| *value > 0)
            .unwrap_or(300);
        let checkout_tos_consent = std::env::var("STRIPE_CHECKOUT_TOS_CONSENT")
            .map(|value| matches!(value.trim(), "1" | "true" | "TRUE"))
            .unwrap_or(false);

        Some(Self {
            secret_key,
            api_base_url,
            price_lookup,
            webhook_secret,
            portal_configuration_id,
            webhook_tolerance_seconds,
            checkout_tos_consent,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        created_admin_user_id, database_pool_size_from_values, find_admin_user_by_email,
        jwks_on_demand_interval_seconds, managed_ai_chat_reasoning_effort,
        managed_ai_decline_waiver_units, managed_ai_native_web_search, match_admin_users_page,
        normalize_public_app_url, normalize_public_app_url_aliases, normalized_admin_user_email,
        on_unless_switched_off, parse_browser_profile_persist_project_ids,
        published_development_key_warning, resolve_credential_encryption_key,
        resolve_credential_key_ring, resolve_user_token_secret,
        self_hosted_origin_private_networks, AdminUserLookup, AdminUsersPage, ClaudeCodeLaneUsers,
        CredentialEncryptionKey, DeviceGrantUsers, HostedBrowserHostPolicy, DEV_USER_TOKEN_SECRET,
        MANAGED_AI_NATIVE_WEB_SEARCH_ENV, SELF_HOSTED_ORIGIN_NETWORKS_ENV,
    };
    use crate::credential_keys::{
        credential_key_id, CredentialKeySlot, MAX_PREVIOUS_CREDENTIAL_KEYS,
        PUBLISHED_DEVELOPMENT_KEY_ID,
    };
    use base64::Engine;
    use uuid::Uuid;

    const STRONG_SECRET: &str = "0123456789abcdef0123456789abcdef";

    fn tunnel_settings(value: &str) -> super::PreviewSettings {
        super::PreviewSettings::from_values(None, None, None, Some(value))
    }

    #[test]
    fn tunnel_domain_is_read_like_the_preview_domain() {
        for value in ["instafy.site", "*.Instafy.Site.", ".instafy.site"] {
            let settings = tunnel_settings(value);
            assert_eq!(
                settings.usable_tunnel_domain().as_deref(),
                Some("instafy.site"),
                "{value}"
            );
            assert!(settings.tunnel_domain_warning().is_none(), "{value}");
        }
        assert!(super::PreviewSettings::default()
            .tunnel_domain_warning()
            .is_none());
    }

    #[test]
    fn a_public_suffix_or_single_label_tunnel_domain_is_not_used() {
        for value in ["site", "dev", "co.uk", "*.site", "rt example", "."] {
            let settings = tunnel_settings(value);
            assert!(settings.usable_tunnel_domain().is_none(), "{value}");
            assert!(
                settings
                    .tunnel_domain_warning()
                    .is_some_and(|warning| warning.contains("TUNNEL_DOMAIN")),
                "{value}"
            );
        }
    }

    #[test]
    fn device_grants_are_on_for_nobody_everyone_or_the_listed_users() {
        let (listed, other) = (Uuid::new_v4(), Uuid::new_v4());
        let users = |raw: &str| DeviceGrantUsers::from_env_value(Some(raw));
        assert_eq!(
            DeviceGrantUsers::from_env_value(None),
            DeviceGrantUsers::Nobody
        );
        assert_eq!(users(" "), DeviceGrantUsers::Nobody);
        assert_eq!(users(" * "), DeviceGrantUsers::Everyone);
        let only = users(&format!("{listed}, {other}"));
        assert_eq!(only, DeviceGrantUsers::Only(vec![listed, other]));
        // A malformed value turns grants off, and never fails the startup.
        for bad in [
            "on".to_string(),
            format!("*,{listed}"),
            format!("{listed},"),
            format!("{listed} {other}"),
        ] {
            assert_eq!(users(&bad), DeviceGrantUsers::Nobody, "{bad}");
        }

        assert!(!DeviceGrantUsers::Nobody.on());
        assert!(!DeviceGrantUsers::Nobody.allow(listed));
        assert!(DeviceGrantUsers::Everyone.on());
        assert!(DeviceGrantUsers::Everyone.allow(other));
        let only = DeviceGrantUsers::Only(vec![listed]);
        assert!(only.on());
        assert!(only.allow(listed));
        assert!(!only.allow(other));
    }

    /// `CLAUDE_CODE_LANE_USER_IDS` is read exactly like
    /// `DEVICE_GRANTS_USER_IDS`, and is its own switch: nobody when unset,
    /// empty or malformed, everyone for `*`, else only the listed users.
    #[test]
    fn local_engine_turns_are_on_for_nobody_everyone_or_the_listed_users() {
        let (listed, other) = (Uuid::new_v4(), Uuid::new_v4());
        let users = |raw: &str| ClaudeCodeLaneUsers::from_env_value(Some(raw));
        assert_eq!(
            ClaudeCodeLaneUsers::from_env_value(None),
            ClaudeCodeLaneUsers::default()
        );
        assert_eq!(
            ClaudeCodeLaneUsers::default(),
            ClaudeCodeLaneUsers(DeviceGrantUsers::Nobody)
        );
        assert_eq!(users(" "), ClaudeCodeLaneUsers(DeviceGrantUsers::Nobody));
        assert_eq!(
            users(" * "),
            ClaudeCodeLaneUsers(DeviceGrantUsers::Everyone)
        );
        assert_eq!(
            users(&format!("{listed}, {other}")),
            ClaudeCodeLaneUsers(DeviceGrantUsers::Only(vec![listed, other]))
        );
        for bad in [
            "on".to_string(),
            "claude-code".to_string(),
            format!("*,{listed}"),
            format!("{listed},"),
            format!("{listed} {other}"),
        ] {
            assert_eq!(
                users(&bad),
                ClaudeCodeLaneUsers(DeviceGrantUsers::Nobody),
                "{bad}"
            );
            assert!(!users(&bad).allow(listed), "{bad}");
        }

        assert!(!ClaudeCodeLaneUsers::default().allow(listed));
        assert!(users("*").allow(other));
        let only = users(&listed.to_string());
        assert!(only.allow(listed));
        assert!(!only.allow(other));
        assert_eq!(super::CLAUDE_CODE_LANE_MAX_PROMPT_CHARS, 100_000);
    }

    #[test]
    fn rolling_saves_and_choice_buttons_are_on_unless_switched_off() {
        for on in [
            None,
            Some(""),
            Some("on"),
            Some("1"),
            Some("true"),
            Some("anything"),
        ] {
            assert!(on_unless_switched_off(on), "{on:?}");
        }
        for off in [
            Some("off"),
            Some("OFF"),
            Some(" off "),
            Some("0"),
            Some("false"),
            Some("no"),
        ] {
            assert!(!on_unless_switched_off(off), "{off:?}");
        }
    }

    #[test]
    fn user_token_secret_is_refused_outside_dev_mode_when_unset_published_or_short() {
        // authenticate_request turns any token that verifies against this
        // secret into a full session for the `sub` it names. A missing value
        // used to fall back to the published one, which let anyone who could
        // reach the controller sign in as any user.
        let short = "a-private-but-short-secret";
        assert!(short.len() < 32);
        for configured in [
            None,
            Some(""),
            Some("   "),
            Some(DEV_USER_TOKEN_SECRET),
            Some(" dev-user-token-secret\n"),
            Some(short),
            Some(&STRONG_SECRET[..31]),
        ] {
            let error = resolve_user_token_secret(false, configured)
                .expect_err("outside DEV_MODE the controller must refuse to start")
                .to_string();
            assert!(error.contains("USER_TOKEN_SECRET"), "{error}");
            assert!(
                !error.contains(short),
                "refusals must never echo the configured value"
            );
        }
    }

    #[test]
    fn user_token_secret_accepts_a_strong_value_outside_dev_mode() {
        assert_eq!(
            resolve_user_token_secret(false, Some(&format!("  {STRONG_SECRET}\n")))
                .expect("a 32-byte secret boots"),
            STRONG_SECRET
        );
    }

    #[test]
    fn dev_mode_keeps_the_development_signing_fallback() {
        assert_eq!(
            resolve_user_token_secret(true, None).expect("dev fallback"),
            DEV_USER_TOKEN_SECRET
        );
        assert_eq!(
            resolve_user_token_secret(true, Some("  ")).expect("dev fallback"),
            DEV_USER_TOKEN_SECRET
        );
        assert_eq!(
            resolve_user_token_secret(true, Some("short")).expect("dev accepts any value"),
            "short"
        );
    }

    #[test]
    fn credential_encryption_key_is_required_outside_dev_mode() {
        // Deriving it from USER_TOKEN_SECRET made rotating the signing secret
        // silently strand every stored credential.
        for configured in [None, Some(""), Some("  \n")] {
            let error = resolve_credential_encryption_key(false, configured, STRONG_SECRET)
                .expect_err("outside DEV_MODE the key must be explicit")
                .to_string();
            assert!(error.contains("CREDENTIAL_ENCRYPTION_KEY"), "{error}");
        }
    }

    #[test]
    fn credential_encryption_key_uses_the_configured_key_in_every_mode() {
        let raw = [7u8; 32];
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        for dev_mode in [false, true] {
            let key =
                resolve_credential_encryption_key(dev_mode, Some(&format!(" {encoded} ")), "x")
                    .expect("valid configured key");
            assert_eq!(key.as_bytes(), &raw);
            assert!(resolve_credential_encryption_key(
                dev_mode,
                Some("bm90LTMyLWJ5dGVz"),
                STRONG_SECRET
            )
            .is_err());
        }
    }

    #[test]
    fn dev_mode_keeps_the_derived_credential_key_fallback() {
        let key = resolve_credential_encryption_key(true, None, STRONG_SECRET)
            .expect("dev fallback derives the key");
        assert_eq!(
            key.as_bytes(),
            CredentialEncryptionKey::for_test(STRONG_SECRET).as_bytes()
        );
    }

    #[test]
    fn the_published_development_key_id_names_the_dev_mode_fallback_key() {
        // The only unit test that holds the published development key: the
        // DEV_MODE fallback derives it when nothing is configured, and only
        // its one-way id is compared. Nothing here re-implements the
        // derivation or seals and opens with it.
        let fallback = resolve_credential_encryption_key(true, None, DEV_USER_TOKEN_SECRET)
            .expect("DEV_MODE derives the fallback key");
        assert_eq!(credential_key_id(&fallback), PUBLISHED_DEVELOPMENT_KEY_ID);
        let strong = resolve_credential_encryption_key(true, None, STRONG_SECRET)
            .expect("DEV_MODE derives the fallback key");
        assert_ne!(credential_key_id(&strong), PUBLISHED_DEVELOPMENT_KEY_ID);
    }

    #[test]
    fn the_published_development_key_warns_wherever_it_is_configured() {
        let primary = published_development_key_warning(Some(CredentialKeySlot::Primary), false)
            .expect("the published key as the primary warns outside DEV_MODE");
        assert!(primary.starts_with("CREDENTIAL_ENCRYPTION_KEY is the key derived"));
        // DEV_MODE derives it as the primary when nothing else is configured.
        assert_eq!(
            published_development_key_warning(Some(CredentialKeySlot::Primary), true),
            None
        );
        for dev_mode in [false, true] {
            let previous =
                published_development_key_warning(Some(CredentialKeySlot::Previous(2)), dev_mode)
                    .expect("the published key as a previous key always warns");
            assert!(previous.starts_with("CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS lists the key"));
            assert_eq!(published_development_key_warning(None, dev_mode), None);
        }
    }

    fn encoded(bytes: [u8; 32]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn previous_credential_keys_are_optional_and_decrypt_only() {
        let primary = CredentialEncryptionKey::for_test("primary");
        for configured in [None, Some(""), Some(" , ,\n")] {
            let ring = resolve_credential_key_ring(primary.clone(), configured)
                .expect("no previous keys is the normal configuration");
            assert!(ring.previous().is_empty());
            assert_eq!(ring.primary().as_bytes(), primary.as_bytes());
        }

        let legacy = CredentialEncryptionKey::random_for_test();
        let configured = format!(" {} ,{},", encoded([9u8; 32]), encoded(*legacy.as_bytes()));
        let ring = resolve_credential_key_ring(primary.clone(), Some(&configured))
            .expect("two valid previous keys");
        assert_eq!(ring.primary().as_bytes(), primary.as_bytes());
        assert_eq!(ring.previous().len(), 2);
        assert_eq!(ring.previous()[0].as_bytes(), &[9u8; 32]);
        assert_eq!(ring.previous()[1].as_bytes(), legacy.as_bytes());
        assert_eq!(
            ring.slot_of_key_id(&credential_key_id(&legacy)),
            Some(CredentialKeySlot::Previous(1))
        );
    }

    #[test]
    fn previous_credential_keys_are_validated_without_echoing_values() {
        let primary = CredentialEncryptionKey::for_test("primary");
        let valid = encoded([3u8; 32]);
        let short = base64::engine::general_purpose::STANDARD.encode([4u8; 16]);
        let long = base64::engine::general_purpose::STANDARD.encode([5u8; 33]);
        let not_base64 = "not*a*key*at*all";
        for (configured, expected) in [
            (
                format!("{valid},{short}"),
                "entry 2 must be a base64-encoded 32-byte key",
            ),
            (long.clone(), "entry 1 must be a base64-encoded 32-byte key"),
            (
                not_base64.to_string(),
                "entry 1 must be a base64-encoded 32-byte key",
            ),
            (
                encoded(*primary.as_bytes()),
                "previous credential encryption key 1 is the primary key",
            ),
            (format!("{valid},{valid}"), "keys 1 and 2 are the same key"),
        ] {
            let error = resolve_credential_key_ring(primary.clone(), Some(&configured))
                .expect_err("invalid previous keys must refuse startup")
                .to_string();
            assert!(
                error.starts_with("CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS"),
                "{error}"
            );
            assert!(error.contains(expected), "{error}");
            for value in [valid.as_str(), short.as_str(), long.as_str(), not_base64] {
                assert!(!error.contains(value), "error echoed a configured value");
            }
            assert!(!error.contains(&encoded(*primary.as_bytes())));
        }

        let too_many = (0..=MAX_PREVIOUS_CREDENTIAL_KEYS as u8)
            .map(|index| encoded([index + 10; 32]))
            .collect::<Vec<_>>()
            .join(",");
        assert!(resolve_credential_key_ring(primary, Some(&too_many)).is_err());
    }

    #[test]
    fn a_malformed_primary_key_is_refused_without_decoder_detail() {
        let error = resolve_credential_encryption_key(false, Some("abc*def"), STRONG_SECRET)
            .expect_err("malformed key")
            .to_string();
        assert_eq!(
            error,
            "CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key"
        );
    }

    /// The HS256 fallback must never disable JWKS refresh.
    ///
    /// This is a source invariant rather than a behavioural test because the
    /// fallback lives inside `AppConfig::from_env`, which reads a hundred-odd
    /// environment variables; isolating it would mean refactoring the builder.
    /// The regression it guards is a one-character edit (`true` -> `false`)
    /// with a 16-hour outage attached, so it is worth pinning directly.
    #[test]
    fn hmac_fallback_never_disables_jwks_refresh() {
        let source = include_str!("config.rs");
        // Needles are assembled at runtime so this test does not match its own
        // source text -- `include_str!` includes these very assertions.
        let call = "from_hmac_secret(&secret), ";
        let latched = format!("{call}{}", "false)");
        let healing = format!("{call}{}", "true)");
        assert!(
            !source.contains(&latched),
            "the HS256 fallback must keep JWKS refresh enabled: disabling it latches the \
             process into HS256 for its entire lifetime, because both recovery paths \
             (the refresher's periodic fetch and the on-demand fetch for an unknown key id) \
             exist only when that flag spawns the refresher, and nothing ever sets it back"
        );
        assert_eq!(
            source.matches(&healing).count(),
            2,
            "both fallback arms (load error, loader panic) must keep refresh enabled"
        );
    }

    #[test]
    fn database_trust_store_holds_public_roots_and_the_supabase_authority() {
        let roots = super::database_root_store();
        assert_eq!(
            roots.roots.len(),
            webpki_roots::TLS_SERVER_ROOTS.len() + 1,
            "expected every public web root plus exactly the embedded Supabase CA",
        );
    }

    #[test]
    fn database_tls_builds_a_verifying_connector() {
        // Constructing the connector proves the embedded certificate parses
        // and forms a valid rustls client configuration at startup rather
        // than on the first pooled connection.
        let _connector = super::database_tls();
    }

    #[test]
    fn jwks_on_demand_interval_keeps_its_floor() {
        assert_eq!(jwks_on_demand_interval_seconds(None), 30);
        assert_eq!(jwks_on_demand_interval_seconds(Some(" 45 ")), 45);
        assert_eq!(jwks_on_demand_interval_seconds(Some("5")), 5);
        // Below the floor, or unreadable, is the default, never "no limit".
        for configured in ["0", "4", "-1", "", "soon"] {
            assert_eq!(
                jwks_on_demand_interval_seconds(Some(configured)),
                30,
                "{configured:?}"
            );
        }
    }

    #[test]
    fn database_pool_defaults_to_four_outside_development() {
        assert_eq!(database_pool_size_from_values(None, None), 4);
        assert_eq!(database_pool_size_from_values(None, Some("false")), 4);
    }

    #[test]
    fn database_pool_keeps_the_larger_development_default() {
        for dev_mode in ["1", "true", "TRUE", "yes", "on"] {
            assert_eq!(
                database_pool_size_from_values(None, Some(dev_mode)),
                12,
                "expected DEV_MODE={dev_mode:?} to select the development default"
            );
        }
    }

    #[test]
    fn database_pool_honors_explicit_positive_overrides_in_every_mode() {
        for dev_mode in [None, Some("true")] {
            assert_eq!(database_pool_size_from_values(Some(" 1 "), dev_mode), 1);
            assert_eq!(database_pool_size_from_values(Some("20"), dev_mode), 20);
        }
    }

    #[test]
    fn database_pool_rejects_non_positive_or_malformed_overrides() {
        for configured in ["", "0", "-1", "not-a-number"] {
            assert_eq!(
                database_pool_size_from_values(Some(configured), None),
                4,
                "expected {configured:?} to use the production fallback"
            );
            assert_eq!(
                database_pool_size_from_values(Some(configured), Some("true")),
                12,
                "expected {configured:?} to use the development fallback"
            );
        }
    }

    #[test]
    fn managed_ai_decline_waiver_defaults_to_two_units_and_rejects_negatives() {
        assert_eq!(managed_ai_decline_waiver_units(None), 2);
        assert_eq!(managed_ai_decline_waiver_units(Some(" 5 ")), 5);
        assert_eq!(managed_ai_decline_waiver_units(Some("0")), 0);
        for malformed in ["", "-1", "two", "2.5"] {
            assert_eq!(
                managed_ai_decline_waiver_units(Some(malformed)),
                2,
                "{malformed}"
            );
        }
    }

    #[test]
    fn managed_ai_chat_reasoning_effort_defaults_to_medium_and_can_be_turned_off() {
        assert_eq!(
            managed_ai_chat_reasoning_effort(None).as_deref(),
            Some("medium")
        );
        for value in ["minimal", "low", "medium", "high"] {
            assert_eq!(
                managed_ai_chat_reasoning_effort(Some(value)).as_deref(),
                Some(value)
            );
        }
        assert_eq!(
            managed_ai_chat_reasoning_effort(Some(" High ")).as_deref(),
            Some("high")
        );
        // Empty or `off` sends none, so the runtime keeps its own `high`.
        for off in ["", "  ", "off", "OFF"] {
            assert_eq!(managed_ai_chat_reasoning_effort(Some(off)), None, "{off:?}");
        }
        // Values the runtime does not read fall back to the default.
        for unsupported in ["none", "xhigh", "max", "ultra", "hi"] {
            assert_eq!(
                managed_ai_chat_reasoning_effort(Some(unsupported)).as_deref(),
                Some("medium"),
                "{unsupported}"
            );
        }
    }

    #[test]
    fn managed_ai_native_web_search_is_off_unless_turned_on_and_a_typo_stops_startup() {
        for off in [
            None,
            Some(""),
            Some("  "),
            Some("0"),
            Some("false"),
            Some("No"),
            Some("off"),
        ] {
            assert!(
                !managed_ai_native_web_search(off).expect("a boolean"),
                "{off:?}"
            );
        }
        for on in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(
                managed_ai_native_web_search(Some(on)).expect("a boolean"),
                "{on:?}"
            );
        }
        for typo in ["ture", "enabled", "2", "o n"] {
            let error = managed_ai_native_web_search(Some(typo))
                .expect_err("a value that is not a boolean")
                .to_string();
            assert!(error.contains(MANAGED_AI_NATIVE_WEB_SEARCH_ENV), "{error}");
            assert!(
                !error.contains(typo.trim()),
                "the value is not echoed: {error}"
            );
        }
    }

    #[test]
    fn own_machines_are_reached_by_tunnel_unless_private_networks_are_named() {
        for unset in [None, Some(""), Some("  ")] {
            assert!(
                !self_hosted_origin_private_networks(unset).expect("tunnels only"),
                "{unset:?}"
            );
        }
        for private in ["private", " Private "] {
            assert!(
                self_hosted_origin_private_networks(Some(private)).expect("private networks"),
                "{private:?}"
            );
        }
        for typo in ["1", "true", "off", "tunnel", "privat", "private,public"] {
            let error = self_hosted_origin_private_networks(Some(typo))
                .expect_err("anything else stops startup")
                .to_string();
            assert!(error.contains(SELF_HOSTED_ORIGIN_NETWORKS_ENV), "{error}");
            assert!(error.contains(typo), "{error}");
        }
    }

    #[test]
    fn browser_profile_project_allowlist_is_empty_by_default_shape() {
        assert!(parse_browser_profile_persist_project_ids("  , \n")
            .expect("empty allowlist")
            .is_empty());
    }

    #[test]
    fn browser_profile_project_allowlist_trims_and_deduplicates() {
        let first = Uuid::parse_str("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").unwrap();
        let second = Uuid::parse_str("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb").unwrap();
        let parsed =
            parse_browser_profile_persist_project_ids(&format!(" {first},\n{second}, {first} "))
                .expect("valid allowlist");

        assert_eq!(parsed, vec![first, second]);
    }

    #[test]
    fn browser_profile_project_allowlist_rejects_malformed_uuid() {
        let error = parse_browser_profile_persist_project_ids("not-a-project")
            .expect_err("invalid allowlist must fail closed");
        assert!(error
            .to_string()
            .contains("BROWSER_PROFILE_PERSIST_PROJECT_IDS contains invalid UUID"));
    }

    #[test]
    fn hosted_browser_host_policy_defaults_off_and_parses_each_mode() {
        let first = Uuid::parse_str("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").unwrap();
        let second = Uuid::parse_str("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb").unwrap();
        let outside = Uuid::parse_str("cccccccc-cccc-4ccc-8ccc-cccccccccccc").unwrap();

        for mode in [None, Some(""), Some("  "), Some("off"), Some("OFF")] {
            let policy = HostedBrowserHostPolicy::from_values(mode, Some(&first.to_string()))
                .expect("off policy");
            assert_eq!(policy, HostedBrowserHostPolicy::Off);
            assert!(!policy.allows_project(&first));
        }

        let all = HostedBrowserHostPolicy::from_values(Some(" all "), None).expect("all policy");
        assert!(all.allows_project(&outside));

        let projects = HostedBrowserHostPolicy::from_values(
            Some("projects"),
            Some(&format!(" {second},\n{first}, {second} ")),
        )
        .expect("project policy");
        assert_eq!(
            projects,
            HostedBrowserHostPolicy::Projects(vec![first, second])
        );
        assert!(projects.allows_project(&first));
        assert!(projects.allows_project(&second));
        assert!(!projects.allows_project(&outside));
    }

    #[test]
    fn hosted_browser_host_policy_fails_closed_on_bad_configuration() {
        for (mode, project_ids, expected) in [
            (Some("projects"), None, "requires at least one UUID"),
            (Some("projects"), Some(" , "), "requires at least one UUID"),
            (
                Some("projects"),
                Some("not-a-project"),
                "HOSTED_BROWSER_HOST_PROJECT_IDS contains invalid UUID",
            ),
            (Some("on"), None, "must be off, projects or all"),
            (Some("1"), None, "must be off, projects or all"),
        ] {
            let error = HostedBrowserHostPolicy::from_values(mode, project_ids)
                .expect_err("bad policy must fail controller startup");
            assert!(error.to_string().contains(expected), "{error}");
        }
    }

    #[test]
    fn public_app_url_uses_environment_appropriate_defaults() {
        assert_eq!(
            normalize_public_app_url(None, false).expect("production default"),
            "https://instafy.dev"
        );
        assert_eq!(
            normalize_public_app_url(None, true).expect("development default"),
            "http://localhost:5173"
        );
    }

    #[test]
    fn public_app_url_normalizes_a_trailing_slash() {
        assert_eq!(
            normalize_public_app_url(Some("  https://studio.example.com/  "), false)
                .expect("valid public app URL"),
            "https://studio.example.com"
        );
    }

    #[test]
    fn public_app_url_rejects_unsafe_or_ambiguous_values() {
        for value in [
            "javascript:alert(1)",
            "https://user:secret@studio.example.com",
            "https://studio.example.com/base",
            "https://studio.example.com?redirect=elsewhere",
            "http://studio.example.com",
        ] {
            assert!(
                normalize_public_app_url(Some(value), false).is_err(),
                "expected {value:?} to be rejected"
            );
        }
    }

    #[test]
    fn public_app_url_aliases_are_the_other_origins_of_the_same_studio() {
        let aliases = |configured, public_app_url, dev_mode| {
            normalize_public_app_url_aliases(configured, public_app_url, dev_mode)
                .expect("valid aliases")
        };
        let studio = "https://studio.example.com";
        assert!(aliases(None, studio, false).is_empty());
        // Commas, spaces or lines; as a browser writes them, once each, and
        // never the main origin again.
        assert_eq!(
            aliases(
                Some(
                    " https://Desktop.example.com/, https://studio.example.com\n\
                     https://studio.example.net:8443 https://desktop.example.com,"
                ),
                studio,
                false,
            ),
            [
                "https://desktop.example.com",
                "https://studio.example.net:8443"
            ]
        );
        // The desktop app opens the dev server by its other name.
        let dev = "http://localhost:5173";
        assert_eq!(aliases(None, dev, true), ["http://127.0.0.1:5173"]);
        assert!(aliases(None, "http://localhost:4000", true).is_empty());
        assert_eq!(
            aliases(Some("http://studio.localhost:4000"), dev, true),
            ["http://studio.localhost:4000"]
        );
    }

    #[test]
    fn a_public_app_url_alias_that_is_not_one_studio_origin_stops_startup() {
        for (value, reason) in [
            // The origins every app built on a web view shares, however they
            // are written.
            ("https://localhost", "other than the default"),
            ("https://LOCALHOST:443/", "other than the default"),
            ("http://localhost:80", "other than the default"),
            ("https://127.0.0.1", "other than the default"),
            ("https://studio.localhost", "other than the default"),
            ("capacitor://localhost", "http or https"),
            // More than one host, or more than an origin.
            ("https://*.example.com", "exact host"),
            ("https://example.com;script-src", "exact host"),
            ("https://studio.example.com.", "exact host"),
            ("https://[::1]:8443", "exact host"),
            ("*", "absolute URL"),
            ("studio.example.com", "absolute URL"),
            ("https://studio.example.com/base", "path"),
            ("https://studio.example.com?x=1", "query"),
            ("https://user:secret@studio.example.com", "credentials"),
        ] {
            for dev_mode in [false, true] {
                let listed = format!("https://studio.example.net, {value}");
                let error = normalize_public_app_url_aliases(
                    Some(&listed),
                    "https://studio.example.com",
                    dev_mode,
                )
                .expect_err(value)
                .to_string();
                assert!(
                    error.starts_with("PUBLIC_APP_URL_ALIASES entry 2 must"),
                    "{value}: {error}"
                );
                let reason = if value.starts_with("http:") && !dev_mode {
                    "https outside development mode"
                } else {
                    reason
                };
                assert!(error.contains(reason), "{value}: {error}");
                assert!(!error.contains("secret"), "{value}: {error}");
            }
        }
    }

    const SERVICE_EMAIL: &str = "service-runtime@example.test";
    const SERVICE_ID: &str = "00000000-0000-4000-8000-0000000000aa";
    const DECOY_ID: &str = "00000000-0000-4000-8000-0000000000bb";
    const OTHER_ID: &str = "00000000-0000-4000-8000-0000000000cc";

    fn uuid(raw: &str) -> Uuid {
        Uuid::parse_str(raw).expect("fixture uuid")
    }

    /// Serve `pages` (1-based) to `find_admin_user_by_email`, recording which
    /// pages it asked for.
    fn lookup_over_pages(
        wanted: &str,
        per_page: usize,
        max_pages: u32,
        pages: &[serde_json::Value],
    ) -> (AdminUserLookup, Vec<u32>) {
        let mut requested = Vec::new();
        let result = find_admin_user_by_email(wanted, per_page, max_pages, |page| {
            requested.push(page);
            pages
                .get(page as usize - 1)
                .cloned()
                .ok_or_else(|| format!("no fixture for page {page}"))
        });
        (result, requested)
    }

    #[test]
    fn admin_user_page_never_takes_the_first_listed_user() {
        // GoTrue ignores `?email=` and lists newest first, so the first entry
        // is whoever signed up last.
        let payload = serde_json::json!({ "users": [
            { "id": DECOY_ID, "email": "newest-signup@example.test" },
            { "id": SERVICE_ID, "email": SERVICE_EMAIL },
        ]});
        assert_eq!(
            match_admin_users_page(&payload, SERVICE_EMAIL),
            Ok(AdminUsersPage {
                listed: 2,
                matched: Some(uuid(SERVICE_ID)),
            })
        );
    }

    #[test]
    fn admin_user_page_without_the_email_matches_nobody() {
        for payload in [
            serde_json::json!({ "users": [] }),
            serde_json::json!({ "users": [
                { "id": DECOY_ID, "email": "someone@example.test" },
                { "id": OTHER_ID, "email": "someone-else@example.test" },
            ]}),
        ] {
            let checked = match_admin_users_page(&payload, SERVICE_EMAIL).expect("valid page");
            assert_eq!(checked.matched, None, "{payload}");
        }
    }

    #[test]
    fn admin_user_page_matches_email_not_full_name_or_substrings() {
        // `filter` also searches `full_name`, which any user can set, and
        // matches substrings, so these are all listed for the service email.
        let payload = serde_json::json!({ "users": [
            { "id": DECOY_ID, "email": "decoy@example.test",
              "user_metadata": { "full_name": SERVICE_EMAIL } },
            { "id": OTHER_ID, "email": format!("x{SERVICE_EMAIL}") },
            { "id": OTHER_ID, "email": format!("{SERVICE_EMAIL}.evil") },
            { "id": DECOY_ID, "phone": "15550100", "email": "" },
            { "id": DECOY_ID, "email": null },
            { "id": DECOY_ID, "email": 7 },
            { "id": DECOY_ID },
            "not-a-user",
        ]});
        let checked = match_admin_users_page(&payload, SERVICE_EMAIL).expect("valid page");
        assert_eq!(checked.matched, None);
        assert_eq!(checked.listed, 8);
    }

    #[test]
    fn admin_user_email_match_ignores_case_and_surrounding_spaces() {
        let wanted = normalized_admin_user_email("  Service-Runtime@Example.TEST \n");
        assert_eq!(wanted, SERVICE_EMAIL);
        let payload = serde_json::json!({ "users": [
            { "id": format!(" {SERVICE_ID} "), "email": " SERVICE-RUNTIME@example.test " },
        ]});
        assert_eq!(
            match_admin_users_page(&payload, &wanted).map(|page| page.matched),
            Ok(Some(uuid(SERVICE_ID)))
        );
    }

    #[test]
    fn admin_user_page_refuses_malformed_or_ambiguous_payloads() {
        for payload in [
            serde_json::json!({}),
            serde_json::json!({ "users": null }),
            serde_json::json!({ "users": { "id": SERVICE_ID, "email": SERVICE_EMAIL } }),
            // A bare array or a single user object is not a list response.
            serde_json::json!([{ "id": SERVICE_ID, "email": SERVICE_EMAIL }]),
            serde_json::json!({ "id": SERVICE_ID, "email": SERVICE_EMAIL }),
            serde_json::json!("users"),
            serde_json::json!({ "users": [{ "id": "not-a-uuid", "email": SERVICE_EMAIL }] }),
            serde_json::json!({ "users": [{ "email": SERVICE_EMAIL }] }),
            serde_json::json!({ "users": [
                { "id": SERVICE_ID, "email": SERVICE_EMAIL },
                { "id": OTHER_ID, "email": SERVICE_EMAIL.to_uppercase() },
            ]}),
        ] {
            assert!(
                match_admin_users_page(&payload, SERVICE_EMAIL).is_err(),
                "expected {payload} to be refused"
            );
        }
        // The same user twice on one page is still one user.
        let repeated = serde_json::json!({ "users": [
            { "id": SERVICE_ID, "email": SERVICE_EMAIL },
            { "id": SERVICE_ID, "email": SERVICE_EMAIL },
        ]});
        assert_eq!(
            match_admin_users_page(&repeated, SERVICE_EMAIL).map(|page| page.matched),
            Ok(Some(uuid(SERVICE_ID)))
        );
    }

    #[test]
    fn admin_user_page_refuses_an_empty_wanted_email() {
        // Phone-only users list `"email": ""`; an empty wanted email must not
        // match them.
        let payload = serde_json::json!({ "users": [{ "id": DECOY_ID, "email": "" }] });
        assert!(match_admin_users_page(&payload, "").is_err());
        let (result, requested) = lookup_over_pages("", 200, 50, &[payload]);
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
        assert_eq!(requested, vec![1]);
    }

    #[test]
    fn admin_user_lookup_finds_the_service_user_on_a_later_page() {
        let pages = [
            serde_json::json!({ "users": [
                { "id": DECOY_ID, "email": "a@example.test" },
                { "id": OTHER_ID, "email": "b@example.test" },
            ]}),
            serde_json::json!({ "users": [
                { "id": DECOY_ID, "email": "c@example.test" },
                { "id": SERVICE_ID, "email": SERVICE_EMAIL },
            ]}),
            serde_json::json!({ "users": [{ "id": OTHER_ID, "email": "d@example.test" }] }),
        ];
        let (result, requested) = lookup_over_pages(SERVICE_EMAIL, 2, 50, &pages);
        assert_eq!(result, AdminUserLookup::Found(uuid(SERVICE_ID)));
        // Read to the short last page, so a second holder would be caught.
        assert_eq!(requested, vec![1, 2, 3]);
    }

    #[test]
    fn admin_user_lookup_without_a_match_picks_nobody() {
        let pages = [
            serde_json::json!({ "users": [
                { "id": DECOY_ID, "email": "a@example.test" },
                { "id": OTHER_ID, "email": "b@example.test" },
            ]}),
            serde_json::json!({ "users": [{ "id": DECOY_ID, "email": "c@example.test" }] }),
        ];
        let (result, requested) = lookup_over_pages(SERVICE_EMAIL, 2, 50, &pages);
        assert_eq!(result, AdminUserLookup::NotFound);
        assert_eq!(requested, vec![1, 2]);

        let (result, requested) =
            lookup_over_pages(SERVICE_EMAIL, 2, 50, &[serde_json::json!({ "users": [] })]);
        assert_eq!(result, AdminUserLookup::NotFound);
        assert_eq!(requested, vec![1]);
    }

    #[test]
    fn admin_user_lookup_gives_up_at_the_page_cap() {
        let full = serde_json::json!({ "users": [
            { "id": DECOY_ID, "email": "a@example.test" },
            { "id": OTHER_ID, "email": "b@example.test" },
        ]});
        let pages = vec![full; 4];
        let (result, requested) = lookup_over_pages(SERVICE_EMAIL, 2, 3, &pages);
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
        assert_eq!(requested, vec![1, 2, 3]);

        // A match before the cap does not survive an unfinished list either:
        // a second holder could be on the pages it never read.
        let mut pages = pages;
        pages[0] = serde_json::json!({ "users": [
            { "id": SERVICE_ID, "email": SERVICE_EMAIL },
            { "id": OTHER_ID, "email": "b@example.test" },
        ]});
        let (result, _) = lookup_over_pages(SERVICE_EMAIL, 2, 3, &pages);
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
    }

    #[test]
    fn admin_user_lookup_stops_on_a_failed_or_malformed_page() {
        let first = serde_json::json!({ "users": [
            { "id": SERVICE_ID, "email": SERVICE_EMAIL },
            { "id": OTHER_ID, "email": "b@example.test" },
        ]});
        // Page 2 has no fixture, so fetching it fails.
        let (result, requested) =
            lookup_over_pages(SERVICE_EMAIL, 2, 50, std::slice::from_ref(&first));
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
        assert_eq!(requested, vec![1, 2]);

        let (result, requested) = lookup_over_pages(
            SERVICE_EMAIL,
            2,
            50,
            &[first, serde_json::json!({ "error": "unexpected" })],
        );
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
        assert_eq!(requested, vec![1, 2]);

        let (result, requested) = lookup_over_pages(SERVICE_EMAIL, 0, 50, &[]);
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");
        assert!(requested.is_empty());
    }

    #[test]
    fn admin_user_lookup_refuses_two_holders_on_different_pages() {
        let pages = [
            serde_json::json!({ "users": [
                { "id": SERVICE_ID, "email": SERVICE_EMAIL },
                { "id": DECOY_ID, "email": "a@example.test" },
            ]}),
            serde_json::json!({ "users": [{ "id": OTHER_ID, "email": SERVICE_EMAIL }] }),
        ];
        let (result, _) = lookup_over_pages(SERVICE_EMAIL, 2, 50, &pages);
        assert!(matches!(result, AdminUserLookup::Unknown(_)), "{result:?}");

        // A signup between pages can repeat the same user; that is one user.
        let pages = [
            serde_json::json!({ "users": [
                { "id": DECOY_ID, "email": "a@example.test" },
                { "id": SERVICE_ID, "email": SERVICE_EMAIL },
            ]}),
            serde_json::json!({ "users": [{ "id": SERVICE_ID, "email": SERVICE_EMAIL }] }),
        ];
        let (result, _) = lookup_over_pages(SERVICE_EMAIL, 2, 50, &pages);
        assert_eq!(result, AdminUserLookup::Found(uuid(SERVICE_ID)));
    }

    #[test]
    fn created_admin_user_must_carry_the_service_email() {
        assert_eq!(
            created_admin_user_id(
                &serde_json::json!({ "id": SERVICE_ID, "email": "Service-Runtime@Example.test" }),
                SERVICE_EMAIL,
            ),
            Some(uuid(SERVICE_ID))
        );
        for payload in [
            serde_json::json!({ "id": SERVICE_ID }),
            serde_json::json!({ "id": SERVICE_ID, "email": "someone@example.test" }),
            serde_json::json!({ "id": "not-a-uuid", "email": SERVICE_EMAIL }),
            serde_json::json!({ "users": [{ "id": SERVICE_ID, "email": SERVICE_EMAIL }] }),
            serde_json::json!([{ "id": SERVICE_ID, "email": SERVICE_EMAIL }]),
        ] {
            assert_eq!(
                created_admin_user_id(&payload, SERVICE_EMAIL),
                None,
                "expected {payload} to be refused"
            );
        }
        assert_eq!(
            created_admin_user_id(&serde_json::json!({ "id": SERVICE_ID, "email": "" }), ""),
            None
        );
    }
}
