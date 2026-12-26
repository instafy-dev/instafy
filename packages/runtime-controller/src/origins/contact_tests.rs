//! Which registered origins the controller contacts
//! ([`ensure_origin_contact_allowed`]), decided on its own and as the relay
//! and a new space's first files meet it, and when the hosted gateway stands in
//! for one it does not. The GitHub import's test is in `imports.rs`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::http::Request;
use futures_util::stream;
use httpmock::{Method as MockMethod, MockServer};
use tower::ServiceExt;

use super::*;
use crate::config::{RuntimeProviderConfig, SelfHostedTunnelConfig};
use crate::tests::{
    build_app_config, build_test_state, ensure_test_user, require_origin_test_pool, sql,
    test_origin_private_key, test_origin_public_key,
};

/// The test settings, with own machines contacted only through their tunnel.
pub(crate) fn tunnels_only(key_id: &str) -> AppConfig {
    let mut config = build_app_config(test_origin_private_key(), test_origin_public_key(), key_id);
    config.self_hosted_origin_private_networks = false;
    config
}

/// A state whose database cannot be reached: the decision must not need it.
fn offline_state(config: AppConfig) -> AppState {
    let manager = bb8_postgres::PostgresConnectionManager::new_from_stringlike(
        "postgresql://ignored:ignored@127.0.0.1:1/postgres",
        crate::config::database_tls(),
    )
    .expect("connection manager");
    let pool = bb8::Pool::builder().max_size(1).build_unchecked(manager);
    build_test_state(pool, config)
}

fn origin_at(endpoint: &str) -> WorkspaceOriginRecord {
    WorkspaceOriginRecord {
        id: Uuid::new_v4(),
        project_id: Uuid::new_v4(),
        mode: OriginMode::Desktop,
        endpoint: endpoint.to_string(),
        protocols: vec!["http".to_string()],
        region: None,
        device_id: None,
        metadata: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    }
}

fn provider(id: &str, kind: &str) -> RuntimeProviderConfig {
    RuntimeProviderConfig {
        id: id.to_string(),
        display_name: id.to_string(),
        kind: kind.to_string(),
        owner_org_id: None,
        allowed_org_ids: vec![],
        endpoint: None,
        auth_token: None,
        metadata: None,
    }
}

fn runtime_of(provider: &str, capabilities: JsonValue) -> OriginRuntimeBinding {
    OriginRuntimeBinding {
        runtime_id: Uuid::new_v4(),
        provider: provider.to_string(),
        capabilities,
    }
}

const TUNNEL: &str = "https://k7m2qa.tunnels.example";
const LOCAL_BROKER: &str = "http://k7m2qa.rt.test:8083";
const THIS_COMPUTER: &str = "http://127.0.0.1:54332";
const PRIVATE_NETWORK: &str = "http://192.168.1.20:54332";
const OWN_PUBLIC_ADDRESS: &str = "https://files.example.com";

#[tokio::test]
async fn an_own_machine_is_contacted_only_through_its_tunnel_and_a_hosted_one_anywhere() {
    let broker = Some("tunnels.example");
    // TUNNEL_DOMAIN, whether private networks are allowed, the registered
    // address, and whether an own machine is contacted there.
    for (tunnel_domain, private_networks, endpoint, contacted) in [
        (broker, false, TUNNEL, true),
        (broker, false, "https://K7M2QA.Tunnels.Example:8443/a", true),
        (broker, false, "https://k7m2qa.tunnels.example.com", false),
        (broker, false, "https://othertunnels.example", false),
        (broker, false, LOCAL_BROKER, false),
        (broker, false, THIS_COMPUTER, false),
        (broker, false, "http://host.docker.internal:54332", false),
        (broker, false, PRIVATE_NETWORK, false),
        (broker, false, OWN_PUBLIC_ADDRESS, false),
        (broker, false, "not an address", false),
        // The local broker's name is a tunnel only where it is the broker.
        (Some("rt.test"), false, LOCAL_BROKER, true),
        (Some("rt.test"), false, THIS_COMPUTER, false),
        (None, false, LOCAL_BROKER, false),
        (None, false, TUNNEL, false),
        // A single label is not a tunnel domain.
        (Some("example"), false, TUNNEL, false),
        (broker, true, TUNNEL, true),
        (broker, true, LOCAL_BROKER, true),
        (broker, true, THIS_COMPUTER, true),
        (broker, true, PRIVATE_NETWORK, true),
        (None, true, OWN_PUBLIC_ADDRESS, true),
    ] {
        let case = format!("{endpoint}, {tunnel_domain:?}, private networks: {private_networks}");
        let mut config = tunnels_only("origin-contact");
        config.previews.tunnel_domain = tunnel_domain.map(str::to_string);
        config.self_hosted_origin_private_networks = private_networks;
        config.runtime_providers = vec![
            provider("instafy-cloud", "noop"),
            provider("leased", "noop"),
            provider("home-lab", "self_hosted"),
        ];
        let state = offline_state(config);
        let origin = origin_at(endpoint);

        let mut attested = json!({});
        crate::runtime::set_self_hosted_access_attestation(
            attested.as_object_mut().expect("an object"),
            Uuid::new_v4(),
        );
        for own in [
            runtime_of("self-hosted", json!({})),
            runtime_of("home-lab", json!({})),
            runtime_of("instafy-cloud", attested),
            // Its provider is no longer configured.
            runtime_of("removed", json!({})),
        ] {
            let answer = ensure_origin_contact_allowed(&state, &origin, Some(&own)).await;
            assert_eq!(answer.is_ok(), contacted, "{}: {case}", own.provider);
            let Err((status, Json(error))) = answer else {
                continue;
            };
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{case}");
            assert_eq!(error.code.as_deref(), Some(ORIGIN_NEEDS_TUNNEL_CODE));
            // What to do. Starting a tunnel helps only where the controller
            // recognizes one; elsewhere the operator comes first.
            let knows_tunnels = tunnel_domain.is_some_and(|domain| domain.contains('.'));
            for (part, named) in [
                ("ORIGIN_TUNNEL_ENABLED=1", knows_tunnels),
                ("TUNNEL_DOMAIN", !knows_tunnels),
                ("SELF_HOSTED_ORIGIN_NETWORKS=private", true),
            ] {
                assert_eq!(error.message.contains(part), named, "{}", error.message);
            }
        }
        for hosted in ["instafy-cloud", "leased"] {
            let hosted = runtime_of(hosted, json!({}));
            assert!(
                ensure_origin_contact_allowed(&state, &origin, Some(&hosted))
                    .await
                    .is_ok(),
                "{}: {case}",
                hosted.provider
            );
        }
    }

    // The newest Desktop is named where a gateway serves what it saves.
    for (tunnel_domain, has_gateway, offers_git, served) in [
        (broker, true, true, true),
        (broker, true, false, false),
        (broker, false, true, false),
        (None, true, true, false),
    ] {
        let mut config = tunnels_only("origin-contact-served");
        config.previews.tunnel_domain = tunnel_domain.map(str::to_string);
        config.hosted_origin_endpoint = has_gateway.then(|| PRIVATE_NETWORK.to_string());
        config.git_remote_public_base_url = offers_git.then(|| "https://git.example".to_string());
        let (_, Json(error)) = ensure_origin_contact_allowed(
            &offline_state(config),
            &origin_at(THIS_COMPUTER),
            Some(&runtime_of("self-hosted", json!({}))),
        )
        .await
        .expect_err("no tunnel");
        for (part, named) in [
            ("newest Instafy Desktop", served),
            ("SELF_HOSTED_ORIGIN_NETWORKS=private", !served),
            ("ORIGIN_TUNNEL_ENABLED=1", tunnel_domain.is_some()),
        ] {
            assert_eq!(error.message.contains(part), named, "{}", error.message);
        }
    }

    // The hosted gateway has no runtime: the operator's setting names it.
    let mut config = tunnels_only("origin-contact-gateway");
    config.hosted_origin_endpoint = Some(PRIVATE_NETWORK.to_string());
    let mut gateway = origin_at(PRIVATE_NETWORK);
    gateway.mode = OriginMode::Hosted;
    gateway.id = hosted_origin_id_for_project(&gateway.project_id);
    assert!(
        ensure_origin_contact_allowed(&offline_state(config), &gateway, None)
            .await
            .is_ok()
    );
}

#[test]
fn startup_warns_when_the_brokers_tunnels_are_not_recognized() {
    for (tunnel_domain, private_networks, warns) in [
        (None, false, true),
        // A public suffix is not a tunnel domain.
        (Some("site"), false, true),
        (Some("tunnels.example"), false, false),
        (None, true, false),
    ] {
        let mut config = tunnels_only("origin-contact-warning");
        config.previews.tunnel_domain = tunnel_domain.map(str::to_string);
        config.self_hosted_origin_private_networks = private_networks;
        assert!(config.own_machines_warning().is_none(), "no broker");
        config.self_hosted_tunnel_broker = Some(SelfHostedTunnelConfig {
            base_url: "https://broker.example".to_string(),
            api_token: "inert".to_string(),
        });
        assert_eq!(
            config.own_machines_warning().is_some(),
            warns,
            "{tunnel_domain:?}, private networks: {private_networks}"
        );
    }
}

/// A ready machine of `provider` in a new space of `owner_user_id`, with its
/// files served at `endpoint`. Gives the space and the origin.
pub(crate) async fn insert_machine(
    pool: &PgPool,
    owner_user_id: &Uuid,
    provider: &str,
    endpoint: &str,
) -> anyhow::Result<(Uuid, Uuid)> {
    let (project_id, runtime_id, origin_id) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let mut capabilities = json!({ "agent": true, "origin": true });
    if provider == "self-hosted" {
        crate::runtime::set_self_hosted_access_attestation(
            capabilities.as_object_mut().expect("an object"),
            *owner_user_id,
        );
    }
    ensure_test_user(pool, owner_user_id).await?;
    sql(
        pool,
        "insert into projects (id, owner_user_id, project_type, status)
         values ($1, $2, 'customer', 'active')",
        &[&project_id, owner_user_id],
    )
    .await?;
    sql(
        pool,
        "insert into runtimes (
             id, project_id, provider, status, endpoint_url, task_ref,
             idle_ttl_seconds, last_seen_at, capabilities
         ) values ($1, $2, $3, 'ready', 'http://runtime.invalid', $4, 600, now(), $5)",
        &[
            &runtime_id,
            &project_id,
            &provider,
            &format!("origin-contact-{runtime_id}"),
            &capabilities,
        ],
    )
    .await?;
    sql(
        pool,
        "insert into workspace_origins (id, project_id, mode, endpoint, protocols)
         values ($1, $2, 'desktop', $3, array['http']::text[])",
        &[&origin_id, &project_id, &endpoint],
    )
    .await?;
    sql(
        pool,
        "insert into origin_instances (
             id, project_id, runtime_id, origin_id, required, mode, status,
             endpoint, protocols, metadata
         ) values (
             $1, $2, $3, $4, true, 'desktop', 'online',
             $5, array['http']::text[], '{}'::jsonb
         )",
        &[
            &Uuid::new_v4(),
            &project_id,
            &runtime_id,
            &origin_id,
            &endpoint,
        ],
    )
    .await?;
    record_presence_heartbeat(
        pool,
        &origin_id,
        &project_id,
        OriginPresenceStatus::Online,
        None,
        None,
        None,
    )
    .await?;
    Ok((project_id, origin_id))
}

/// One request of `user_id` to `router`, and its JSON answer.
async fn send(
    router: Router<AppState>,
    state: &AppState,
    request: axum::http::request::Builder,
    body: Body,
) -> anyhow::Result<(StatusCode, JsonValue)> {
    let response = router
        .with_state(state.clone())
        .oneshot(request.body(body)?)
        .await?;
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

/// The controller's answer to `user_id` asking for a token to read a space's
/// files, at `origin_id` or at the default origin.
async fn read_token(
    state: &AppState,
    user_id: &Uuid,
    project_id: &Uuid,
    protocol: &str,
    origin_id: Option<&Uuid>,
) -> anyhow::Result<JsonValue> {
    let session = session_token(state, user_id);
    let (status, grant) = send(
        router(),
        state,
        Request::post("/access_token")
            .header("authorization", format!("Bearer {session}"))
            .header("content-type", "application/json"),
        Body::from(
            json!({
                "projectId": project_id,
                "protocol": protocol,
                "scopes": ["fs.read"],
                "originId": origin_id,
            })
            .to_string(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{grant}");
    Ok(grant)
}

/// The id and mode of the origin `user_id` gets when a request names none, in
/// the space's summary and in a token alike.
async fn default_origin(
    state: &AppState,
    user_id: &Uuid,
    project_id: &Uuid,
    protocol: &str,
) -> anyhow::Result<JsonValue> {
    let session = session_token(state, user_id);
    let (status, summary) = send(
        router(),
        state,
        Request::get(format!("/projects/{project_id}/origin?protocol={protocol}"))
            .header("authorization", format!("Bearer {session}")),
        Body::empty(),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{summary}");
    let grant = read_token(state, user_id, project_id, protocol, None).await?;
    let named = json!([summary["originId"], summary["mode"]]);
    assert_eq!(json!([grant["originId"], grant["mode"]]), named);
    Ok(named)
}

/// What the owner of a machine gets when Studio lists its files: a token for
/// the origin, and then the relayed listing.
async fn list_files(
    state: &AppState,
    owner_user_id: &Uuid,
    project_id: &Uuid,
    origin_id: &Uuid,
) -> anyhow::Result<(StatusCode, JsonValue)> {
    let grant = read_token(state, owner_user_id, project_id, "http", Some(origin_id)).await?;
    let token = grant["token"].as_str().expect("an origin token");
    send(
        router(),
        state,
        Request::get(format!("/origin/{origin_id}/entries"))
            .header("authorization", format!("Bearer {token}")),
        Body::empty(),
    )
    .await
}

/// What Studio gets when it has the first files of a space written.
async fn write_first_files(
    state: &AppState,
    owner_user_id: &Uuid,
    project_id: &Uuid,
) -> anyhow::Result<JsonValue> {
    let session = session_token(state, owner_user_id);
    let (status, answer) = send(
        crate::projects::router(),
        state,
        Request::post(format!("/projects/{project_id}/memory/bootstrap"))
            .header("authorization", format!("Bearer {session}")),
        Body::empty(),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{answer}");
    Ok(answer)
}

fn session_token(state: &AppState, user_id: &Uuid) -> String {
    crate::auth::issue_controller_token(&state.config, user_id)
        .expect("a session token")
        .token
}

/// The relay holds no large file in memory, whichever way it goes, and adds to
/// the answer to a chat's save whether the chat has it. Needs
/// `TEST_DATABASE_URL` (`pnpm test:controller`).
#[tokio::test]
async fn the_relay_passes_files_on_without_holding_them() -> anyhow::Result<()> {
    static PIECE: [u8; 64 * 1024] = [7; 64 * 1024];
    const PIECES: usize = 1024;
    let pool = require_origin_test_pool("the_relay_passes_files_on_without_holding_them").await?;
    let sent = Arc::new(AtomicUsize::new(0));
    let counted = sent.clone();
    let film = move || async move {
        Body::from_stream(stream::iter(0..PIECES).map(move |_| {
            counted.fetch_add(1, Ordering::SeqCst);
            Ok::<_, std::io::Error>(&PIECE[..])
        }))
    };
    let echo = |headers: HeaderMap, body: Body| async move {
        let body = to_bytes(body, usize::MAX).await.expect("the whole body");
        let length = headers["content-length"].to_str().expect("a length");
        Json(json!({ "length": length, "body": String::from_utf8_lossy(&body) }))
    };
    let machine = Router::new().route("/raw/film.mp4", get(film));
    let machine = serve(machine.fallback(echo)).await?;

    let owner = Uuid::new_v4();
    let (space, origin) = insert_machine(&pool, &owner, "instafy-cloud", &machine).await?;
    let state = build_test_state(pool.clone(), tunnels_only("origin-relay-files"));
    let runtime = "select runtime_id from origin_instances where origin_id = $1";
    let runtime = pool.get().await?.query_one(runtime, &[&origin]).await?;
    let token = mint_scoped_token(
        &state.config,
        ScopedTokenRequest {
            audience: origin.to_string(),
            subject: owner.to_string(),
            project_id: space.to_string(),
            origin_id: Some(origin.to_string()),
            runtime_id: Some(runtime.get::<_, Uuid>(0).to_string()),
            protocol: Some("http".to_string()),
            scopes: vec!["fs.read".to_string(), "fs.write".to_string()],
            lease_id: Some(Uuid::new_v4().to_string()),
            run_id: None,
            prefer_runtime: None,
            ttl_seconds: None,
        },
    )
    .expect("an origin token")
    .token;
    let relay = serve(router().with_state(state)).await?;
    let ask = |method: reqwest::Method, path: &str| {
        let request =
            reqwest::Client::new().request(method, format!("{relay}/origin/{origin}/{path}"));
        request.bearer_auth(&token)
    };

    let mut film = ask(reqwest::Method::GET, "raw/film.mp4").send().await?;
    let mut size = film.chunk().await?.expect("a first piece").len();
    let sent = sent.load(Ordering::SeqCst);
    assert!(sent < PIECES / 2, "{sent} pieces were sent for the first");
    while let Some(piece) = film.chunk().await? {
        size += piece.len();
    }
    assert_eq!(size, PIECES * PIECE.len());

    let upload = "x".repeat(3 * 1024 * 1024 + 1);
    let expected = json!({ "length": upload.len().to_string(), "body": upload });
    let answer = ask(reqwest::Method::POST, "apply")
        .body(upload)
        .send()
        .await?;
    assert!(answer.json::<JsonValue>().await? == expected);

    // The second answer is over 1 MiB, since it repeats every quote with its escapes.
    let quotes = "\"".repeat(300_000);
    for (message, receipt) in [("Save", json!(false)), (&quotes, JsonValue::Null)] {
        let id = Uuid::new_v4();
        let save = json!({ "chatSaveMessageId": id, "paths": ["a.md"], "message": message });
        let passed_on = json!({ "paths": ["a.md"], "message": message }).to_string();
        let answer = ask(reqwest::Method::POST, "git/sync").json(&save);
        let answer: JsonValue = answer.send().await?.json().await?;
        assert_eq!(answer["length"], passed_on.len().to_string());
        assert!(answer["body"] == passed_on);
        assert_eq!(answer["chatSaveRecorded"], receipt);
    }
    Ok(())
}

/// The address `router` is served at.
async fn serve(router: Router) -> anyhow::Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = format!("http://{}", listener.local_addr()?);
    tokio::spawn(async move { axum::serve(listener, router).await });
    Ok(address)
}

/// An own machine without its tunnel gets nothing from the relay or from the
/// writer of a space's first files, and its owner reads why. A hosted machine
/// at the same address is relayed to and asked for its first files, but not
/// followed to another address. Once the operator allows private networks the
/// own one is relayed to as well. Needs `TEST_DATABASE_URL`
/// (`pnpm test:controller`).
#[tokio::test]
async fn the_relay_refuses_an_own_machine_without_its_tunnel_and_reaches_a_hosted_one(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool(
        "the_relay_refuses_an_own_machine_without_its_tunnel_and_reaches_a_hosted_one",
    )
    .await?;
    let elsewhere = MockServer::start_async().await;
    let landed = elsewhere
        .mock_async(|_when, then| {
            then.status(200).json_body(json!({}));
        })
        .await;
    // The machine lists its files, has none of the first files yet, and answers
    // anything else with a redirect. The first mock that fits answers.
    let machine = MockServer::start_async().await;
    let listings = machine
        .mock_async(|when, then| {
            when.method(MockMethod::GET).path("/entries");
            then.status(200).json_body(json!([]));
        })
        .await;
    let missing_files = machine
        .mock_async(|when, then| {
            when.method(MockMethod::GET).path_contains("/files/");
            then.status(404).json_body(json!({}));
        })
        .await;
    let redirects = machine
        .mock_async(|_when, then| {
            then.status(302).header("location", elsewhere.url("/"));
        })
        .await;
    let owner = Uuid::new_v4();
    let endpoint = machine.base_url();
    let (own_space, own_origin) = insert_machine(&pool, &owner, "self-hosted", &endpoint).await?;
    let (hosted_space, hosted_origin) =
        insert_machine(&pool, &owner, "instafy-cloud", &endpoint).await?;
    let mut state = build_test_state(pool.clone(), tunnels_only("origin-contact-relay"));

    let (status, refusal) = list_files(&state, &owner, &own_space, &own_origin).await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{refusal}");
    assert_eq!(refusal["code"], ORIGIN_NEEDS_TUNNEL_CODE);

    let first_files = write_first_files(&state, &owner, &own_space).await?;
    assert_eq!(first_files["ok"], false, "{first_files}");
    assert_eq!(first_files["reason"], refusal["message"]);

    // An origin with no runtime on record counts as a person's own machine.
    let (_, Json(error)) = ensure_origin_contact_allowed(&state, &origin_at(&endpoint), None)
        .await
        .expect_err("no runtime on record");
    assert_eq!(error.code.as_deref(), Some(ORIGIN_NEEDS_TUNNEL_CODE));
    for nothing_sent in [&listings, &missing_files, &redirects] {
        assert_eq!(nothing_sent.hits_async().await, 0);
    }

    let (status, listing) = list_files(&state, &owner, &hosted_space, &hosted_origin).await?;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(listings.hits_async().await, 1);

    // The write is redirected, and then, with that mock gone, the first read.
    let written = write_first_files(&state, &owner, &hosted_space).await?;
    assert_eq!(
        written["reason"], "origin apply failed (302): ",
        "{written}"
    );
    missing_files.delete_async().await;
    let read = write_first_files(&state, &owner, &hosted_space).await?;
    assert_eq!(
        read["reason"], "origin file lookup failed (302): ",
        "{read}"
    );
    assert_eq!(landed.hits_async().await, 0);

    state.config.self_hosted_origin_private_networks = true;
    let (status, listing) = list_files(&state, &owner, &own_space, &own_origin).await?;
    assert_eq!(status, StatusCode::OK, "{listing}");
    assert_eq!(listings.hits_async().await, 2);

    sql(
        &pool,
        "delete from projects where id = any($1)",
        &[&vec![own_space, hosted_space]],
    )
    .await?;
    sql(&pool, "delete from auth.users where id = $1", &[&owner]).await?;
    Ok(())
}

/// The gateway stands in for an own machine without its tunnel only when that
/// machine says it saves to the space's git, for HTTP, and where there is a
/// gateway. Then the first files are asked of the gateway too, and a request
/// that names the machine is still refused. Needs `TEST_DATABASE_URL`
/// (`pnpm test:controller`).
#[tokio::test]
async fn the_gateway_stands_in_for_an_own_machine_that_saves_to_the_spaces_git(
) -> anyhow::Result<()> {
    let pool = require_origin_test_pool(
        "the_gateway_stands_in_for_an_own_machine_that_saves_to_the_spaces_git",
    )
    .await?;
    let machine = MockServer::start_async().await;
    let asked = machine
        .mock_async(|_when, then| {
            then.status(500);
        })
        .await;
    let gateway = MockServer::start_async().await;
    gateway
        .mock_async(|_when, then| {
            then.status(500).body("the gateway");
        })
        .await;
    let owner = Uuid::new_v4();
    let here = machine.base_url();
    let (space, own_origin) = insert_machine(&pool, &owner, "self-hosted", &here).await?;
    let mut state = build_test_state(pool.clone(), tunnels_only("origin-contact-stand-in"));
    state.config.previews.tunnel_domain = Some("tunnels.example".to_string());

    let saves = |answer: bool| Some(json!({ "savesToSpaceGit": answer }));
    // What the machine registered, the protocol, whether there is a gateway and
    // whether private networks are allowed. The gateway is named in the last.
    for (metadata, endpoint, protocol, has_gateway, private_networks, stands_in) in [
        (None, here.as_str(), "http", true, false, false),
        (saves(false), here.as_str(), "http", true, false, false),
        (saves(true), here.as_str(), "webdav", true, false, false),
        (saves(true), here.as_str(), "http", false, false, false),
        (saves(true), TUNNEL, "http", true, false, false),
        (saves(true), here.as_str(), "http", true, true, false),
        (saves(true), here.as_str(), "http", true, false, true),
    ] {
        sql(
            &pool,
            "update workspace_origins
             set metadata = $2, endpoint = $3, protocols = array['http', 'webdav']
             where id = $1",
            &[&own_origin, &metadata, &endpoint],
        )
        .await?;
        state.config.hosted_origin_endpoint = has_gateway.then(|| gateway.base_url());
        state.config.self_hosted_origin_private_networks = private_networks;
        let named = if stands_in {
            json!([hosted_origin_id_for_project(&space), "hosted"])
        } else {
            json!([own_origin, "desktop"])
        };
        assert_eq!(
            default_origin(&state, &owner, &space, protocol).await?,
            named,
            "{metadata:?}, {endpoint}, {protocol}, gateway: {has_gateway}, \
             private networks: {private_networks}"
        );
    }

    let first_files = write_first_files(&state, &owner, &space).await?;
    assert_eq!(
        first_files["reason"],
        "origin file lookup failed (500): the gateway"
    );
    let (status, refusal) = list_files(&state, &owner, &space, &own_origin).await?;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{refusal}");
    assert_eq!(refusal["code"], ORIGIN_NEEDS_TUNNEL_CODE);
    assert_eq!(asked.hits_async().await, 0);

    sql(&pool, "delete from projects where id = $1", &[&space]).await?;
    sql(&pool, "delete from auth.users where id = $1", &[&owner]).await?;
    Ok(())
}
