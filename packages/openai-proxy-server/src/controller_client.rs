use std::fmt;
use std::time::Duration;

use anyhow::{Result, bail};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How long a managed search waits for the controller's check before it is not run.
const WEB_SEARCH_CHECK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub struct ControllerClient {
    http: Client,
    base_url: String,
    credential_lease_bearer: String,
}

/// The managed job a search is for, from its verified token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSearchJob {
    pub project_id: Uuid,
    pub job_id: Uuid,
    pub lease_attempt: i32,
    pub run_id: Uuid,
}

/// The controller's answer before a managed job's searches run
/// (runtime-controller `managed_web_search`): how many may run, the message's
/// limit, and why fewer may run than were asked (`off`, `ended`, `undecided`
/// or `used`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSearchClaim {
    pub granted: u32,
    pub limit: u32,
    #[serde(default)]
    pub refused: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CredentialResponse {
    pub credential_id: Option<String>,
    pub kind: String,
    pub access_token: Option<String>,
    pub account_id: Option<String>,
    pub openai_api_key: Option<String>,
    pub provider: Option<String>,
    pub upstream_endpoint: Option<String>,
    pub default_model: Option<String>,
    /// Set when the controller allows this lease exactly one model (the
    /// managed lane). Absent from controllers that predate it.
    pub pinned_model: Option<String>,
    pub auth_mode: Option<String>,
    pub code_assist_project: Option<String>,
    pub lease_expires_in_seconds: Option<u64>,
    pub renewal_authority: Option<String>,
}

/// Only a status and fixed hints can leave the lease client. A failed
/// controller request may echo credential material in its response.
#[derive(Debug)]
pub(crate) struct ControllerRefusal {
    pub(crate) status: StatusCode,
    message: String,
}

impl ControllerRefusal {
    pub(crate) fn new(status: StatusCode, message: String) -> Self {
        Self { status, message }
    }

    /// The same refusal under `message`, for a caller that rewords it.
    pub(crate) fn reworded(&self, message: String) -> Self {
        Self::new(self.status, message)
    }
}

impl fmt::Display for ControllerRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ControllerRefusal {}

impl ControllerClient {
    pub fn new(base_url: impl Into<String>, credential_lease_bearer: impl Into<String>) -> Self {
        Self {
            http: Client::new(),
            base_url: base_url.into(),
            credential_lease_bearer: credential_lease_bearer.into(),
        }
    }

    /// A valid signed grant can survive a change to the space policy. Only
    /// the controller's explicit no-content response authorizes managed use.
    pub(crate) async fn space_allows_managed_ai(&self, project_id: Uuid) -> Result<bool> {
        let url = reqwest::Url::parse(&format!(
            "{}/internal/managed-ai/authorize",
            self.base_url.trim_end_matches('/')
        ))?;
        let response = self
            .http
            .post(url.clone())
            .bearer_auth(&self.credential_lease_bearer)
            .timeout(Duration::from_secs(5))
            .json(&serde_json::json!({"projectId": project_id}))
            .send()
            .await?;
        if response.url() != &url {
            bail!("space AI authorization was redirected");
        }
        match response.status() {
            StatusCode::NO_CONTENT => Ok(true),
            StatusCode::FORBIDDEN => Ok(false),
            _ => bail!("space AI authorization unavailable"),
        }
    }

    /// Each successful claim spends one attempt. A lost answer must never be
    /// retried or treated as permission to send. Never forward a controller body.
    pub(crate) async fn claim_persistent_model_request(
        &self,
        job: &crate::persistent::PersistentJob,
    ) -> Result<crate::persistent::PersistentDecision> {
        let url = format!(
            "{}/internal/persistent-model-request/claim",
            self.base_url.trim_end_matches('/')
        );
        let response = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?
            .post(url)
            .bearer_auth(&self.credential_lease_bearer)
            .timeout(Duration::from_secs(5))
            .json(job)
            .send()
            .await?;
        if response.status() != StatusCode::OK {
            bail!("controller Persistent allowance check failed");
        }
        Ok(response.json().await?)
    }

    pub async fn verify_credential_lease_protocol(&self) -> Result<()> {
        let response = self
            .http
            .get(format!("{}/healthz", self.base_url.trim_end_matches('/')))
            .timeout(Duration::from_secs(2))
            .send()
            .await?;
        if !response.status().is_success() {
            bail!(
                "controller health returned {} while probing credential lease protocol",
                response.status()
            );
        }
        let version = response
            .headers()
            .get("x-instafy-credential-lease-protocol")
            .and_then(|value| value.to_str().ok());
        if version != Some("1") {
            bail!("controller does not support credential lease protocol 1");
        }
        Ok(())
    }

    pub async fn fetch_credential(&self, credential_id: &str) -> Result<CredentialResponse> {
        self.fetch_credential_request(credential_id, false).await
    }

    pub async fn renew_credential_after_rejection(
        &self,
        credential_id: &str,
    ) -> Result<CredentialResponse> {
        self.fetch_credential_request(credential_id, true).await
    }

    async fn fetch_credential_request(
        &self,
        credential_id: &str,
        renew_after_rejection: bool,
    ) -> Result<CredentialResponse> {
        let mut url = format!(
            "{}/internal/credentials/{}",
            self.base_url.trim_end_matches('/'),
            credential_id.trim()
        );
        if renew_after_rejection {
            url.push_str("?forceRefresh=true");
        }
        let response = self
            .http
            .get(url)
            .bearer_auth(&self.credential_lease_bearer)
            .header("accept", "application/json")
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            let mut message = format!("controller credentials returned {status}");
            if status == StatusCode::NOT_FOUND {
                // Both hints are used by clients to distinguish a revoked
                // personal connection from an unconfigured managed lane.
                message.push_str(if credential_id == crate::proxy::MANAGED_AI_CREDENTIAL_ID {
                    ": check managed AI and MANAGED_AI_OPENAI_API_KEY on the controller"
                } else {
                    ": credential not found. Reconnect a credential and retry."
                });
            } else if status == StatusCode::BAD_REQUEST {
                const LEGACY_GOOGLE: &str = "This Gemini connection used Google login, which is no longer supported. Replace it with a Gemini API key.";
                if let Ok(body) = response.json::<serde_json::Value>().await
                    && body["message"] == LEGACY_GOOGLE
                {
                    message.push_str(": ");
                    message.push_str(LEGACY_GOOGLE);
                }
            }
            return Err(ControllerRefusal::new(status, message).into());
        }

        let payload = response.json::<CredentialResponse>().await?;
        Ok(payload)
    }

    /// Report a BYOC subscription-usage snapshot for `credential_id` to the
    /// controller. Authenticated with the same credential-lease bearer as
    /// `fetch_credential*`. This is invoked fire-and-forget from the proxy, so
    /// the caller is responsible for swallowing errors; we still surface them
    /// here so a debug log can name the cause.
    pub async fn post_credential_usage(
        &self,
        credential_id: &str,
        snapshot: &serde_json::Value,
    ) -> Result<()> {
        let url = format!(
            "{}/internal/credentials/{}/usage",
            self.base_url.trim_end_matches('/'),
            credential_id.trim()
        );
        let response = self
            .http
            .post(url)
            .bearer_auth(&self.credential_lease_bearer)
            .header("content-type", "application/json")
            // Bound each best-effort report: a slow/degraded controller must not
            // let a detached task (and its socket) linger indefinitely.
            .timeout(Duration::from_secs(5))
            .json(snapshot)
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            bail!("controller credential usage returned {}: {}", status, text);
        }

        Ok(())
    }

    /// Asks the controller whether `searches` of a managed job's searches may
    /// run, as the check `claim_id`: it counts a message's searches across its
    /// jobs, and refuses them while its `MANAGED_AI_NATIVE_WEB_SEARCH` is off.
    /// The same check asked again takes nothing more.
    pub async fn claim_managed_web_searches(
        &self,
        job: &ManagedSearchJob,
        claim_id: Uuid,
        searches: u32,
    ) -> Result<ManagedSearchClaim> {
        let response = self
            .managed_web_search_request("claim", job, claim_id, ("searches", searches))
            .await?;
        if !response.status().is_success() {
            bail!("controller web search check returned {}", response.status());
        }
        Ok(response.json::<ManagedSearchClaim>().await?)
    }

    /// Tells the controller that `ran` of the check's searches ran: the rest
    /// go back to the message. A check whose answer was never read is settled
    /// with none, so it takes nothing even if it lands afterwards. Settling
    /// again changes nothing more.
    pub async fn settle_managed_web_searches(
        &self,
        job: &ManagedSearchJob,
        claim_id: Uuid,
        ran: u32,
    ) -> Result<()> {
        let response = self
            .managed_web_search_request("settle", job, claim_id, ("ran", ran))
            .await?;
        if !response.status().is_success() {
            bail!(
                "controller web search settle returned {}",
                response.status()
            );
        }
        Ok(())
    }

    async fn managed_web_search_request(
        &self,
        operation: &str,
        job: &ManagedSearchJob,
        claim_id: Uuid,
        (field, count): (&str, u32),
    ) -> Result<reqwest::Response> {
        let url = format!(
            "{}/internal/managed-web-search/{operation}",
            self.base_url.trim_end_matches('/')
        );
        let mut body = serde_json::to_value(job)?;
        body["claimId"] = serde_json::json!(claim_id);
        body[field] = serde_json::json!(count);
        Ok(self
            .http
            .post(url)
            .bearer_auth(&self.credential_lease_bearer)
            .header("accept", "application/json")
            .timeout(WEB_SEARCH_CHECK_TIMEOUT)
            .json(&body)
            .send()
            .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::{Arc, Mutex};

    use axum::extract::{OriginalUri, State};
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::{Json, Router};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;

    #[derive(Clone, Default)]
    struct Requests(Arc<Mutex<Vec<(String, String)>>>);

    async fn credential_handler(
        State(requests): State<Requests>,
        OriginalUri(uri): OriginalUri,
        headers: HeaderMap,
    ) -> Json<Value> {
        let authorization = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        requests
            .0
            .lock()
            .expect("request lock")
            .push((uri.to_string(), authorization));
        Json(json!({
            "kind": "codex_auth_json",
            "accessToken": "test-access-token",
            "accountId": "acct_test",
            "provider": "openai"
        }))
    }

    async fn health_handler() -> impl IntoResponse {
        (
            axum::http::StatusCode::OK,
            [("x-instafy-credential-lease-protocol", "1")],
        )
    }

    #[tokio::test]
    async fn fetch_credential_can_request_forced_refresh() -> Result<()> {
        let requests = Requests::default();
        let app = Router::new()
            .route("/healthz", get(health_handler))
            .route(
                "/internal/credentials/:credential_id",
                get(credential_handler),
            )
            .with_state(requests.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = ControllerClient::new(format!("http://{addr}"), "credential-lease-token");
        client.verify_credential_lease_protocol().await?;
        let _ = client.fetch_credential("cred-123").await?;
        let _ = client.renew_credential_after_rejection("cred-123").await?;

        let paths = requests.0.lock().expect("request lock").clone();
        assert_eq!(
            paths,
            vec![
                (
                    "/internal/credentials/cred-123".to_string(),
                    "Bearer credential-lease-token".to_string(),
                ),
                (
                    "/internal/credentials/cred-123?forceRefresh=true".to_string(),
                    "Bearer credential-lease-token".to_string(),
                ),
            ]
        );

        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn missing_credential_lease_protocol_fails_closed() -> Result<()> {
        let app = Router::new().route("/healthz", get(|| async { axum::http::StatusCode::OK }));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let client = ControllerClient::new(format!("http://{addr}"), "credential-lease-token");
        assert!(
            client
                .verify_credential_lease_protocol()
                .await
                .expect_err("old controller must be incompatible")
                .to_string()
                .contains("does not support credential lease protocol 1")
        );
        server.abort();
        Ok(())
    }
}
