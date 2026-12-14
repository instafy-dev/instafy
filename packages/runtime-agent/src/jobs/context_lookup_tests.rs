//! Scope order, filtering and per-lookup connection reuse on a local controller.
use super::tests::{test_job_processor, test_lease_job};
use super::{JobProcessor, LeaseJob};
use axum::{
    Json, Router,
    extract::ConnectInfo,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Mutex;
use std::{collections::HashMap, path::Path, sync::Arc};
use uuid::Uuid;

type Calls = Arc<Mutex<Vec<(String, SocketAddr)>>>;

async fn fixture(
    root: &Path,
    conversation: &'static [&'static str],
    refuse: bool,
) -> (JobProcessor, LeaseJob, Calls) {
    let mut job = test_lease_job(None, json!({}));
    let project = job.project_id.unwrap();
    let chat = Uuid::new_v4();
    job.conversation_id = Some(chat);
    job.controller_token = Some("fixture-context".into());
    let calls = Calls::default();
    let observed = calls.clone();
    let app = Router::new().route(
        &format!("/projects/{project}/agent-contexts"),
        get(
            move |ConnectInfo(peer): ConnectInfo<SocketAddr>,
                  uri: axum::http::Uri,
                  headers: HeaderMap| {
                let observed = observed.clone();
                async move {
                    assert_eq!(headers["authorization"], "Bearer fixture-context");
                    let url = reqwest::Url::parse(&format!("http://fixture.invalid{uri}")).unwrap();
                    let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
                    let kind = &q["scopeKind"];
                    let texts = match kind.as_str() {
                        "conversation" => {
                            assert_eq!(q["scopeId"], chat.to_string());
                            conversation
                        }
                        "project" => {
                            assert_eq!(q["scopeId"], project.to_string());
                            &["sample project"][..]
                        }
                        _ => panic!("unexpected scope"),
                    };
                    assert_eq!(q["limit"], "12");
                    assert_eq!(q.len(), 3);
                    observed.lock().unwrap().push((kind.clone(), peer));
                    if refuse && kind == "conversation" {
                        return (StatusCode::FORBIDDEN, Json(json!([])));
                    }
                    let cards: Vec<_> = texts
                        .iter()
                        .map(|text| {
                            json!({
                                "agent": {"handle":"fixture"},
                                "scopeKind":kind, "scopeId":q["scopeId"], "context":text
                            })
                        })
                        .collect();
                    (StatusCode::OK, Json(json!(cards)))
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = (*test_job_processor(root).config).clone();
    config.controller_base_url = format!("http://{}/", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (JobProcessor::new(Arc::new(config)), job, calls)
}

async fn lookup(processor: &JobProcessor, job: &LeaseJob) -> Vec<String> {
    processor
        .load_relevant_project_context_cards(job, job.project_id.unwrap(), "sample")
        .await
        .into_iter()
        .map(|c| c.context)
        .collect()
}

#[tokio::test]
async fn fewer_than_four_unique_matches_still_need_the_project_scope() {
    let root = tempfile::tempdir().unwrap();
    let (processor, job, calls) = fixture(
        root.path(),
        &["sample A", "irrelevant", "sample B", "sample B", "sample C"],
        false,
    )
    .await;
    assert_eq!(
        lookup(&processor, &job).await,
        ["sample A", "sample B", "sample C", "sample project"]
    );
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "conversation");
    assert_eq!(calls[1].0, "project");
    assert_eq!(calls[0].1, calls[1].1);
}

#[tokio::test]
async fn a_full_conversation_result_needs_no_project_read() {
    let root = tempfile::tempdir().unwrap();
    let (processor, job, calls) = fixture(
        root.path(),
        &["sample A", "sample B", "sample C", "sample D", "sample E"],
        false,
    )
    .await;
    assert_eq!(
        lookup(&processor, &job).await,
        ["sample A", "sample B", "sample C", "sample D"]
    );
    assert_eq!(calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_failed_conversation_read_does_not_prevent_a_project_read() {
    let root = tempfile::tempdir().unwrap();
    let (processor, mut job, calls) = fixture(root.path(), &[], true).await;
    assert_eq!(lookup(&processor, &job).await, ["sample project"]);
    assert_eq!(calls.lock().unwrap().len(), 2);
    job.conversation_id = None;
    assert_eq!(lookup(&processor, &job).await, ["sample project"]);
    assert_eq!(calls.lock().unwrap().len(), 3);
    assert!(
        processor
            .load_relevant_project_context_cards(&job, job.project_id.unwrap(), "ok")
            .await
            .is_empty()
    );
    job.controller_token = None;
    assert!(lookup(&processor, &job).await.is_empty());
    assert_eq!(calls.lock().unwrap().len(), 3);
}
