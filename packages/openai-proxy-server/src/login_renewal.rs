//! Why a renewal of a login failed, in words the proxy can log.
//!
//! When the upstream refuses an access token with a 401 that names it expired, invalidated or
//! revoked, the proxy renews it once: its own static ChatGPT login through the sign-in service,
//! or a credential the controller leases (a person's own connection, or the managed credential,
//! of any kind) through the controller. The client gets a fixed message. Each renewal names
//! its failure's kind here, apart from the error's text, and the proxy logs it at most once a minute
//! per login ([`RenewalFailureLog`]). A line keeps only fixed words, the error codes Codex itself
//! classifies, HTTP statuses and the login file's last renewal time: never a token, an account,
//! a header, or anything else from the login, the lease or an answer, which may echo credential
//! material.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::Value;

use crate::controller_client::ControllerRefusal;
use crate::upstream_error::UpstreamFailure;

/// How often one login's failed renewal is logged: every request on a login that can't be
/// renewed fails the same way, so its first failure is logged, then at most one a minute.
const LOG_INTERVAL: Duration = Duration::from_secs(60);

/// The login a renewal was for, which the once-a-minute limit counts by. It is never logged.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum RenewedLogin {
    /// The proxy's own static login (`auth.json`), renewed through the sign-in service.
    Static,
    /// A credential the controller leases, of any kind, by its id, renewed through the
    /// controller.
    Leased(String),
}

/// One renewal after the upstream refused a login's access token, which
/// [`UpstreamFailure::CredentialRefresh`] carries from where the renewal starts.
#[derive(Debug)]
pub(crate) struct Renewal {
    /// The refused token's kind, from the 401 (see [`crate::auth::rejected_chatgpt_token`]).
    after: &'static str,
    login: RenewedLogin,
}

impl Renewal {
    pub(crate) fn is_leased(&self) -> bool {
        matches!(self.login, RenewedLogin::Leased(_))
    }

    /// A renewal of the proxy's own static login, after a 401 that refused its token as `after`.
    pub(crate) fn of_static_login(after: &'static str) -> Self {
        Self {
            after,
            login: RenewedLogin::Static,
        }
    }

    /// A renewal of the credential the controller leases as `credential_id`, after a 401 that
    /// refused its token as `after`.
    pub(crate) fn of_leased_login(after: &'static str, credential_id: &str) -> Self {
        Self {
            after,
            login: RenewedLogin::Leased(credential_id.to_string()),
        }
    }
}

/// How a renewal of the proxy's static login failed.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RenewalReason {
    /// The sign-in service refused it: its HTTP status and its error code ([`refusal_code`]).
    Refused { status: u16, code: &'static str },
    /// The request got no answer ([`transport_failure`]).
    NoAnswer(&'static str),
    /// The sign-in service answered with something that is not a renewed login.
    UnreadableAnswer,
    /// The sign-in service renewed the login, but the login file could not be saved.
    NotSaved,
}

impl fmt::Display for RenewalReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused { status, code } => write!(f, "HTTP {status} {code}"),
            Self::NoAnswer(failure) => write!(f, "sign-in service {failure}"),
            Self::UnreadableAnswer => f.write_str("sign-in service answer unreadable"),
            Self::NotSaved => f.write_str("the renewed login could not be saved"),
        }
    }
}

/// A failed renewal of the proxy's static login, attached to its error where it fails.
#[derive(Debug)]
pub(crate) struct StaticLoginRenewalFailure {
    pub(crate) reason: RenewalReason,
    /// The login file's last renewal, to the minute, when the file names a valid time.
    pub(crate) last_renewed: Option<String>,
}

impl fmt::Display for StaticLoginRenewalFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ChatGPT login renewal failed: {}", self.reason)
    }
}

impl std::error::Error for StaticLoginRenewalFailure {}

/// The sign-in service's error code for a refused renewal, when Codex classifies it: read as
/// Codex reads it (`error` when it is a string, else `error.code`, else a top-level `code`) and
/// matched as Codex matches it, ignoring case, with `invalid_grant` only on a 400. Any other code,
/// and an answer with none, is `other`: the service may echo credential material in its answer,
/// so nothing else from it is kept.
pub(crate) fn refusal_code(status: StatusCode, body: &str) -> &'static str {
    let code = serde_json::from_str::<Value>(body.trim())
        .ok()
        .and_then(|answer| {
            let text = |value: Option<&Value>| {
                value
                    .and_then(Value::as_str)
                    .filter(|text| !text.trim().is_empty())
                    .map(str::to_ascii_lowercase)
            };
            text(answer.get("error"))
                .or_else(|| text(answer.get("error").and_then(|error| error.get("code"))))
                .or_else(|| text(answer.get("code")))
        });
    match code.as_deref() {
        Some("refresh_token_expired") => "refresh_token_expired",
        Some("refresh_token_reused") => "refresh_token_reused",
        Some("refresh_token_invalidated") => "refresh_token_invalidated",
        Some("invalid_grant") if status == StatusCode::BAD_REQUEST => "invalid_grant",
        _ => "other",
    }
}

/// Which transport failure kept a request from its answer, in fixed words.
pub(crate) fn transport_failure(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return "timed out";
    }
    let mut cause = std::error::Error::source(error);
    while let Some(error) = cause {
        if error.is::<native_tls::Error>() {
            return "TLS handshake failed";
        }
        // hyper-util's connector names a failed name lookup with this fixed message
        // (`ConnectError::dns`), whose type is not public.
        if error.to_string() == "dns error" {
            return "name lookup failed";
        }
        cause = error.source();
    }
    if error.is_connect() {
        "connection failed"
    } else {
        "request failed"
    }
}

/// A failed renewal as the proxy logs it, which the proxy's `AppError::upstream` reads from a
/// failure's error chain and leaves on its response for the log.
#[derive(Debug, Clone)]
pub(crate) struct RenewalFailure {
    pub(crate) login: RenewedLogin,
    /// The words in the line's parentheses.
    detail: String,
}

impl RenewalFailure {
    /// The failed renewal `error` answers, if it answers one ([`UpstreamFailure::CredentialRefresh`]).
    pub(crate) fn from_error(error: &anyhow::Error) -> Option<Self> {
        let Some(UpstreamFailure::CredentialRefresh(renewal)) =
            error.downcast_ref::<UpstreamFailure>()
        else {
            return None;
        };
        let reason = match &renewal.login {
            RenewedLogin::Static => match error.downcast_ref::<StaticLoginRenewalFailure>() {
                Some(failure) => format!(
                    "{}; {}",
                    failure.reason,
                    failure.last_renewed.as_deref().map_or_else(
                        || "last renewal unknown".to_string(),
                        |time| format!("last renewed {time}")
                    )
                ),
                None => "reason unknown".to_string(),
            },
            // Any other failure is no answer from the controller, or an answer the proxy could
            // not use as a lease.
            RenewedLogin::Leased(_) => match error.downcast_ref::<ControllerRefusal>() {
                Some(refusal) => format!(
                    "controller lease renewal refused, HTTP {}",
                    refusal.status.as_u16()
                ),
                None => "controller lease renewal failed".to_string(),
            },
        };
        Some(Self {
            login: renewal.login.clone(),
            detail: format!("after a 401 {}: {reason}", renewal.after),
        })
    }

    /// The log line. `managed_runs` says whether the proxy's static login serves managed runs
    /// only, as it does on a proxy with a controller, rather than every request.
    pub(crate) fn line(&self, managed_runs: bool) -> String {
        match self.login {
            RenewedLogin::Static => format!(
                "[proxy] the ChatGPT login could not be renewed ({}): {} fail until it is renewed",
                self.detail,
                if managed_runs {
                    "managed runs"
                } else {
                    "requests"
                }
            ),
            // Not only a ChatGPT login: the controller leases API keys and other logins too.
            RenewedLogin::Leased(_) => format!(
                "[proxy] a credential the controller leases could not be renewed ({})",
                self.detail
            ),
        }
    }
}

/// The logins whose failed renewal was logged within the last minute. The proxy keeps one, in
/// its state: each request renews its own copy of a login.
#[derive(Default)]
pub(crate) struct RenewalFailureLog(Mutex<HashMap<RenewedLogin, Instant>>);

impl RenewalFailureLog {
    /// Whether a failed renewal of `login` at `now` is logged: its first, then one a minute.
    pub(crate) fn admit(&self, login: &RenewedLogin, now: Instant) -> bool {
        let mut logged = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // Only logins logged within the last minute are kept, so the map stays small.
        logged.retain(|_, at| now.saturating_duration_since(*at) < LOG_INTERVAL);
        if logged.contains_key(login) {
            return false;
        }
        logged.insert(login.clone(), now);
        true
    }
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;
    use std::sync::Arc;

    use axum::{Router, routing::post};
    use reqwest::dns::{Name, Resolve, Resolving};

    use super::*;

    #[test]
    fn only_codes_codex_classifies_are_named() {
        for (status, body, code) in [
            (
                StatusCode::BAD_REQUEST,
                r#"{"error":"refresh_token_reused","error_description":"inert-refresh-echo was used"}"#,
                "refresh_token_reused",
            ),
            (
                StatusCode::UNAUTHORIZED,
                r#"{"error":{"code":"refresh_token_expired","message":"inert-refresh-echo"}}"#,
                "refresh_token_expired",
            ),
            (
                StatusCode::UNAUTHORIZED,
                r#" {"code":"Refresh_Token_Invalidated"} "#,
                "refresh_token_invalidated",
            ),
            (
                StatusCode::BAD_REQUEST,
                r#"{"error":"invalid_grant"}"#,
                "invalid_grant",
            ),
            // Codex classifies `invalid_grant` on a 400 only.
            (
                StatusCode::UNAUTHORIZED,
                r#"{"error":"invalid_grant"}"#,
                "other",
            ),
            // A code Codex does not classify is never named, nor one that echoes a token.
            (
                StatusCode::BAD_REQUEST,
                r#"{"error":"inert-refresh-echo"}"#,
                "other",
            ),
            (
                StatusCode::UNAUTHORIZED,
                r#"{"error":{"code":"token_expired"}}"#,
                "other",
            ),
            (StatusCode::BAD_REQUEST, "inert-refresh-echo", "other"),
            (StatusCode::INTERNAL_SERVER_ERROR, "", "other"),
        ] {
            assert_eq!(refusal_code(status, body), code, "{status} {body}");
        }
    }

    #[test]
    fn a_login_is_logged_once_a_minute() {
        let log = RenewalFailureLog::default();
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let leased = RenewedLogin::Leased("credential".into());
        assert!(log.admit(&RenewedLogin::Static, at(0)));
        // Another login has a minute of its own.
        assert!(log.admit(&leased, at(30)));
        assert!(!log.admit(&RenewedLogin::Static, at(59)));
        assert!(log.admit(&RenewedLogin::Static, at(60)));
        assert!(!log.admit(&leased, at(89)));
        assert!(log.admit(&leased, at(90)));
        assert!(!log.admit(&RenewedLogin::Static, at(119)));
        assert!(log.admit(&RenewedLogin::Static, at(120)));
    }

    #[test]
    fn a_leased_login_names_the_controller_status_and_nothing_else() {
        let renewal = || {
            UpstreamFailure::CredentialRefresh(Renewal::of_leased_login(
                "token_revoked",
                "credential",
            ))
        };
        let refused = anyhow::Error::new(ControllerRefusal::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "controller credentials returned 500: inert-controller-detail".into(),
        ))
        .context(renewal());
        let failure = RenewalFailure::from_error(&refused.context("request context")).unwrap();
        assert_eq!(failure.login, RenewedLogin::Leased("credential".into()));
        assert_eq!(
            failure.line(true),
            "[proxy] a credential the controller leases could not be renewed (after a 401 token_revoked: controller lease renewal refused, HTTP 500)"
        );
        let failed = anyhow::anyhow!("inert-controller-detail").context(renewal());
        assert_eq!(
            RenewalFailure::from_error(&failed).unwrap().line(true),
            "[proxy] a credential the controller leases could not be renewed (after a 401 token_revoked: controller lease renewal failed)"
        );
        assert!(RenewalFailure::from_error(&anyhow::anyhow!("token_expired")).is_none());
    }

    struct NoNames;

    impl Resolve for NoNames {
        fn resolve(&self, _: Name) -> Resolving {
            Box::pin(async { Err("no name resolves in this test".into()) })
        }
    }

    async fn loopback(app: Router) -> (SocketAddr, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (addr, server)
    }

    /// Every failure is a real one from a client the renewal could use, on loopback only.
    #[tokio::test]
    async fn transport_failures_are_named_by_kind() {
        let app = Router::new().route(
            "/slow",
            post(|| async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                "late"
            }),
        );
        let (addr, server) = loopback(app).await;
        let send = |client: reqwest::Client, url: String| async move {
            client.post(url).send().await.unwrap_err()
        };

        let lookup = reqwest::Client::builder()
            .dns_resolver(Arc::new(NoNames))
            .build()
            .unwrap();
        // No name resolves, so the lookup fails before any connection.
        let error = send(lookup, "https://sign-in.test/oauth/token".into()).await;
        assert_eq!(transport_failure(&error), "name lookup failed", "{error:?}");

        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);
        let error = send(reqwest::Client::new(), format!("http://{closed_addr}/")).await;
        assert_eq!(transport_failure(&error), "connection failed", "{error:?}");

        // A plain HTTP server cannot finish a TLS handshake.
        let error = send(reqwest::Client::new(), format!("https://{addr}/slow")).await;
        assert_eq!(
            transport_failure(&error),
            "TLS handshake failed",
            "{error:?}"
        );

        let slow = reqwest::Client::builder()
            .timeout(Duration::from_millis(30))
            .build()
            .unwrap();
        let error = send(slow, format!("http://{addr}/slow")).await;
        assert_eq!(transport_failure(&error), "timed out", "{error:?}");
        server.abort();
    }
}
