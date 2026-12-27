//! What the controller's proxied requests to origins and speech tunnels
//! (`AppState::origin_proxy_client`) share. Their time is bounded by a connect
//! timeout, and an idle timeout on the answer instead of a total deadline: a
//! large file or a slow answer that keeps arriving goes on; an upstream that
//! has gone quiet does not hold the request forever. Their memory is bounded
//! too, whatever the size: a large request body waits on disk, and a large answer
//! is passed on as it arrives.

use std::future::Future;
use std::time::Duration;
use std::{fmt, io};

use axum::body::{to_bytes, Body, Bytes};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::Response;
use axum::Json;
use futures_util::{stream, StreamExt};
use tokio::fs::File;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use tracing::warn;

use crate::errors::{bad_gateway, bad_request, internal_error, ApiError};

/// The largest request body that is passed on.
pub(crate) const ORIGIN_PROXY_MAX_BODY_BYTES: usize = 300 * 1024 * 1024;

/// The largest body that is held in memory. A larger request waits on disk, and a
/// larger answer is passed on as it arrives.
const ORIGIN_PROXY_MEMORY_BODY_BYTES: usize = 1024 * 1024;

/// How long the controller waits to connect to an origin or a speech tunnel
/// it proxies to.
pub(crate) const ORIGIN_PROXY_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The client for every request to an origin or a speech tunnel. It does not
/// follow redirects, so a request stays at the address that was checked for
/// it. It has no total deadline, since a large file or a slow answer that keeps
/// arriving must go on: each request sets its own limit.
pub(crate) fn origin_proxy_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent("instafy-runtime-controller-origin-proxy")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(ORIGIN_PROXY_CONNECT_TIMEOUT)
        .build()
}

/// How long a proxied request may go without receiving anything: its response
/// headers, or the next chunk of its body. Above the origin's own longest wait
/// before it answers (a publish budget of 60 seconds).
pub(crate) const ORIGIN_PROXY_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// Why a proxied answer could not be read.
#[derive(Debug)]
pub(crate) enum ProxyReadError {
    /// Nothing arrived for this long.
    Idle(Duration),
    Upstream(reqwest::Error),
}

impl fmt::Display for ProxyReadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProxyReadError::Idle(idle) => write!(
                formatter,
                "no response from upstream for {} seconds",
                idle.as_secs()
            ),
            ProxyReadError::Upstream(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for ProxyReadError {}

/// The client's request, for `url`, with the headers of it that are passed on.
/// `host` names an upstream that is reached at another address.
pub(crate) fn forward(
    client: &reqwest::Client,
    method: &Method,
    url: impl reqwest::IntoUrl,
    host: Option<String>,
    headers: &HeaderMap,
) -> Result<reqwest::RequestBuilder, (StatusCode, Json<ApiError>)> {
    let method = reqwest::Method::from_bytes(method.as_str().as_bytes())
        .map_err(|_| bad_request("invalid proxy method"))?;
    let mut request = client.request(method, url);
    if let Some(host) = host {
        request = request.header("host", host);
    }
    for name in [
        header::ACCEPT,
        header::CONTENT_TYPE,
        header::RANGE,
        header::IF_NONE_MATCH,
    ] {
        if let Some(value) = headers.get(&name).and_then(|value| value.to_str().ok()) {
            request = request.header(name.as_str(), value);
        }
    }
    Ok(request)
}

/// A request body, once all of it has arrived. The upstream is not contacted
/// before: an origin takes only a few uploads at once, and one that arrives
/// slowly must not keep others out.
pub(crate) enum ReceivedBody {
    Memory(Bytes),
    /// An unnamed temporary file, and its size.
    Disk(File, usize),
}

impl ReceivedBody {
    pub(crate) async fn receive(
        body: Body,
        limit: usize,
    ) -> Result<Self, (StatusCode, Json<ApiError>)> {
        Self::read(body, limit)
            .await
            .map_err(|error| match error.kind() {
                io::ErrorKind::FileTooLarge => (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(ApiError::new(format!(
                        "request body exceeds {} KiB",
                        limit / 1024
                    ))),
                ),
                _ => internal_error(format!("failed to read proxied request body: {error}")),
            })
    }

    async fn read(body: Body, limit: usize) -> io::Result<Self> {
        let mut chunks = body.into_data_stream();
        let (mut memory, mut disk, mut size) = (Vec::new(), None, 0);
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(io::Error::other)?;
            size += chunk.len();
            if size > limit {
                return Err(io::ErrorKind::FileTooLarge.into());
            }
            memory.extend_from_slice(&chunk);
            if memory.len() > ORIGIN_PROXY_MEMORY_BODY_BYTES {
                let file = match &mut disk {
                    Some(file) => file,
                    none => none.insert(File::from_std(tempfile::tempfile()?)),
                };
                file.write_all(&memory).await?;
                memory.clear();
            }
        }
        let Some(mut file) = disk else {
            return Ok(Self::Memory(memory.into()));
        };
        file.write_all(&memory).await?;
        file.flush().await?;
        file.rewind().await?;
        Ok(Self::Disk(file, size))
    }

    pub(crate) fn attach_to(self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match self {
            Self::Memory(bytes) => request.body(bytes),
            Self::Disk(file, size) => {
                // By itself a `File` is read 4 KiB at a time, which is many times slower.
                let pieces = ReaderStream::with_capacity(file, 256 * 1024);
                let body = reqwest::Body::wrap_stream(pieces);
                request.header("content-length", size).body(body)
            }
        }
    }
}

/// What an upstream gives next (its response headers, or a chunk of its body),
/// unless that takes longer than `idle`.
pub(crate) async fn within_idle<T>(
    idle: Duration,
    next: impl Future<Output = reqwest::Result<T>>,
) -> Result<T, ProxyReadError> {
    match tokio::time::timeout(idle, next).await {
        Ok(result) => result.map_err(ProxyReadError::Upstream),
        Err(_) => Err(ProxyReadError::Idle(idle)),
    }
}

/// Passes `upstream`'s answer on. A short one is read to its end first, so that one
/// that breaks off is a 502, and not a success whose report nobody gets to see. A
/// longer one, or one that tells no length, is passed on as it arrives: one that
/// goes quiet for `idle` is cut off, which the client sees as a failed read.
pub(crate) async fn relay(
    upstream: reqwest::Response,
    idle: Duration,
) -> Result<Response, (StatusCode, Json<ApiError>)> {
    let mut response = Response::builder().status(upstream.status().as_u16());
    for (name, value) in upstream.headers() {
        if let (false, Ok(value)) = (is_hop_by_hop_header(name.as_str()), value.to_str()) {
            response = response.header(name.as_str(), value);
        }
    }
    // An answer without a body, such as one to HEAD, has 0 here, whatever it tells.
    let length = upstream.content_length();
    let chunks = stream::try_unfold(upstream, move |mut upstream| async move {
        let chunk = within_idle(idle, upstream.chunk()).await;
        let chunk = chunk.inspect_err(|error| warn!(%error, "a proxied answer broke off"))?;
        Ok::<_, ProxyReadError>(chunk.map(|chunk| (chunk, upstream)))
    });
    let mut body = Body::from_stream(chunks);
    if length.is_some_and(|length| length <= ORIGIN_PROXY_MEMORY_BODY_BYTES as u64) {
        body = to_bytes(body, ORIGIN_PROXY_MEMORY_BODY_BYTES)
            .await
            .map_err(|error| bad_gateway(format!("failed to read a proxied answer: {error}")))?
            .into();
    }
    response
        .body(body)
        .map_err(|error| internal_error(format!("failed to build proxied response: {error}")))
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use axum::extract::Path;
    use axum::routing::get;
    use axum::Router;

    /// A local upstream with `/silent` that answers after `delay`, and
    /// `/trickle` that streams eight chunks `gap` apart. `/trickle/:length` tells
    /// a length first, and breaks off when that is more than eight.
    async fn upstream(delay: Duration, gap: Duration) -> String {
        let trickle = move || {
            Body::from_stream(stream::unfold(0u8, move |sent| async move {
                if sent == 8 {
                    return None;
                }
                tokio::time::sleep(gap).await;
                Some((Ok::<_, io::Error>("x"), sent + 1))
            }))
        };
        let router = Router::new()
            .route(
                "/silent",
                get(move || async move {
                    tokio::time::sleep(delay).await;
                    "late"
                }),
            )
            .route("/trickle", get(move || async move { trickle() }))
            .route(
                "/trickle/:length",
                get(move |Path(length): Path<String>| async move {
                    ([(header::CONTENT_LENGTH, length)], trickle())
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        format!("http://{address}")
    }

    /// An upstream that sends nothing is given up on after the idle timeout.
    #[tokio::test]
    async fn a_silent_upstream_is_given_up_on_once_idle() {
        let base = upstream(Duration::from_secs(5), Duration::ZERO).await;
        let client = reqwest::Client::new();
        let silent = client.get(format!("{base}/silent")).send();
        let error = within_idle(Duration::from_millis(200), silent)
            .await
            .expect_err("idle");
        assert!(matches!(error, ProxyReadError::Idle(_)), "{error}");
    }

    /// An answer that keeps arriving runs past the idle timeout: it is no
    /// total deadline.
    #[tokio::test]
    async fn an_answer_that_keeps_arriving_runs_past_the_idle_timeout() {
        let idle = Duration::from_millis(300);
        let base = upstream(Duration::ZERO, Duration::from_millis(100)).await;
        let client = reqwest::Client::new();
        let started = std::time::Instant::now();
        let trickle = client.get(format!("{base}/trickle")).send();
        let response = within_idle(idle, trickle).await.expect("headers");
        let answer = relay(response, idle).await.expect("answer").into_body();
        let body = to_bytes(answer, usize::MAX).await.expect("body");
        assert_eq!(body.as_ref(), b"xxxxxxxx");
        assert!(started.elapsed() > idle, "{:?}", started.elapsed());
    }

    /// A body that stops between chunks is given up on.
    #[tokio::test]
    async fn a_body_that_goes_quiet_is_given_up_on() {
        let base = upstream(Duration::ZERO, Duration::from_millis(500)).await;
        let client = reqwest::Client::new();
        let trickle = client.get(format!("{base}/trickle")).send();
        let response = trickle.await.expect("headers");
        let answer = relay(response, Duration::from_millis(200)).await;
        let error = to_bytes(answer.expect("answer").into_body(), usize::MAX)
            .await
            .expect_err("idle");
        assert!(error.to_string().contains("no response"), "{error}");
    }

    /// A client may take a success that it cannot read for a complete one. A
    /// longer answer is already on its way when it breaks off.
    #[tokio::test]
    async fn a_short_answer_that_breaks_off_is_a_failure() {
        let base = upstream(Duration::ZERO, Duration::from_millis(10)).await;
        for (length, expected) in [
            (ORIGIN_PROXY_MEMORY_BODY_BYTES, StatusCode::BAD_GATEWAY),
            (ORIGIN_PROXY_MEMORY_BODY_BYTES + 1, StatusCode::OK),
        ] {
            let answer = reqwest::get(format!("{base}/trickle/{length}")).await;
            let relayed = relay(answer.expect("headers"), Duration::from_secs(5)).await;
            let status = relayed.map_or_else(|(status, _)| status, |answer| answer.status());
            assert_eq!(status, expected, "{length}");
        }
    }

    /// A person's cookies and sign-in stay here.
    #[test]
    fn only_some_headers_are_passed_on() {
        let sent = "accept content-type range if-none-match cookie authorization";
        let sent = sent
            .split(' ')
            .map(|name| (name.parse().unwrap(), "x".parse().unwrap()));
        let (sent, client) = (HeaderMap::from_iter(sent), reqwest::Client::new());
        let host = Some("k7m2qa.rt.test".to_string());
        let request = forward(&client, &Method::GET, "http://127.0.0.1", host, &sent);
        let request = request.unwrap().build().unwrap();
        let mut passed_on: Vec<_> = request.headers().keys().map(|name| name.as_str()).collect();
        passed_on.sort();
        let expected = ["accept", "content-type", "host", "if-none-match", "range"];
        assert_eq!(passed_on, expected);
    }

    /// Many large uploads at once must not add up in the controller's memory.
    #[tokio::test]
    async fn only_a_small_request_body_waits_in_memory() {
        for (size, in_memory) in [
            (ORIGIN_PROXY_MEMORY_BODY_BYTES, true),
            (ORIGIN_PROXY_MEMORY_BODY_BYTES + 1, false),
        ] {
            let body = ReceivedBody::receive(Body::from(vec![7; size]), size).await;
            let body = body.expect("within the limit");
            assert_eq!(matches!(body, ReceivedBody::Memory(_)), in_memory, "{size}");
        }
    }
}
