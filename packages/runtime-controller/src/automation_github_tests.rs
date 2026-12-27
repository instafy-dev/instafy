use super::*;
use axum::{
    body::Bytes,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::IntoResponse,
    Json, Router,
};
use chrono::{Duration, Utc};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

fn target() -> GithubTarget {
    serde_json::from_value(json!({
        "appId": 10, "installationId": 20, "accountId": 30, "repositoryId": 9007199254740993_i64,
        "organization": "example-org", "repository": "example-repo",
    }))
    .unwrap()
}

// The installation token must be minted without repository or permission
// filters. A narrowed inventory could hide an installation with extra grants.
const APP: &str = "/app";
const INSTALL: &str = "/repos/example-org/example-repo/installation";
const MINT: &str = "/app/installations/20/access_tokens";
const LIST: &str = "/installation/repositories?per_page=2";
const REPO: &str = "/repos/example-org/example-repo";
const REVOKE: &str = "/installation/token";

fn responses() -> [Value; 6] {
    let owner = json!({"id":30, "type":"Organization", "login":"example-org"});
    let application =
        json!({"id":10, "owner":owner, "permissions":{"metadata":"read"}, "events":[]});
    let installation = json!({"id":20, "app_id":10, "account":owner, "target_type":"Organization",
        "target_id":30, "suspended_at":null, "repository_selection":"selected",
        "permissions":{"metadata":"read"}, "events":[]});
    let token = json!({"token":"test-installation", "permissions":{"metadata":"read"},
        "repository_selection":"selected", "expires_at":(Utc::now()+Duration::minutes(55)).to_rfc3339()});
    let repository = json!({"id":9007199254740993_i64, "owner":owner, "full_name":"example-org/example-repo",
        "private":false,"visibility":"public","fork":false,"disabled":false,"archived":false});
    let inventory = json!({"total_count":1,"repositories":[repository]});
    [
        application,
        installation.clone(),
        token,
        inventory,
        repository,
        installation,
    ]
}

async fn inspect(data: [Value; 6], expected: &[&str], revoke: StatusCode) -> Result<(), ()> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let app = Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let path = uri.to_string();
            let mut calls = record.lock().unwrap();
            let index = calls.len();
            calls.push(path.clone());
            let reply = if path == REVOKE {
                Value::Null
            } else {
                data.get(index).cloned().unwrap_or_default()
            };
            drop(calls);
            async move {
                let bearer = if matches!(path.as_str(), LIST | REPO | REVOKE) {
                    "Bearer test-installation"
                } else {
                    "Bearer test-app"
                };
                assert_eq!(headers["authorization"], bearer);
                let status = match path.as_str() {
                    MINT => {
                        assert_eq!(method, Method::POST);
                        assert!(body.is_empty() || body.as_ref() == b"{}");
                        StatusCode::CREATED
                    }
                    REVOKE => {
                        assert_eq!(method, Method::DELETE);
                        return revoke.into_response();
                    }
                    _ => {
                        assert_eq!(method, Method::GET);
                        StatusCode::OK
                    }
                };
                (status, Json(reply)).into_response()
            }
        },
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", socket.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    let result = verify_authenticated(&target(), &origin, "test-app").await;
    task.abort();
    assert_eq!(seen.lock().unwrap().as_slice(), expected);
    result
}

#[tokio::test]
async fn github_exact_installation_preserves_large_ids_and_revokes_after_recheck() {
    let all = [APP, INSTALL, MINT, LIST, REPO, INSTALL, REVOKE];
    assert_eq!(
        inspect(responses(), &all, StatusCode::NO_CONTENT).await,
        Ok(())
    );
    assert_eq!(
        inspect(responses(), &all, StatusCode::FORBIDDEN).await,
        Err(())
    );
}

#[tokio::test]
async fn github_optional_grant_fields_and_list_visibility_can_be_omitted() {
    let calls = [APP, INSTALL, MINT, LIST, REPO, INSTALL, REVOKE];
    for include_repos in [false, true] {
        let mut replies = responses();
        replies[2].as_object_mut().unwrap().remove("permissions");
        replies[2]
            .as_object_mut()
            .unwrap()
            .remove("repository_selection");
        replies[3]["repositories"][0]
            .as_object_mut()
            .unwrap()
            .remove("visibility");
        if include_repos {
            replies[2]["repositories"] = replies[3]["repositories"].clone();
        }
        assert_eq!(
            inspect(replies, &calls, StatusCode::NO_CONTENT).await,
            Ok(())
        );
    }
}

#[tokio::test]
async fn github_contradictory_projections_or_missing_public_proof_fail_closed() {
    let calls = [APP, INSTALL, MINT, LIST, REPO];
    for step in [2, 3] {
        for (field, value) in [
            ("id", json!(9007199254740992_i64)),
            ("visibility", json!("internal")),
            ("disabled", json!(true)),
            ("private", json!(true)),
        ] {
            let mut replies = responses();
            let mut projection = replies[4].clone();
            projection[field] = value;
            replies[step]["repositories"] = json!([projection]);
            let mut expected = calls[..=step].to_vec();
            expected.push(REVOKE);
            assert_eq!(
                inspect(replies, &expected, StatusCode::NO_CONTENT).await,
                Err(())
            );
        }
    }
    let mut replies = responses();
    replies[4].as_object_mut().unwrap().remove("visibility");
    assert_eq!(
        inspect(
            replies,
            &[APP, INSTALL, MINT, LIST, REPO, REVOKE],
            StatusCode::NO_CONTENT
        )
        .await,
        Err(())
    );
}

#[tokio::test]
async fn github_no_token_for_wrong_or_suspended_installation() {
    let mut replies = responses();
    replies[0]["events"] = json!(["push"]);
    assert_eq!(
        inspect(replies, &[APP], StatusCode::NO_CONTENT).await,
        Err(())
    );
    for (field, value) in [
        ("app_id", json!(11)),
        ("target_id", json!(31)),
        ("id", json!(21)),
        (
            "account",
            json!({"type":"User","id":30,"login":"example-org"}),
        ),
        ("suspended_at", json!("now")),
        ("repository_selection", json!("all")),
        ("permissions", json!({"metadata":"read","contents":"read"})),
    ] {
        let mut replies = responses();
        replies[1][field] = value;
        assert_eq!(
            inspect(replies, &[APP, INSTALL], StatusCode::NO_CONTENT).await,
            Err(())
        );
    }
}

#[tokio::test]
async fn github_repository_or_grant_drift_revokes_before_returning() {
    let all = [APP, INSTALL, MINT, LIST, REPO, INSTALL];
    for (index, field, value) in [
        (
            2,
            "permissions",
            json!({"metadata":"read","contents":"write"}),
        ),
        (2, "expires_at", json!("2001-01-01T00:00:00Z")),
        (2, "repository_selection", json!("all")),
        (2, "repositories", json!([])),
        (3, "repository_selection", json!("all")),
        (3, "total_count", json!(2)),
        (3, "repositories", json!([responses()[4], responses()[4]])),
        (4, "id", json!(9007199254740992_i64)),
        (4, "private", json!(true)),
        (4, "fork", json!(true)),
        (4, "visibility", json!("internal")),
        (4, "archived", json!(true)),
        (4, "disabled", json!(true)),
        (4, "full_name", json!("example-org/changed")),
        (5, "suspended_at", json!("now")),
        (
            5,
            "permissions",
            json!({"metadata":"read","pull_requests":"write"}),
        ),
    ] {
        let mut replies = responses();
        replies[index][field] = value;
        let mut calls = all[..=index].to_vec();
        calls.push(REVOKE);
        assert_eq!(
            inspect(replies, &calls, StatusCode::NO_CONTENT).await,
            Err(())
        );
    }
}

#[test]
fn github_rejects_invalid_identifiers_and_unsafe_selector_paths() {
    for value in [
        json!(0),
        json!(-1),
        json!(10.5),
        json!("10"),
        json!(i64::MAX as u64 + 1),
    ] {
        let config = json!({
            "appId":value, "installationId":20, "accountId":30, "repositoryId":40,
            "organization":"example-org","repository":"example-repo",
        });
        assert!(serde_json::from_value::<GithubTarget>(config).is_err());
    }
    for repo in [
        "",
        ".",
        "..",
        "repo?scope=all",
        "other/target",
        "%2fother",
        "owner#repo",
    ] {
        let mut t = target();
        t.repository = repo.into();
        assert!(!t.valid());
    }
    let mut t = target();
    t.organization = "../another".into();
    assert!(!t.valid());
}

#[tokio::test]
async fn github_rejects_redirects_pagination_and_large_responses_without_echoing_details() {
    use httpmock::{Method::GET, MockServer};
    let server = MockServer::start_async().await;
    let destination = server
        .mock_async(|when, then| {
            when.method(GET).path("/other");
            then.status(200).json_body(responses()[0].clone());
        })
        .await;
    for scenario in ["redirect", "denied", "paginated", "oversize"] {
        let mock = server
            .mock_async(|when, then| {
                when.method(GET).path(APP);
                match scenario {
                    "redirect" => {
                        then.status(302).header("Location", "/other");
                    }
                    "denied" => {
                        then.status(403).body("private provider details");
                    }
                    "paginated" => {
                        then.status(200)
                            .header("Link", "<page2>; rel=next")
                            .json_body(responses()[0].clone());
                    }
                    _ => {
                        then.status(200).body("a".repeat(150_000));
                    }
                };
            })
            .await;
        assert_eq!(
            verify_authenticated(&target(), &server.base_url(), "test-app").await,
            Err(())
        );
        mock.assert_async().await;
        mock.delete_async().await;
    }
    destination.assert_hits_async(0).await;
}

#[tokio::test]
async fn github_invalid_key_yields_no_signing_or_provider_details() {
    assert_eq!(
        verify(&target(), b"invalid synthetic signing input").await,
        Err(())
    );
}
