//! Offline HTTP contract tests: every credential is inert and every upstream is loopback.
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use anyhow::Result;
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use openai_proxy_server::{auth::Credentials, proxy::run_proxy_with_shutdown};
use serde_json::{Value, json};
use serial_test::serial;
use tokio::net::TcpListener;

struct EnvGuard(Vec<(String, Option<String>)>);
impl EnvGuard {
    fn isolated() -> Self {
        let mut guard = Self(Vec::new());
        for key in [
            "PROXY_CONTROLLER_BASE_URL",
            "CONTROLLER_BASE_URL",
            "PROXY_REQUIRE_CONTROLLER_AUTH",
            "PROXY_REQUIRE_CREDENTIAL_CLAIM",
            "CODEX_DEBUG_HTTP",
            "PROXY_DEBUG_STREAM",
        ] {
            guard.set(key, "");
        }
        guard
    }
    fn set(&mut self, key: &str, value: &str) {
        self.0.push((key.into(), std::env::var(key).ok()));
        unsafe {
            std::env::set_var(key, value);
        }
    }
}
impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in self.0.iter().rev() {
            unsafe {
                match value {
                    Some(value) => std::env::set_var(key, value),
                    None => std::env::remove_var(key),
                }
            }
        }
    }
}
struct Server(tokio::task::JoinHandle<()>);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone)]
struct Reply {
    status: StatusCode,
    body: String,
    retry_after: Option<&'static str>,
    headers: Vec<(&'static str, &'static str)>,
}
impl Reply {
    fn error(status: StatusCode) -> Self {
        Self { status, body: json!({"error":{"message":"private-token controller credential lease renewal failed token_expired"}}).to_string(), retry_after: None, headers: Vec::new() }
    }
    fn success() -> Self {
        Self { status: StatusCode::OK, body: json!({"id":"response-local", "model":"fixture-model", "status":"completed", "output":[{"type":"message", "role":"assistant", "content":[{"type":"output_text", "text":"local answer"}]}]}).to_string(), retry_after: None, headers: Vec::new() }
    }
}
#[derive(Clone)]
struct Mock {
    replies: Arc<Mutex<VecDeque<Reply>>>,
    calls: Arc<AtomicUsize>,
    auth: Arc<Mutex<Vec<String>>>,
}
async fn upstream(State(mock): State<Mock>, headers: HeaderMap) -> axum::response::Response {
    mock.calls.fetch_add(1, Ordering::SeqCst);
    mock.auth.lock().unwrap().push(
        headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .into(),
    );
    let reply = mock
        .replies
        .lock()
        .unwrap()
        .pop_front()
        .expect("unexpected additional upstream attempt");
    let mut response = (reply.status, reply.body).into_response();
    if let Some(value) = reply.retry_after {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, value.parse().unwrap());
    }
    for (name, value) in reply.headers {
        response.headers_mut().insert(name, value.parse().unwrap());
    }
    response
}
async fn mock_server(replies: Vec<Reply>) -> Result<(String, Mock, Server)> {
    let mock = Mock {
        replies: Arc::new(Mutex::new(replies.into())),
        calls: Arc::new(AtomicUsize::new(0)),
        auth: Arc::new(Mutex::new(Vec::new())),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}/v1/responses", listener.local_addr()?);
    let app = Router::new()
        .route("/v1/responses", post(upstream))
        .route("/v1/alpha/search", post(upstream))
        .route("/v1/audio/speech", post(upstream))
        .route("/v1/audio/transcriptions", post(upstream))
        .with_state(mock.clone());
    let server = Server(tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    }));
    Ok((endpoint, mock, server))
}
async fn proxy(credentials: Credentials) -> Result<(SocketAddr, Server)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    drop(listener);
    let server = Server(tokio::spawn(async move {
        run_proxy_with_shutdown(addr, Some(credentials), std::future::pending::<()>())
            .await
            .unwrap();
    }));
    for _ in 0..100 {
        if reqwest::get(format!("http://{addr}/healthz")).await.is_ok() {
            return Ok((addr, server));
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    anyhow::bail!("local proxy did not start")
}
fn api_credentials(endpoint: String) -> Credentials {
    Credentials::ApiKey {
        key: "inert-fixture-key".into(),
        endpoint: Some(endpoint),
        default_model: None,
    }
}
fn chatgpt_credentials(refresh: bool) -> Credentials {
    Credentials::ChatGpt {
        access_token: "inert-old-access".into(),
        refresh_token: refresh.then(|| "inert-refresh".into()),
        account_id: None,
        default_model: None,
        auth_path: None,
    }
}
async fn request(addr: SocketAddr) -> Result<reqwest::Response> {
    Ok(reqwest::Client::new()
        .post(format!("http://{addr}/v1/responses"))
        .json(&json!({"model":"fixture-model", "input":"local test", "stream":false}))
        .send()
        .await?)
}
async fn assert_error(
    response: reqwest::Response,
    status: StatusCode,
    retryable: bool,
    code: &str,
) -> Result<()> {
    assert_error_envelope(response, status, "upstream_error", retryable, code).await?;
    Ok(())
}
async fn assert_error_envelope(
    response: reqwest::Response,
    status: StatusCode,
    error_type: &str,
    retryable: bool,
    code: &str,
) -> Result<Value> {
    assert_eq!(response.status(), status);
    let body: Value = response.json().await?;
    assert_eq!(body["error"]["type"], error_type);
    assert_eq!(body["error"]["retryable"], retryable);
    assert_eq!(body["error"]["code"], code);
    let serialized = body.to_string();
    for private in [
        "private-token",
        "inert-old-access",
        "inert-refresh",
        "127.0.0.1",
        "controller credential lease renewal failed",
    ] {
        assert!(
            !serialized.contains(private),
            "provider details leaked: {body}"
        );
    }
    Ok(body)
}

#[tokio::test]
#[serial]
async fn http_statuses_are_preserved_without_proxy_retry_or_body_reflection() -> Result<()> {
    let _env = EnvGuard::isolated();
    for (status, retryable, code) in [
        (StatusCode::BAD_REQUEST, false, "upstream_http_error"),
        (
            StatusCode::UNAUTHORIZED,
            false,
            "upstream_authentication_error",
        ),
        (StatusCode::FORBIDDEN, false, "upstream_access_denied"),
        (StatusCode::TOO_MANY_REQUESTS, true, "upstream_rate_limit"),
        (StatusCode::SERVICE_UNAVAILABLE, true, "upstream_http_error"),
    ] {
        let (endpoint, mock, _upstream) = mock_server(vec![Reply::error(status)]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        assert_error(request(addr).await?, status, retryable, code).await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn temporary_failure_preserves_retry_after_and_next_attempt_recovers() -> Result<()> {
    let _env = EnvGuard::isolated();
    for status in [
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::SERVICE_UNAVAILABLE,
    ] {
        let mut failure = Reply::error(status);
        failure.retry_after = Some("2");
        let (endpoint, mock, _upstream) = mock_server(vec![failure, Reply::success()]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        let response = request(addr).await?;
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::RETRY_AFTER], "2");
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
        assert_eq!(request(addr).await?.status(), StatusCode::OK);
        assert_eq!(mock.calls.load(Ordering::SeqCst), 2);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn rate_limit_retry_after_is_forwarded_derived_or_defaulted() -> Result<()> {
    let _env = EnvGuard::isolated();
    // OpenAI often answers 429 without Retry-After but with x-ratelimit-reset-* durations.
    for (retry_after, headers, expected) in [
        (Some("7"), vec![("x-ratelimit-reset-tokens", "6s")], "7"),
        (None, vec![("x-ratelimit-reset-tokens", "6s")], "6"),
        (
            None,
            vec![
                ("x-ratelimit-reset-requests", "1s"),
                ("x-ratelimit-reset-tokens", "1m2.5s"),
            ],
            "30",
        ),
        // The bucket at zero refused, whatever the other bucket's reset.
        (
            None,
            vec![
                ("x-ratelimit-remaining-requests", "12"),
                ("x-ratelimit-remaining-tokens", "0"),
                ("x-ratelimit-reset-requests", "20s"),
                ("x-ratelimit-reset-tokens", "6s"),
            ],
            "6",
        ),
        (
            None,
            vec![
                ("x-ratelimit-remaining-requests", "0"),
                ("x-ratelimit-remaining-tokens", "5000"),
                ("x-ratelimit-reset-requests", "8s"),
                ("x-ratelimit-reset-tokens", "20s"),
            ],
            "8",
        ),
        (
            None,
            vec![
                ("x-ratelimit-remaining-requests", "0"),
                ("x-ratelimit-remaining-tokens", "0"),
                ("x-ratelimit-reset-requests", "8s"),
                ("x-ratelimit-reset-tokens", "20s"),
            ],
            "20",
        ),
        (
            None,
            vec![
                ("x-ratelimit-reset-requests", "8s"),
                ("x-ratelimit-reset-tokens", "20s"),
            ],
            "20",
        ),
        // With no bucket at zero, neither is trusted on its own and the later reset is used.
        (
            None,
            vec![
                ("x-ratelimit-remaining-requests", "12"),
                ("x-ratelimit-remaining-tokens", "5000"),
                ("x-ratelimit-reset-requests", "20s"),
                ("x-ratelimit-reset-tokens", "6s"),
            ],
            "20",
        ),
        // A reset of up to five minutes is waited out, bounded to the longest derived delay.
        (
            None,
            vec![
                ("x-ratelimit-remaining-requests", "12"),
                ("x-ratelimit-remaining-tokens", "0"),
                ("x-ratelimit-reset-tokens", "5m0s"),
            ],
            "30",
        ),
        (None, vec![], "5"),
    ] {
        let mut failure = Reply::error(StatusCode::TOO_MANY_REQUESTS);
        failure.retry_after = retry_after;
        failure.headers = headers;
        let (endpoint, mock, _upstream) = mock_server(vec![failure]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        let response = request(addr).await?;
        assert_eq!(response.headers()[header::RETRY_AFTER], expected);
        assert_error(
            response,
            StatusCode::TOO_MANY_REQUESTS,
            true,
            "upstream_rate_limit",
        )
        .await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    // Quota exhaustion stays terminal and gets no retry hint, even when reset headers are present.
    let mut quota = Reply::error(StatusCode::TOO_MANY_REQUESTS);
    quota.body =
        json!({"error":{"code":"insufficient_quota", "message":"private-token"}}).to_string();
    quota.headers = vec![("x-ratelimit-reset-tokens", "6s")];
    let (endpoint, mock, _upstream) = mock_server(vec![quota]).await?;
    let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
    let response = request(addr).await?;
    assert!(response.headers().get(header::RETRY_AFTER).is_none());
    assert_error(
        response,
        StatusCode::PAYMENT_REQUIRED,
        false,
        "upstream_insufficient_quota",
    )
    .await?;
    assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
#[serial]
async fn rate_limit_window_longer_than_five_minutes_is_terminal() -> Result<()> {
    let _env = EnvGuard::isolated();
    // A bucket at zero that needs more than five minutes to refill, such as a daily limit, cannot
    // recover within the client's retries, so the proxy withdraws the retry instead of sending
    // the client to sleep through it.
    for headers in [
        vec![
            ("x-ratelimit-remaining-requests", "0"),
            ("x-ratelimit-remaining-tokens", "5000"),
            ("x-ratelimit-reset-requests", "13h20m0s"),
            ("x-ratelimit-reset-tokens", "6s"),
        ],
        vec![
            ("x-ratelimit-remaining-requests", "12"),
            ("x-ratelimit-remaining-tokens", "0"),
            ("x-ratelimit-reset-requests", "1s"),
            ("x-ratelimit-reset-tokens", "13h20m0s"),
        ],
        vec![
            ("x-ratelimit-remaining-tokens", "0"),
            ("x-ratelimit-reset-tokens", "5m1s"),
        ],
    ] {
        let mut failure = Reply::error(StatusCode::TOO_MANY_REQUESTS);
        failure.headers = headers;
        let (endpoint, mock, _upstream) = mock_server(vec![failure]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        let response = request(addr).await?;
        assert!(response.headers().get(header::RETRY_AFTER).is_none());
        assert_error(
            response,
            StatusCode::TOO_MANY_REQUESTS,
            false,
            "upstream_rate_limit",
        )
        .await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn plan_usage_limits_are_terminal_and_keep_the_provider_type() -> Result<()> {
    let _env = EnvGuard::isolated();
    // No wait within a turn lifts a ChatGPT plan limit, so the client must not retry it. Codex
    // recognises these error types in a 429 body and reports the plan limit with its reset time.
    for (field, provider_type, code) in [
        (
            "type",
            "usage_limit_reached",
            "upstream_usage_limit_reached",
        ),
        (
            "code",
            "usage_limit_reached",
            "upstream_usage_limit_reached",
        ),
        ("type", "usage_not_included", "upstream_usage_not_included"),
    ] {
        let mut limit = Reply::error(StatusCode::TOO_MANY_REQUESTS);
        let mut body = json!({"error":{"message":"private-token", "plan_type":"plus", "resets_at":1_900_000_000}});
        body["error"][field] = json!(provider_type);
        limit.body = body.to_string();
        limit.retry_after = Some("7");
        limit.headers = vec![("x-ratelimit-reset-tokens", "6s")];
        let (endpoint, mock, _upstream) = mock_server(vec![limit]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        let response = request(addr).await?;
        assert!(response.headers().get(header::RETRY_AFTER).is_none());
        let body = assert_error_envelope(
            response,
            StatusCode::TOO_MANY_REQUESTS,
            provider_type,
            false,
            code,
        )
        .await?;
        assert_eq!(body["error"]["resets_at"], 1_900_000_000);
        assert!(body["error"].get("plan_type").is_none(), "{body}");
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn malformed_success_and_connection_failure_are_retryable_gateway_errors() -> Result<()> {
    let _env = EnvGuard::isolated();
    for body in ["private-token invalid JSON", "{}"] {
        let (endpoint, mock, _upstream) = mock_server(vec![Reply {
            status: StatusCode::OK,
            body: body.into(),
            retry_after: None,
            headers: Vec::new(),
        }])
        .await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        assert_error(
            request(addr).await?,
            StatusCode::BAD_GATEWAY,
            true,
            "upstream_invalid_response",
        )
        .await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    let closed = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}/v1/responses", closed.local_addr()?);
    drop(closed);
    let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
    assert_error(
        request(addr).await?,
        StatusCode::BAD_GATEWAY,
        true,
        "upstream_transport_error",
    )
    .await?;
    Ok(())
}

#[tokio::test]
#[serial]
async fn structured_http_and_stream_quota_exhaustion_are_terminal() -> Result<()> {
    let mut env = EnvGuard::isolated();
    for field in ["code", "type"] {
        let mut quota = Reply::error(StatusCode::TOO_MANY_REQUESTS);
        let mut body = json!({"error":{"code":null, "message":"private-token"}});
        body["error"][field] = json!("insufficient_quota");
        quota.body = body.to_string();
        let (endpoint, mock, _upstream) = mock_server(vec![quota]).await?;
        let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
        assert_error(
            request(addr).await?,
            StatusCode::PAYMENT_REQUIRED,
            false,
            "upstream_insufficient_quota",
        )
        .await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    for (code, expected_status, retryable, expected_code) in [
        (
            "insufficient_quota",
            StatusCode::PAYMENT_REQUIRED,
            false,
            "upstream_insufficient_quota",
        ),
        (
            "invalid_api_key",
            StatusCode::UNAUTHORIZED,
            false,
            "upstream_authentication_error",
        ),
        (
            "rate_limit_exceeded",
            StatusCode::TOO_MANY_REQUESTS,
            true,
            "upstream_rate_limit",
        ),
        (
            "usage_limit_reached",
            StatusCode::TOO_MANY_REQUESTS,
            false,
            "upstream_usage_limit_reached",
        ),
        (
            "unknown_provider_failure",
            StatusCode::BAD_GATEWAY,
            true,
            "upstream_stream_error",
        ),
    ] {
        let body = format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({"type":"response.failed", "response":{"error":{"code":code, "message":"private-token"}}})
        );
        let (endpoint, mock, _upstream) = mock_server(vec![Reply {
            status: StatusCode::OK,
            body,
            retry_after: None,
            headers: Vec::new(),
        }])
        .await?;
        env.set("CODEX_PROXY_CHATGPT_ENDPOINT", &endpoint);
        let (addr, _proxy) = proxy(chatgpt_credentials(false)).await?;
        let response = request(addr).await?;
        // A stream failure carries no provider headers, so a rate limit gets the default delay.
        assert_eq!(
            response
                .headers()
                .get(header::RETRY_AFTER)
                .map(|value| value.to_str().unwrap()),
            (code == "rate_limit_exceeded").then_some("5")
        );
        let error_type = if code == "usage_limit_reached" {
            code
        } else {
            "upstream_error"
        };
        assert_error_envelope(
            response,
            expected_status,
            error_type,
            retryable,
            expected_code,
        )
        .await?;
        assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn chatgpt_refresh_is_once_and_preserves_terminal_failure_or_recovery() -> Result<()> {
    let mut env = EnvGuard::isolated();
    for (refresh_succeeds, final_succeeds) in [(true, true), (true, false), (false, false)] {
        let refresh_reply = if refresh_succeeds {
            Reply {
                status: StatusCode::OK,
                body: json!({"access_token":"inert-new-access"}).to_string(),
                retry_after: None,
                headers: Vec::new(),
            }
        } else {
            Reply::error(StatusCode::UNAUTHORIZED)
        };
        let (refresh_endpoint, refresh_mock, _refresh_server) =
            mock_server(vec![refresh_reply]).await?;
        env.set("CODEX_REFRESH_TOKEN_URL_OVERRIDE", &refresh_endpoint);
        let mut replies = vec![Reply::error(StatusCode::UNAUTHORIZED)];
        if refresh_succeeds {
            replies.push(if final_succeeds {
                Reply {
                    status: StatusCode::OK,
                    body: include_str!("fixtures/responses_success.sse").into(),
                    retry_after: None,
                    headers: Vec::new(),
                }
            } else {
                Reply::error(StatusCode::UNAUTHORIZED)
            });
        }
        let (endpoint, mock, _upstream) = mock_server(replies).await?;
        env.set("CODEX_PROXY_CHATGPT_ENDPOINT", &endpoint);
        let (addr, _proxy) = proxy(chatgpt_credentials(true)).await?;
        let response = request(addr).await?;
        if final_succeeds {
            assert_eq!(response.status(), StatusCode::OK);
        } else if refresh_succeeds {
            assert_error(
                response,
                StatusCode::UNAUTHORIZED,
                false,
                "upstream_authentication_error",
            )
            .await?;
        } else {
            assert_error(
                response,
                StatusCode::FAILED_DEPENDENCY,
                false,
                "upstream_credential_refresh_failed",
            )
            .await?;
        }
        assert_eq!(refresh_mock.calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            mock.calls.load(Ordering::SeqCst),
            if refresh_succeeds { 2 } else { 1 }
        );
        let auth = mock.auth.lock().unwrap();
        assert_eq!(auth[0], "Bearer inert-old-access");
        if refresh_succeeds {
            assert_eq!(auth[1], "Bearer inert-new-access");
        }
    }
    Ok(())
}

#[tokio::test]
#[serial]
async fn forbidden_chatgpt_request_does_not_refresh_even_with_expired_token_text() -> Result<()> {
    let mut env = EnvGuard::isolated();
    let (refresh_endpoint, refresh_mock, _refresh_server) = mock_server(vec![]).await?;
    env.set("CODEX_REFRESH_TOKEN_URL_OVERRIDE", &refresh_endpoint);
    let (endpoint, mock, _upstream) =
        mock_server(vec![Reply::error(StatusCode::FORBIDDEN)]).await?;
    env.set("CODEX_PROXY_CHATGPT_ENDPOINT", &endpoint);
    let (addr, _proxy) = proxy(chatgpt_credentials(true)).await?;
    assert_error(
        request(addr).await?,
        StatusCode::FORBIDDEN,
        false,
        "upstream_access_denied",
    )
    .await?;
    assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
    assert_eq!(refresh_mock.calls.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
#[serial]
async fn audio_routes_preserve_typed_status_retry_headers_and_safe_errors() -> Result<()> {
    let _env = EnvGuard::isolated();
    for route in ["speech", "transcriptions"] {
        for (status, retryable, code) in [
            (
                StatusCode::UNAUTHORIZED,
                false,
                "upstream_authentication_error",
            ),
            (StatusCode::FORBIDDEN, false, "upstream_access_denied"),
            (StatusCode::TOO_MANY_REQUESTS, true, "upstream_rate_limit"),
            (StatusCode::SERVICE_UNAVAILABLE, true, "upstream_http_error"),
        ] {
            let mut failure = Reply::error(status);
            failure.retry_after = Some("3");
            let (endpoint, mock, _upstream) = mock_server(vec![failure]).await?;
            let (addr, _proxy) = proxy(api_credentials(endpoint)).await?;
            let request = reqwest::Client::new().post(format!("http://{addr}/v1/audio/{route}"));
            let response = if route == "speech" {
                request
                    .json(&json!({"model":"inert", "input":"hello"}))
                    .send()
                    .await?
            } else {
                request
                    .header("content-type", "audio/wav")
                    .body("inert audio")
                    .send()
                    .await?
            };
            if retryable {
                assert_eq!(response.headers()[header::RETRY_AFTER], "3");
            } else {
                assert!(response.headers().get(header::RETRY_AFTER).is_none());
            }
            assert_error(response, status, retryable, code).await?;
            assert_eq!(mock.calls.load(Ordering::SeqCst), 1);
        }
    }
    Ok(())
}

/// Set in the child process of the test below.
const RENEWAL_LOG_CHILD: &str = "PROXY_UPSTREAM_FAILURES_RENEWAL_LOG_CHILD";

#[test]
#[serial]
fn a_failed_renewal_is_logged_once_a_minute_with_its_kind_and_nothing_from_the_login() -> Result<()>
{
    if std::env::var(RENEWAL_LOG_CHILD).is_ok() {
        return tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(fail_renewals());
    }
    // The child's stderr holds only its own proxies' log.
    let output = std::process::Command::new(std::env::current_exe()?)
        .env_clear()
        .env(RENEWAL_LOG_CHILD, "1")
        .env("TMPDIR", std::env::temp_dir())
        .args([
            "--exact",
            "a_failed_renewal_is_logged_once_a_minute_with_its_kind_and_nothing_from_the_login",
            "--nocapture",
        ])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success() && stdout.contains("test result: ok. 1 passed"),
        "{stdout}\n{stderr}"
    );
    let lines = stderr
        .lines()
        .filter(|line| line.contains("could not be renewed"))
        .collect::<Vec<_>>();
    assert_eq!(
        lines,
        [
            // Two requests within the minute, one line.
            "[proxy] the ChatGPT login could not be renewed (after a 401 token_expired: HTTP 400 refresh_token_reused; last renewed 2026-11-25T14:39Z): requests fail until it is renewed",
            "[proxy] the ChatGPT login could not be renewed (after a 401 token_revoked: HTTP 401 other; last renewed 2026-11-25T14:39Z): requests fail until it is renewed",
            "[proxy] the ChatGPT login could not be renewed (after a 401 token_expired: the renewed login could not be saved; last renewal unknown): requests fail until it is renewed",
            "[proxy] the ChatGPT login could not be renewed (after a 401 token_expired: sign-in service connection failed; last renewed 2026-11-25T14:39Z): requests fail until it is renewed",
            // With a controller, the proxy's own login serves managed runs only.
            "[proxy] the ChatGPT login could not be renewed (after a 401 token_expired: HTTP 401 refresh_token_expired; last renewed 2026-11-25T14:39Z): managed runs fail until it is renewed",
            // Credentials the controller leases: two API keys, then a ChatGPT login's search.
            "[proxy] a credential the controller leases could not be renewed (after a 401 token_expired: controller lease renewal refused, HTTP 424)",
            "[proxy] a credential the controller leases could not be renewed (after a 401 token_revoked: controller lease renewal failed)",
            "[proxy] a credential the controller leases could not be renewed (after a 401 token_invalidated: controller lease renewal refused, HTTP 424)",
        ],
        "{stderr}"
    );
    // Nothing from the login, the lease or an answer, which may echo what it was sent.
    for private in ["inert-", "acct_inert", "already used", "unknown_echo"] {
        assert!(!stderr.contains(private), "{private}: {stderr}");
    }
    Ok(())
}

/// The login file the child's proxies start on, renewed at 14:39:24 on Nov 25, with inert
/// tokens and nothing personal.
struct LoginFile(std::path::PathBuf);
impl LoginFile {
    fn new() -> Result<Self> {
        let dir =
            std::env::temp_dir().join(format!("instafy-proxy-renewal-log-{}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        std::fs::write(
            dir.join("auth.json"),
            json!({
                "auth_mode": "chatgpt",
                "last_refresh": "2026-11-25T14:39:24.123456789Z",
                "tokens": {
                    "id_token": "inert-id",
                    "access_token": "inert-old-access",
                    "refresh_token": "inert-refresh",
                    "account_id": "acct_inert",
                },
            })
            .to_string(),
        )?;
        Ok(Self(dir))
    }
    fn credentials(&self) -> Result<Credentials> {
        openai_proxy_server::auth::load_credentials(Some(&self.0.join("auth.json")))
    }
}
impl Drop for LoginFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn reply(status: StatusCode, body: &str) -> Reply {
    Reply {
        status,
        body: body.into(),
        retry_after: None,
        headers: Vec::new(),
    }
}

/// The upstream's 401 for an access token of `kind`.
fn refused_token(kind: &str) -> Reply {
    reply(
        StatusCode::UNAUTHORIZED,
        &json!({"error":{"code":kind, "message":"Your authentication token is no longer valid."}})
            .to_string(),
    )
}

/// Sends `requests` requests through a proxy on `credentials` whose renewal goes to
/// `refresh_endpoint`, each refused by the upstream as `kind` and answered with today's 424.
async fn send_until_renewal_fails(
    env: &mut EnvGuard,
    credentials: Credentials,
    refresh_endpoint: &str,
    kind: &str,
    requests: usize,
) -> Result<()> {
    env.set("CODEX_REFRESH_TOKEN_URL_OVERRIDE", refresh_endpoint);
    let (endpoint, mock, _upstream) = mock_server(vec![refused_token(kind); requests]).await?;
    env.set("CODEX_PROXY_CHATGPT_ENDPOINT", &endpoint);
    let (addr, _proxy) = proxy(credentials).await?;
    for _ in 0..requests {
        assert_error(
            request(addr).await?,
            StatusCode::FAILED_DEPENDENCY,
            false,
            "upstream_credential_refresh_failed",
        )
        .await?;
    }
    assert_eq!(mock.calls.load(Ordering::SeqCst), requests);
    Ok(())
}

/// The child side of the test above: each case runs on a proxy of its own, which logs its
/// first failed renewal.
async fn fail_renewals() -> Result<()> {
    let mut env = EnvGuard::isolated();
    let login = LoginFile::new()?;

    // The sign-in service refuses with a code Codex classifies, and echoes what it was sent.
    let (refresh_endpoint, refresh, _refresh_server) = mock_server(vec![
        reply(
            StatusCode::BAD_REQUEST,
            r#"{"error":"refresh_token_reused","error_description":"inert-refresh was already used by acct_inert"}"#,
        );
        2
    ])
    .await?;
    send_until_renewal_fails(
        &mut env,
        login.credentials()?,
        &refresh_endpoint,
        "token_expired",
        2,
    )
    .await?;
    assert_eq!(refresh.calls.load(Ordering::SeqCst), 2);

    // A code Codex does not classify is "other", whatever it says.
    let (refresh_endpoint, _, _refresh_server) = mock_server(vec![reply(
        StatusCode::UNAUTHORIZED,
        r#"{"error":{"code":"unknown_echo inert-refresh","message":"inert-refresh"}}"#,
    )])
    .await?;
    send_until_renewal_fails(
        &mut env,
        login.credentials()?,
        &refresh_endpoint,
        "token_revoked",
        1,
    )
    .await?;

    // The sign-in service renews the login, but its file cannot be saved: here it is a folder.
    let (refresh_endpoint, _, _refresh_server) = mock_server(vec![reply(
        StatusCode::OK,
        r#"{"access_token":"inert-new-access","refresh_token":"inert-new-refresh"}"#,
    )])
    .await?;
    let unsaved = Credentials::ChatGpt {
        access_token: "inert-old-access".into(),
        refresh_token: Some("inert-refresh".into()),
        account_id: None,
        default_model: None,
        auth_path: Some(login.0.clone()),
    };
    send_until_renewal_fails(&mut env, unsaved, &refresh_endpoint, "token_expired", 1).await?;

    // The sign-in service cannot be reached.
    let closed = TcpListener::bind("127.0.0.1:0").await?;
    let refresh_endpoint = format!("http://{}/oauth/token", closed.local_addr()?);
    drop(closed);
    send_until_renewal_fails(
        &mut env,
        login.credentials()?,
        &refresh_endpoint,
        "token_expired",
        1,
    )
    .await?;

    fail_renewals_with_a_controller(&mut env, &login).await
}

/// The credentials the controller below leases, by how it answers their renewal after the
/// upstream refused them: an API key it refuses to renew, one it answers with a lease the proxy
/// cannot use, and a person's own ChatGPT login it refuses to renew.
const REFUSED_KEY: &str = "77777777-7777-4777-8777-777777777777";
const UNUSABLE_KEY: &str = "88888888-8888-4888-8888-888888888888";
const REFUSED_LOGIN: &str = "99999999-9999-4999-8999-999999999999";
const SIGNING_SECRET: &str = "inert-signing-secret";

/// The controller's credential leases. A first lease goes to the model stub at `upstream`; a
/// renewal (`forceRefresh=true`) is refused with an answer that may hold what it leases, or, for
/// [`UNUSABLE_KEY`], answered with a lease that names no duration.
async fn controller_lease(
    State(upstream): State<String>,
    axum::extract::Path(credential_id): axum::extract::Path<String>,
    uri: axum::http::Uri,
) -> axum::response::Response {
    let renewal = uri.query() == Some("forceRefresh=true");
    if renewal && credential_id != UNUSABLE_KEY {
        return (
            StatusCode::FAILED_DEPENDENCY,
            r#"{"message":"inert-leased-key could not be renewed"}"#,
        )
            .into_response();
    }
    let mut lease = if credential_id == REFUSED_LOGIN {
        json!({"kind":"codex_auth_json", "accessToken":"inert-leased-access", "accountId":"acct_inert"})
    } else {
        json!({"kind":"openai_api_key", "openaiApiKey":"inert-leased-key", "upstreamEndpoint":upstream})
    };
    lease["credentialId"] = json!(credential_id);
    lease["provider"] = json!("openai");
    lease["renewalAuthority"] = json!("controller");
    if !renewal {
        lease["leaseExpiresInSeconds"] = json!(60);
    }
    axum::Json(lease).into_response()
}

/// A job token the controller signs: a managed run's, or one on a person's own `credential_id`
/// that may search when `search` is set.
fn job_token(credential_id: Option<&str>, search: bool) -> Result<String> {
    let now = chrono::Utc::now().timestamp();
    let mut claims = json!({
        "aud": "proxy",
        "iss": "runtime-controller",
        "project_id": "11111111-1111-4111-8111-111111111111",
        "runtime_id": "22222222-2222-4222-8222-222222222222",
        "run_id": "44444444-4444-4444-8444-444444444444",
        "credential_id": credential_id,
        "iat": now,
        "exp": now + 300,
    });
    if search {
        claims["native_web_search"] = json!(true);
        claims["job_id"] = json!("55555555-5555-4555-8555-555555555555");
        claims["lease_attempt"] = json!(1);
    }
    Ok(jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(SIGNING_SECRET.as_bytes()),
    )?)
}

/// The child's cases on a proxy with a controller, as on the hosted machines and the local
/// stack: its own login serves managed runs, and the controller leases a person's own.
async fn fail_renewals_with_a_controller(env: &mut EnvGuard, login: &LoginFile) -> Result<()> {
    let (refresh_endpoint, _, _refresh_server) = mock_server(vec![reply(
        StatusCode::UNAUTHORIZED,
        r#"{"error":{"code":"refresh_token_expired","message":"inert-refresh"}}"#,
    )])
    .await?;
    env.set("CODEX_REFRESH_TOKEN_URL_OVERRIDE", &refresh_endpoint);
    let (endpoint, upstream, _upstream) = mock_server(vec![
        refused_token("token_expired"),
        refused_token("token_expired"),
        refused_token("token_revoked"),
        refused_token("token_invalidated"),
    ])
    .await?;
    env.set("CODEX_PROXY_CHATGPT_ENDPOINT", &endpoint);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    env.set(
        "PROXY_CONTROLLER_BASE_URL",
        &format!("http://{}", listener.local_addr()?),
    );
    let controller = Router::new()
        .route(
            "/internal/managed-ai/authorize",
            axum::routing::post(|| async { axum::http::StatusCode::NO_CONTENT }),
        )
        .route(
            "/internal/credentials/:credential_id",
            axum::routing::get(controller_lease),
        )
        .with_state(endpoint);
    let _controller = Server(tokio::spawn(async move {
        axum::serve(listener, controller).await.unwrap();
    }));
    env.set("CONTROLLER_INTERNAL_TOKEN", "inert-internal");
    env.set("PROXY_CREDENTIAL_LEASE_TOKEN", "inert-lease-bearer");
    env.set("PROXY_SIGNING_SECRET", SIGNING_SECRET);
    let (addr, _proxy) = proxy(login.credentials()?).await?;

    let respond = (
        "/v1/responses",
        json!({"model":"fixture-model", "input":"local test", "stream":false}),
    );
    let search = (
        "/v1/alpha/search",
        json!({"id":"search-ref", "model":"fixture-model"}),
    );
    for (credential_id, (path, body)) in [
        (None, respond.clone()),
        (Some(REFUSED_KEY), respond.clone()),
        (Some(UNUSABLE_KEY), respond),
        (Some(REFUSED_LOGIN), search),
    ] {
        let response = reqwest::Client::new()
            .post(format!("http://{addr}{path}"))
            .bearer_auth(job_token(credential_id, path == "/v1/alpha/search")?)
            .json(&body)
            .send()
            .await?;
        assert_error(
            response,
            StatusCode::FAILED_DEPENDENCY,
            false,
            "upstream_credential_refresh_failed",
        )
        .await?;
    }
    assert_eq!(upstream.calls.load(Ordering::SeqCst), 4);
    Ok(())
}
