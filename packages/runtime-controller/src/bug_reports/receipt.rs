//! One invitation and its original submission acknowledgement. The operator
//! owns the invitation and verifies the returned pair against the actual
//! submission. This channel cannot submit a report or authorize a job.
use super::{authenticate_request, require_user_session, AppState};
use crate::{config::AppConfig, connection_limit::ConnectionLimiter};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header::AUTHORIZATION, HeaderMap, HeaderValue, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{future::Future, io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::{sleep, timeout},
};
use uuid::Uuid;

const ROUTE: &str = "/support/automation-receipt";
const OPERATOR: &str = "/run/instafy/report-receipts/bridge.sock";
const AUTH_BYTES: usize = 16_384;
const IO_TIME: Duration = Duration::from_secs(5);
const LIFETIME: Duration = Duration::from_secs(30 * 60);
const REPLY_TIME: Duration = Duration::from_secs(450);

pub(super) fn routes(router: Router<AppState>, enabled: Option<&str>) -> Router<AppState> {
    if enabled == Some("true") {
        router
            .route(ROUTE, get(upgrade))
            .layer(axum::Extension(super::InvitationSocket(
                std::path::Path::new(OPERATOR).into(),
            )))
    } else {
        router
    }
}

async fn upgrade(State(state): State<AppState>, uri: Uri, ws: WebSocketUpgrade) -> Response {
    if uri.query().is_some() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    start(
        ws,
        state.config,
        state.connection_limiter,
        UnixStream::connect(OPERATOR),
    )
}

fn start(
    ws: WebSocketUpgrade,
    config: AppConfig,
    limiter: ConnectionLimiter,
    connect: impl Future<Output = io::Result<UnixStream>> + Send + 'static,
) -> Response {
    ws.max_message_size(AUTH_BYTES)
        .max_frame_size(AUTH_BYTES)
        .on_upgrade(move |mut ws| async move {
            // Dropping either end immediately revokes the connection. Only
            // signal normal completion after the operator has closed it.
            if let Ok(Some(())) = timeout(LIFETIME, serve(&mut ws, config, limiter, connect)).await
            {
                let _ = timeout(IO_TIME, ws.send(Message::Close(None))).await;
            }
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Login {
    access_token: String,
}

async fn user(config: &AppConfig, headers: &HeaderMap) -> Option<Uuid> {
    let context = timeout(IO_TIME, authenticate_request(config, headers))
        .await
        .ok()?
        .ok()?;
    require_user_session(&context)
        .ok()
        .filter(|id| !id.is_nil())
}

// Axum answers Ping automatically. Consume controls inside the same read
// so neither the caller's deadline nor a partial operator read restarts.
// Bound bursts even when the socket has a continuous backlog of controls.
async fn receive_text(ws: &mut WebSocket) -> Option<String> {
    let mut window = tokio::time::Instant::now();
    let mut controls = 0;
    loop {
        match ws.recv().await?.ok()? {
            Message::Text(text) => return Some(text),
            Message::Ping(_) | Message::Pong(_) => {
                if window.elapsed() >= Duration::from_secs(1) {
                    window = tokio::time::Instant::now();
                    controls = 0;
                }
                controls += 1;
                if controls > 64 {
                    return None;
                }
            }
            Message::Binary(_) | Message::Close(_) => return None,
        }
    }
}

async fn serve(
    ws: &mut WebSocket,
    config: AppConfig,
    limiter: ConnectionLimiter,
    connect: impl Future<Output = io::Result<UnixStream>>,
) -> Option<()> {
    let mut headers = HeaderMap::new();
    {
        let frame = timeout(IO_TIME, receive_text(ws)).await.ok()??;
        let login: Login = serde_json::from_str(&frame).ok()?;
        if login.access_token.is_empty() || login.access_token.contains(char::is_whitespace) {
            return None;
        }
        let mut bearer = HeaderValue::from_str(&format!("Bearer {}", login.access_token)).ok()?;
        bearer.set_sensitive(true);
        headers.insert(AUTHORIZATION, bearer);
    }
    let reporter = user(&config, &headers).await?;
    // The usual JWT clock skew allowance must not lengthen an established
    // session. Only shorten the deadline using the already verified token.
    #[derive(Deserialize)]
    struct Expiry {
        exp: i64,
    }
    let payload = headers
        .get(AUTHORIZATION)?
        .to_str()
        .ok()?
        .split('.')
        .nth(1)?;
    let expiry: Expiry = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let remaining = (DateTime::from_timestamp(expiry.exp, 0)? - Utc::now())
        .to_std()
        .ok()?;
    if remaining.is_zero() {
        return None;
    }
    let _permit = limiter
        .try_acquire(format!("support-receipt:{reporter}"), 1)
        .await?;
    // Keep the frame reads alive across rechecks. Cancelling and restarting
    // read_exact on a fragmented invitation would discard part of the frame.
    let recheck = async {
        loop {
            sleep(Duration::from_secs(15)).await;
            if user(&config, &headers).await != Some(reporter) {
                break;
            }
        }
    };
    tokio::select! {
        biased;
        _ = sleep(remaining.min(LIFETIME)) => None,
        _ = recheck => None,
        result = exchange(ws, connect, &config, &headers, reporter) => result,
    }
}

async fn exchange(
    ws: &mut WebSocket,
    connect: impl Future<Output = io::Result<UnixStream>>,
    config: &AppConfig,
    headers: &HeaderMap,
    reporter: Uuid,
) -> Option<()> {
    let mut peer = tokio::select! {
        biased;
        _ = receive_text(ws) => return None,
        result = timeout(IO_TIME, async {
            let mut peer = connect.await.ok()?;
            peer.write_all(format!("reporter {reporter}\n").as_bytes()).await.ok()?;
            let mut ready = [0; 6];
            peer.read_exact(&mut ready).await.ok()?;
            (ready == *b"ready\n").then_some(peer)
        }) => result.ok()??,
    };
    timeout(IO_TIME, ws.send(Message::Text("ready".into())))
        .await
        .ok()?
        .ok()?;
    let mut invitation = [0; 109]; // "submit ", UUID, space, SHA-256, LF
    tokio::select! {
        biased;
        _ = receive_text(ws) => return None,
        result = peer.read_exact(&mut invitation) => { result.ok()?; }
    }
    let line = std::str::from_utf8(&invitation).ok()?.strip_suffix('\n')?;
    let challenge = challenge(line)?;
    timeout(IO_TIME, ws.send(Message::Text(line.into())))
        .await
        .ok()?
        .ok()?;
    let mut byte = [0];
    let reply = tokio::select! {
        biased;
        _ = peer.read(&mut byte) => return None,
        msg = timeout(REPLY_TIME, receive_text(ws)) => msg.ok()??,
    };
    if !valid_receipt(&reply, challenge) {
        return None;
    }
    // A close, duplicate frame or operator cancellation already waiting
    // when the session is rechecked must win over the acknowledgement.
    tokio::select! {
        biased;
        _ = receive_text(ws) => return None,
        _ = peer.read(&mut byte) => return None,
        result = user(config, headers) => { (result == Some(reporter)).then_some(())?; }
    }
    let mut response = reply.into_bytes();
    response.push(b'\n');
    timeout(IO_TIME, peer.write_all(&response))
        .await
        .ok()?
        .ok()?;
    tokio::select! {
        biased;
        _ = receive_text(ws) => None,
        result = peer.read(&mut byte) => (result.ok()? == 0).then_some(()),
    }
}

fn challenge(line: &str) -> Option<&str> {
    let (nonce, digest) = line.strip_prefix("submit ")?.split_once(' ')?;
    let id = Uuid::parse_str(nonce).ok()?;
    (id.to_string() == nonce
        && id.get_version_num() == 4
        && id.get_variant() == uuid::Variant::RFC4122
        && digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    .then_some(nonce)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    id: Uuid,
    created_at: String,
}

fn valid_receipt(reply: &str, nonce: &str) -> bool {
    if reply.len() > 511 {
        return false;
    }
    let Some((prefix, json)) = reply.split_once(' ') else {
        return false;
    };
    let Ok(receipt) = serde_json::from_str::<Receipt>(json) else {
        return false;
    };
    let stamp = &receipt.created_at;
    let Some(utc) = stamp
        .strip_suffix("+00:00")
        .or_else(|| stamp.strip_suffix('Z'))
    else {
        return false;
    };
    let seconds = match utc.split_once('.') {
        Some((base, digits))
            if (1..=6).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) =>
        {
            base
        }
        None => utc,
        _ => return false,
    };
    prefix == nonce
        && !receipt.id.is_nil()
        && serde_json::to_string(&receipt).is_ok_and(|s| s == json)
        && DateTime::parse_from_rfc3339(stamp)
            .is_ok_and(|dt| dt.format("%Y-%m-%dT%H:%M:%S").to_string() == seconds)
}

#[cfg(test)]
mod tests;
