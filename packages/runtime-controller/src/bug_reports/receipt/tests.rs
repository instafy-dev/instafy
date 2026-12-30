use super::*;
use crate::{
    auth::issue_controller_token,
    tests::{build_app_config, build_test_state, test_origin_private_key, test_origin_public_key},
    tokens::{mint_scoped_token, ScopedTokenRequest},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    connect_async, tungstenite::Message as Frame, MaybeTlsStream, WebSocketStream,
};

const RECEIPT: &str = r#"{"id":"10000000-0000-4000-8000-000000000001","createdAt":"2026-03-01T10:00:00.123456+00:00"}"#;
type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn config() -> AppConfig {
    build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "receipt-test",
    )
}

fn login(token: &str) -> Frame {
    Frame::Text(json!({"accessToken": token}).to_string())
}

#[tokio::test]
async fn route_requires_explicit_opt_in() {
    use tower::ServiceExt;
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgresql://127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )
    .unwrap();
    let state = build_test_state(bb8::Pool::builder().build_unchecked(manager), config());
    for flag in [None, Some("false"), Some("1"), Some("TRUE"), Some("true")] {
        let response = routes(Router::new(), flag)
            .with_state(state.clone())
            .oneshot(
                axum::http::Request::get(ROUTE)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status() == StatusCode::NOT_FOUND,
            flag != Some("true")
        );
    }
}

// Exercise a real upgrade and a real Unix socket pair. No production socket,
// remote authentication service or database is used.
async fn connect(limiter: ConnectionLimiter) -> (Client, UnixStream) {
    let (controller, peer) = UnixStream::pair().unwrap();
    let channel = Arc::new(Mutex::new(Some(controller)));
    let app = Router::new().route(
        ROUTE,
        get(move |ws| async move {
            start(ws, config(), limiter, async move {
                Ok(channel.lock().unwrap().take().unwrap())
            })
        }),
    );
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}{ROUTE}", server.local_addr().unwrap());
    let serving = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });
    let (ws, _) = connect_async(url).await.unwrap();
    serving.abort();
    (ws, peer)
}

async fn start_session(limiter: ConnectionLimiter) -> (Client, UnixStream) {
    let (mut client, mut peer) = connect(limiter).await;
    let id = Uuid::new_v4();
    let token = issue_controller_token(&config(), &id).unwrap().token;
    client.send(login(&token)).await.unwrap();
    let mut greeting = [0; 46];
    timeout(IO_TIME, peer.read_exact(&mut greeting))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(greeting.as_slice(), format!("reporter {id}\n").as_bytes());
    peer.write_all(b"ready\n").await.unwrap();
    assert_eq!(next(&mut client).await, Frame::Text("ready".to_owned()));
    (client, peer)
}

async fn next(client: &mut Client) -> Frame {
    timeout(IO_TIME, client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn closed(peer: &mut UnixStream) {
    assert_eq!(
        timeout(IO_TIME, peer.read(&mut [0]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
}

async fn invited() -> (Client, UnixStream, Uuid) {
    let (mut client, mut peer) = start_session(ConnectionLimiter::new()).await;
    let nonce = Uuid::new_v4();
    let line = format!("submit {nonce} {}", "a".repeat(64));
    let frame = format!("{line}\n");
    for piece in frame.as_bytes().chunks(17) {
        peer.write_all(piece).await.unwrap();
    }
    assert_eq!(next(&mut client).await, Frame::Text(line));
    (client, peer, nonce)
}

#[tokio::test]
async fn a_receipt_from_a_previous_invitation_is_rejected() {
    let (previous_client, previous_peer, previous) = invited().await;
    drop((previous_client, previous_peer));

    let (mut client, mut peer, current) = invited().await;
    assert_ne!(previous, current);
    client
        .send(Frame::Text(format!("{previous} {RECEIPT}")))
        .await
        .unwrap();
    closed(&mut peer).await;
}

#[tokio::test]
async fn one_receipt_round_trips_byte_for_byte_until_operator_eof() {
    let (mut client, mut peer, nonce) = invited().await;
    let answer = format!("{nonce} {RECEIPT}");
    client.send(Frame::Text(answer.clone())).await.unwrap();
    let mut bytes = vec![0; answer.len() + 1];
    timeout(IO_TIME, peer.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bytes, format!("{answer}\n").as_bytes());
    assert_eq!(
        peer.try_read(&mut [0]).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    peer.shutdown().await.unwrap();
    assert!(matches!(next(&mut client).await, Frame::Close(_)));
}

#[tokio::test]
async fn only_the_first_interactive_session_may_reach_the_peer() {
    let config = config();
    let id = Uuid::new_v4();
    let valid = issue_controller_token(&config, &id).unwrap().token;
    let scoped = mint_scoped_token(
        &config,
        ScopedTokenRequest {
            audience: "runtime".into(),
            subject: id.to_string(),
            project_id: Uuid::new_v4().to_string(),
            origin_id: None,
            runtime_id: Some(Uuid::new_v4().to_string()),
            protocol: None,
            scopes: vec!["prompt.execute".into()],
            lease_id: None,
            run_id: None,
            prefer_runtime: None,
            ttl_seconds: Some(600),
        },
    )
    .unwrap()
    .token;
    let mut expired = config.clone();
    expired.user_token_ttl_seconds = -1;
    let stale = issue_controller_token(&expired, &id).unwrap().token;
    for frame in [
        login("internal"),
        login("service-role-token"),
        login(&scoped),
        login(&stale),
        login(""),
        Frame::Binary(valid.as_bytes().to_vec()),
        Frame::Text(json!({"accessToken": valid, "reporterId": id}).to_string()),
        Frame::Text(format!(
            r#"{{"accessToken":"{valid}","accessToken":"{valid}"}}"#
        )),
        Frame::Text("a".repeat(AUTH_BYTES + 1)),
    ] {
        let (mut client, mut peer) = connect(ConnectionLimiter::new()).await;
        client.send(frame).await.unwrap();
        closed(&mut peer).await;
    }
    let limiter = ConnectionLimiter::new();
    let _permit = limiter
        .try_acquire(format!("support-receipt:{id}"), 1)
        .await
        .unwrap();
    let (mut client, mut peer) = connect(limiter).await;
    client.send(login(&valid)).await.unwrap();
    closed(&mut peer).await;
}

#[tokio::test]
async fn disconnect_early_or_malformed_frames_cannot_supply_a_receipt() {
    let invalid_frames: [fn(Uuid) -> Frame; 5] = [
        |_| Frame::Close(None),
        |_| Frame::Text(format!("{} {RECEIPT}", Uuid::new_v4())),
        |nonce| Frame::Text(format!("{nonce} {RECEIPT}\n")),
        |_| Frame::Text("x".repeat(512)),
        |nonce| Frame::Binary(format!("{nonce} {RECEIPT}").into_bytes()),
    ];
    for frame in invalid_frames {
        let (mut client, mut peer, nonce) = invited().await;
        client.send(frame(nonce)).await.unwrap();
        closed(&mut peer).await;
    }
    let (mut client, mut peer) = start_session(ConnectionLimiter::new()).await;
    client
        .send(Frame::Text(format!("{} {RECEIPT}", Uuid::new_v4())))
        .await
        .unwrap();
    closed(&mut peer).await;
    let (mut client, mut peer, _) = invited().await;
    peer.write_all(b"!").await.unwrap();
    closed(&mut peer).await;
    assert!(!matches!(client.next().await, Some(Ok(Frame::Text(_)))));
}

#[test]
fn challenge_and_receipt_are_exact_and_bounded() {
    let nonce = Uuid::new_v4().to_string();
    let line = format!("submit {nonce} {}", "a".repeat(64));
    assert_eq!(challenge(&line), Some(nonce.as_str()));
    // Change only the version or variant digit regardless of the random UUID.
    let mut wrong_version = nonce.clone();
    wrong_version.replace_range(14..15, "5");
    let mut wrong_variant = nonce.clone();
    wrong_variant.replace_range(19..20, "0");
    for malformed in [
        line.to_uppercase(),
        line.replace(&nonce, &wrong_version),
        line.replace(&nonce, &wrong_variant),
        format!("submit {nonce} {}", "A".repeat(64)),
        format!("{line}\n"),
        line.replace("submit ", "submit  "),
        line[..line.len() - 1].to_owned(),
    ] {
        assert!(challenge(&malformed).is_none());
    }
    let reply = format!("{nonce} {RECEIPT}");
    for valid in [
        reply.clone(),
        reply.replace(".123456+00:00", "Z"),
        reply.replace(".123456", ".12"),
    ] {
        assert!(valid_receipt(&valid, &nonce));
    }
    for malformed in [
        reply.replace("id", "other"),
        reply.replace("id", "id\":\"x\",\"id"),
        reply.replace("2026-03-01", "2026-02-31"),
        reply.replace("+00:00", "+02:00"),
        reply.replace(".123456", ".1234567"),
        reply.replace('T', " "),
        reply.replace(":", ": "),
        reply.replace('}', ",\"other\":1}"),
        reply.replace(
            "10000000-0000-4000-8000-000000000001",
            &Uuid::nil().to_string(),
        ),
        format!("{reply}\n"),
        format!("{reply} {reply}"),
    ] {
        assert!(!valid_receipt(&malformed, &nonce));
    }
}

async fn heartbeat(client: &mut Client) {
    client.feed(Frame::Pong(vec![3])).await.unwrap();
    client.send(Frame::Ping(vec![9, 7])).await.unwrap();
    assert_eq!(next(client).await, Frame::Pong(vec![9, 7]));
}

#[tokio::test]
async fn heartbeats_do_not_interrupt_fragmented_reads_or_change_the_receipt() {
    use tokio_tungstenite::tungstenite::protocol::frame::{
        coding::{Data, OpCode},
        Frame as Fragment,
    };
    let (mut client, mut peer) = connect(ConnectionLimiter::new()).await;
    heartbeat(&mut client).await;
    let id = Uuid::new_v4();
    let token = issue_controller_token(&config(), &id).unwrap().token;
    client.send(login(&token)).await.unwrap();
    let mut greeting = [0; 46];
    timeout(IO_TIME, peer.read_exact(&mut greeting))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(greeting.as_slice(), format!("reporter {id}\n").as_bytes());

    peer.write_all(b"rea").await.unwrap();
    heartbeat(&mut client).await;
    peer.write_all(b"dy\n").await.unwrap();
    assert_eq!(next(&mut client).await, Frame::Text("ready".into()));
    let nonce = Uuid::new_v4();
    let line = format!("submit {nonce} {}", "a".repeat(64));
    peer.write_all(&line.as_bytes()[..40]).await.unwrap();
    heartbeat(&mut client).await;
    peer.write_all(&format!("{line}\n").as_bytes()[40..])
        .await
        .unwrap();
    assert_eq!(next(&mut client).await, Frame::Text(line));

    let reply = format!("{nonce} {RECEIPT}");
    let fragment = |bytes: &[u8], kind, last| {
        Frame::Frame(Fragment::message(bytes.to_vec(), OpCode::Data(kind), last))
    };
    client
        .send(fragment(&reply.as_bytes()[..8], Data::Text, false))
        .await
        .unwrap();
    heartbeat(&mut client).await;
    client
        .send(fragment(&reply.as_bytes()[8..], Data::Continue, true))
        .await
        .unwrap();
    let mut bytes = vec![0; reply.len() + 1];
    timeout(IO_TIME, peer.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bytes, format!("{reply}\n").as_bytes());

    heartbeat(&mut client).await;
    peer.shutdown().await.unwrap();
    assert!(matches!(next(&mut client).await, Frame::Close(_)));
}

#[tokio::test]
async fn heartbeats_do_not_extend_the_reply_deadline() {
    let (mut client, mut peer, _) = invited().await;
    tokio::time::pause();
    tokio::time::advance(REPLY_TIME - Duration::from_secs(30)).await;
    tokio::time::resume();
    heartbeat(&mut client).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    closed(&mut peer).await;
}

#[tokio::test]
async fn heartbeats_cannot_hide_early_data_or_flood_the_wait() {
    let (mut client, mut peer) = start_session(ConnectionLimiter::new()).await;
    heartbeat(&mut client).await;
    client
        .send(Frame::Text(format!("{} {RECEIPT}", Uuid::new_v4())))
        .await
        .unwrap();
    closed(&mut peer).await;

    let (mut client, mut peer, _) = invited().await;
    for _ in 0..256 {
        client.feed(Frame::Ping(Vec::new())).await.unwrap();
    }
    client.flush().await.unwrap();
    closed(&mut peer).await;
}
