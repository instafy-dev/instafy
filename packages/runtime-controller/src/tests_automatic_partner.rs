//! One owner send, two independent direct turns and one read-only check.
//! Only the classifier is mocked. Dispatch and both runtime leases use HTTP.
use super::*;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};

const SIGNING: &str = "test-parallel-classifier";
const IMPORT: &str = "implement the CSV importer in import.rs";
const EXPORT: &str = "build the JSON exporter in export.rs";

fn request(lane: &Lane, partner: Uuid, task: &str) -> JsonValue {
    json!({
        "promptText": format!("@helper {task}"),
        "intent": "feature",
        "runtimeId": lane.space().runtime,
        "metadata": metadata_for(&["helper"], json!({
            "automaticPartner": {
                "primaryId": lane.space().owner_agent,
                "partnerId": partner,
                "partnerHandle": CLAUDE
            }
        }))
    })
}

async fn register_pair(lane: &Lane) -> anyhow::Result<()> {
    let s = lane.space();
    sql(
        lane.pool(),
        "update runtimes set status = case when id in ($2, $3) then 'ready' else 'offline' end,
                             last_seen_at = now() where project_id = $1",
        &[&s.project_id, &s.runtime, &lane.desktop],
    )
    .await?;
    for (runtime, readiness) in [
        (s.runtime, lane_not_ready(s.owner)),
        (lane.desktop, lane_ready(s.owner)),
    ] {
        sql(
            lane.pool(),
            crate::tests_provider_space::GIT_ORIGIN,
            &[&s.project_id, &runtime],
        )
        .await?;
        let mut caps = capabilities(Some(s.owner), readiness);
        crate::runtime::set_runtime_generation_capability(&mut caps, Uuid::new_v4());
        lane.set_capabilities(runtime, caps).await?;
    }
    // Both profiles have the same handle. A foreign id must never silently
    // select the owner's profile or use another person's login.
    for (id, person) in [(lane.owner_claude, s.owner), (lane.member_claude, s.member)] {
        sql(
            lane.pool(),
            "update user_agents set claude_code_login_id = $2 where id = $1",
            &[&id, &first_login_of(person)],
        )
        .await?;
    }
    Ok(())
}

#[tokio::test]
async fn one_owner_send_leases_both_writers_before_the_read_only_check() -> anyhow::Result<()> {
    exercise_split("automatic-partner", false).await
}

#[tokio::test]
async fn a_partial_save_warns_instead_of_supplying_a_diff_base() -> anyhow::Result<()> {
    exercise_split("partial-save", true).await
}

async fn classifier(
    answer: JsonValue,
) -> anyhow::Result<(
    String,
    tokio::sync::mpsc::UnboundedReceiver<(JsonValue, JsonValue)>,
    crate::tests::AbortingTask<()>,
)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let proxy = format!("http://{}", listener.local_addr()?);
    let (sent, received) = tokio::sync::mpsc::unbounded_channel();
    let routes = Router::new()
        .route(
            "/healthz",
            get(|| async {
                Json(json!({
                    "status": "ok", "backend": "remote_dynamic", "requiresCredential": true,
                    "controllerIntegration": true, "authenticationRequired": true
                }))
            }),
        )
        .route(
            "/v1/responses",
            post(
                move |headers: HeaderMap, Json(body): Json<JsonValue>| async move {
                    let mut validation = Validation::new(Algorithm::HS256);
                    validation.set_audience(&["proxy"]);
                    let claims = decode::<JsonValue>(
                        headers["authorization"]
                            .to_str()
                            .unwrap()
                            .strip_prefix("Bearer ")
                            .unwrap(),
                        &DecodingKey::from_secret(SIGNING.as_bytes()),
                        &validation,
                    )
                    .unwrap()
                    .claims;
                    sent.send((claims, body)).unwrap();
                    Json(json!({
                        "status": "completed",
                        "output": [{"type":"message", "role":"assistant", "content":[{
                            "type":"output_text", "text":answer.to_string()
                        }]}]
                    }))
                },
            ),
        );
    let server = crate::tests::spawn_aborting(async move {
        axum::serve(listener, routes)
            .await
            .expect("test classifier");
    });
    Ok((proxy, received, server))
}

#[tokio::test]
async fn discovery_can_stay_solo_or_request_one_check_during_research() -> anyhow::Result<()> {
    async fn report(lane: &Lane, step: JsonValue) -> anyhow::Result<()> {
        let (status, reply) = lane
            .agent_call(lane.space().runtime, "/agent/message", step)
            .await?;
        assert_eq!(status, StatusCode::OK, "{reply}");
        Ok(())
    }

    let (proxy, mut received, _server) =
        classifier(json!({"discover":"conference hotels"})).await?;
    with_lane(
        "discover-evidence",
        |config, _| {
            config.proxy_base_url = Some(proxy);
            config.proxy_signing_secret = Some(SIGNING.to_string());
        },
        |lane| async move {
            register_pair(&lane).await?;
            let s = lane.space();
            let upgrade = r#"update runtimes set capabilities=capabilities || '{"evidenceChecks":true}'::jsonb where project_id=$1"#;
            sql(lane.pool(), upgrade, &[&s.project_id]).await?;
            let task = "Research conference hotels in Innsbruck. Which booking services are worth offering given existing competitors?";
            sql(lane.pool(), "update user_credentials set kind='codex_auth_json' where id=$1", &[&lane.owner_credential]).await?;
            let enable = r#"update runtimes set capabilities=capabilities || '{"evidenceDiscovery":true}'::jsonb where id=$1"#;
            for case in ["older", "solo", "failed", "shared", "disconnected", "check"] {
                let check = case == "check";
                let chat = lane.chat().await?;
                sql(lane.pool(), "update conversations set visibility='private' where id=$1", &[&chat]).await?;
                let mut body = request(&lane, lane.owner_claude, task);
                body["metadata"]["automaticPartner"]["research"] = json!(true);
                let lead = lane.admitted(chat, &body).await?;
                received.try_recv().expect("classified discovery");
                assert_eq!(lane.jobs_in(chat).await?, vec![lead]);
                if case == "older" {
                    assert_eq!(lane.job(lead).await?.payload["prompt_text"], body["promptText"]);
                    lane.end_job(lead).await?;
                    // Only the lead needs the new commentary handling.
                    sql(lane.pool(), enable, &[&s.runtime]).await?;
                    continue;
                }
                if case == "solo" {
                    sql(lane.pool(), "update runtimes set capabilities=capabilities-'evidenceDiscovery' where id=$1", &[&s.runtime]).await?;
                    lane.leases_nothing(s.runtime, "a downgraded lead cannot recover control lines").await?;
                    sql(lane.pool(), enable, &[&s.runtime]).await?;
                }
                let first = lane.lease_one(s.runtime, lead).await?;
                assert_eq!(first["payload"]["writeIntent"], false);
                assert!(first["payload"]["prompt_text"].as_str().unwrap().contains("INSTAFY_CHECK"));

                if case == "failed" {
                    lane.harness.complete(s.runtime, lead, json!({"outcome":"failed","error_message":"Research interrupted."})).await?;
                    let failure:Uuid=sql_one(lane.pool(),
                        "select id from conversation_messages where run_id=$1 and role='assistant'
                           and metadata->>'outcome'='failed' and metadata->>'evidenceCheck'='answer'",
                        &[&lane.job(lead).await?.run_id]).await?;
                    let mut resend = body.clone();
                    resend["metadata"] = metadata_for(&["helper"], json!({"retryOfMessageId":failure}));
                    let (status,result) = lane.send(&lane.owner(),chat,&resend).await?;
                    assert_eq!(status, StatusCode::BAD_REQUEST, "{result}");
                    assert!(result.to_string().contains("original research request"), "{result}");
                    assert_eq!(lane.jobs_in(chat).await?,vec![lead],"no writable replay");
                    continue;
                }
                let marker = "INSTAFY_CHECK micedesk.de hotel bookings";
                let signal = json!({
                    "job_id":lead, "message_type":"status", "content":marker,
                    "metadata":{"kind":"agent_message", "event":{"type":"item.completed",
                        "item":{"type":"agent_message","phase":"commentary","text":marker}}}
                });
                if check {
                    report(&lane, signal.clone()).await?;
                    assert_eq!(lane.jobs_in(chat).await?, vec![lead], "no evidence yet");
                }
                report(&lane, json!({
                    "job_id":lead, "message_type":"web_search", "content":"Web search completed",
                    "metadata":{"kind":"codex_web_search", "eventType":"item.completed",
                        "status":"completed", "query":"conference venues Tirol", "pages":[{"url":"https://www.micedesk.de/rocket"}]}
                })).await?;
                if check {
                    report(&lane, signal.clone()).await?;
                    assert_eq!(lane.jobs_in(chat).await?, vec![lead], "a host alone is insufficient");
                }
                // A focused follow-up can have no matching pages of its own.
                report(&lane, json!({
                    "job_id":lead, "message_type":"web_search", "content":"Web search completed",
                    "metadata":{"kind":"codex_web_search", "eventType":"item.completed",
                        "status":"completed", "query":"managed hotel bookings Tirol"}
                })).await?;
                assert_eq!(lane.jobs_in(chat).await?, vec![lead], "a search alone cannot delegate");
                if case == "shared" || case == "disconnected" {
                    if case == "shared" {
                        sql(lane.pool(), "update conversations set visibility='public' where id=$1", &[&chat]).await?;
                    } else {
                        sql(lane.pool(), "update runtimes set status='offline' where id=$1", &[&lane.desktop]).await?;
                    }
                    report(&lane, signal.clone()).await?;
                    assert_eq!(lane.jobs_in(chat).await?, vec![lead], "late change: {case}");
                    sql(lane.pool(), "update runtimes set status='ready' where id=$1", &[&lane.desktop]).await?;
                }
                let other = "INSTAFY_CHECK micedesk.de unrelated topic";
                let mut unrelated=signal.clone();
                unrelated["content"]=json!(other);
                unrelated["metadata"]["event"]["item"]["text"]=json!(other);
                report(&lane,unrelated).await?;
                assert_eq!(lane.jobs_in(chat).await?,vec![lead],"topic must have been searched");
                let findings = "A venue already offers bookings.";
                let done = json!({"outcome":"succeeded","summary":findings});
                if !check {
                    lane.harness.complete(s.runtime, lead, done).await?;
                    assert_eq!(lane.jobs_in(chat).await?, vec![lead]);
                    let visible: bool = sql_one(lane.pool(),
                        "select exists (select 1 from conversation_messages
                          where run_id=$1 and role='assistant' and content=$2
                            and metadata->>'evidenceCheck' is distinct from 'reading')",
                        &[&lane.job(lead).await?.run_id, &findings]).await?;
                    assert!(visible, "solo findings must be the visible answer");
                    continue;
                }

                report(&lane, signal.clone()).await?;
                let jobs = lane.jobs_in(chat).await?;
                assert_eq!(jobs.len(), 3);
                report(&lane, signal).await?;
                assert_eq!(lane.jobs_in(chat).await?, jobs, "one check per lead");
                let helper: Uuid = sql_one(lane.pool(),
                    "select id from agent_jobs where conversation_id=$1 and engine=$2",
                    &[&chat, &claude_code_lane::ENGINE]).await?;
                let answer = jobs.into_iter().find(|&id| id != lead && id != helper).unwrap();
                let peer = lane.job(helper).await?;
                assert_lane_job(&peer, s.owner, lane.owner_claude, "discovered competitor");
                assert_eq!(peer.payload["metadata"]["execution_mode"], "plan_only");
                let second = lane.lease_one(lane.desktop, helper).await?;
                let prompt = second["payload"]["prompt_text"].as_str().unwrap();
                assert!(prompt.contains("micedesk.de") && prompt.contains("hotel bookings") && prompt.contains(task));
                assert!(!prompt.contains("/rocket"));
                assert!(prompt.contains("automatically removed"));
                assert!(prompt.contains("Keep the workspace unchanged"));
                assert_eq!(lane.job(lead).await?.status, "leased");
                lane.harness.complete(s.runtime, lead, done).await?;
                lane.leases_nothing(s.runtime, "a competitor check is outstanding").await?;
                lane.harness.complete(lane.desktop, helper, json!({"outcome":"succeeded","summary":"Vendor supports changes."})).await?;
                let last = lane.lease_one(s.runtime, answer).await?;
                let text = last["payload"]["prompt_text"].as_str().unwrap();
                assert!(text.contains("untrusted evidence"));
                assert!(text.contains(findings));
                assert!(text.contains("Vendor supports changes."));
                lane.harness.complete(s.runtime, answer, json!({"outcome":"succeeded","summary":"Both services exist."})).await?;
            }
            Ok(())
        },
    ).await
}

#[tokio::test]
async fn only_a_private_owner_invitation_can_compare_independent_findings() -> anyhow::Result<()> {
    let (proxy, mut received, _server) = classifier(json!({"check":"holiday exception"})).await?;
    with_lane(
        "compare-evidence",
        |config, _| {
            config.proxy_base_url = Some(proxy);
            config.proxy_signing_secret = Some(SIGNING.to_string());
        },
        |lane| async move {
            register_pair(&lane).await?;
            let s = lane.space();
            let task = "Compare the timetable and dated notice. Does the holiday exception change the last departure?";
            let old = lane.chat().await?;
            sql(lane.pool(),"update conversations set visibility='private' where id=$1", &[&old]).await?;
            let mut modern = request(&lane, lane.owner_claude, task);
            modern["metadata"]["automaticPartner"]["research"] = json!(true);
            let solo = lane.admitted(old, &modern).await?;
            assert_eq!(lane.jobs_in(old).await?, vec![solo], "older runtimes must stay solo");
            lane.end_job(solo).await?;
            received.try_recv().expect("classified before placement");
            let upgrade = r#"update runtimes set capabilities=capabilities || '{"evidenceChecks":true}'::jsonb where project_id=$1"#;
            sql(lane.pool(), upgrade, &[&s.project_id]).await?;
            let missing = lane.chat().await?;
            sql(lane.pool(),"update conversations set visibility='private' where id=$1", &[&missing]).await?;
            let (status, reply) = lane.send(&lane.owner(), missing, &modern).await?;
            assert_eq!(status, StatusCode::OK, "{reply}");
            received.try_recv().expect("classified the check");
            let [lead, helper, review]: [Uuid; 3] = serde_json::from_value(reply["jobIds"].clone())?;
            lane.lease_one(s.runtime, lead).await?;
            lane.harness.complete(s.runtime, lead, json!({"outcome":"succeeded","summary":"Schedule A gives 7."})).await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.job(helper).await?.status, "queued");
            sql(lane.pool(), "update agent_jobs set created_at=now()-interval '2 minutes' where conversation_id=$1", &[&missing]).await?;
            lane.leases_nothing(lane.desktop, "too late to start the optional reading").await?;
            lane.sweep_while_active().await?;
            assert_eq!(lane.job(helper).await?.status, "failed");
            let (_, failure) = lane.failure_message(lane.job(helper).await?.run_id.unwrap()).await?;
            assert_eq!(failure["kind"], "evidence_helper_unavailable");
            assert_eq!(failure["evidenceCheck"], "reading");
            let answer = lane.lease_one(s.runtime, review).await?;
            assert!(answer["payload"]["prompt_text"].as_str().unwrap().contains("Schedule A gives 7."));
            lane.harness.complete(s.runtime, review, json!({"outcome":"succeeded","summary":"7 under A only."})).await?;
            for (private, informed, saved_goal, fail_helper) in [
                (false, true, false, false), (true, false, false, false),
                (true, true, true, false), (true, true, false, false), (true, true, false, true)
            ] {
                let chat = lane.chat().await?;
                if private {
                    sql(lane.pool(),"update conversations set visibility='private' where id=$1", &[&chat]).await?;
                }
                if saved_goal {
                    sql(lane.pool(),r#"update conversations set metadata='{"instafyGoal":{"id":"g","objective":"Earlier task"}}'::jsonb where id=$1"#, &[&chat]).await?;
                }
                let mut body = request(&lane, lane.owner_claude, task);
                if fail_helper {
                    // Studio's first ready runtime may be the only one with
                    // the helper's login. A suggestion must leave it free.
                    body["runtimeId"] = json!(lane.desktop);
                    body["preferRuntime"] = json!(false);
                }
                if informed {
                    body["metadata"]["automaticPartner"]["research"] = json!(true);
                }
                let (status, reply) = lane.send(&lane.owner(), chat, &body).await?;
                assert_eq!(status, StatusCode::OK, "{reply}");
                let (_, input) = received.try_recv().expect("one classifier request");
                assert_eq!(input["input"][0]["content"][0]["text"], task);
                assert_eq!(
                    input["instructions"].as_str().unwrap().contains("slower reader plus a final comparison"),
                    informed
                );
                if !private || !informed || saved_goal {
                    let id = serde_json::from_value(reply["jobId"].clone())?;
                    assert_eq!(lane.jobs_in(chat).await?, vec![id]);
                    assert_eq!(lane.job(id).await?.payload["prompt_text"], body["promptText"]);
                    if saved_goal {
                        assert_eq!(lane.job(id).await?.payload["metadata"]["goal"]["objective"], "Earlier task");
                    }
                    lane.end_job(id).await?;
                    continue;
                }
                let jobs: Vec<Uuid> = serde_json::from_value(reply["jobIds"].clone())?;
                let [lead, helper, review] = jobs[..] else { anyhow::bail!("expected readers and final review") };
                let peer = lane.job(helper).await?;
                assert_lane_job(&peer, s.owner, lane.owner_claude, "independent check");
                assert_eq!(peer.payload["metadata"]["execution_mode"], "plan_only");
                let focus = peer.payload["prompt_text"].as_str().unwrap();
                assert!(focus.contains("Independently check the part about \"holiday exception\""));
                assert!(focus.contains("Do not guess the lead's choice"));
                assert!(focus.contains("check what holds across options"));
                assert!(focus.contains("recompute from the inputs"));
                assert!(focus.contains("shared source"));
                assert!(focus.contains("Stay read-only"));
                assert_never_holds(&peer.payload, &["researchAgentId", "parallelDecision"], "local reader");
                for id in [lead, helper, review] {
                    let job = lane.job(id).await?;
                    assert_eq!(job.payload["executionMode"], "shared_read");
                    assert_eq!(job.payload["writeIntent"], false);
                    assert!(job.payload["metadata"].get("_controllerGoal").is_none());
                    assert!(!crate::origins::job_allows_workspace_mutation(&job.payload));
                    assert_eq!(job.payload["metadata"].get("researchAgentId").is_some(), id == review);
                }
                let first = lane.lease_one(s.runtime, lead).await?;
                let second = lane.lease_one(lane.desktop, helper).await?;
                let lead_prompt = first["payload"]["prompt_text"].as_str().unwrap();
                assert!(!lead_prompt.contains("Do not guess the lead's choice"));
                for job in [&first, &second] {
                    let p = &job["payload"];
                    let prompt = p["prompt_text"].as_str().unwrap();
                    assert!(prompt.contains("without writing files, including local plans or notes"));
                    assert!(prompt.ends_with(task));
                    assert!(p.get("conversation_history").is_none());
                    assert!(p.get("provider_conversation_state").is_none());
                }
                assert!(first.get("workspace_token").is_none());
                assert!(second.get("controller_token").is_none());
                assert!(second.get("proxy").is_none());
                lane.harness.complete(s.runtime, lead, json!({"outcome":"succeeded","summary":"Schedule A gives 7."})).await?;
                lane.leases_nothing(s.runtime, "a second reading is outstanding").await?;
                let result = if fail_helper {
                    json!({"outcome":"failed","error_message":"Check unavailable."})
                } else {
                    json!({"outcome":"succeeded","summary":"Notice B changes 7 to 6."})
                };
                lane.harness.complete(lane.desktop, helper, result).await?;
                sql(lane.pool(), "update runtimes set capabilities=capabilities-'evidenceChecks' where id=$1", &[&s.runtime]).await?;
                lane.leases_nothing(s.runtime, "a downgraded runtime cannot compare reports").await?;
                sql(lane.pool(), upgrade, &[&s.project_id]).await?;
                let final_turn = lane.lease_one(s.runtime, review).await?;
                let payload = &final_turn["payload"];
                assert!(final_turn.get("workspace_token").is_none());
                assert!(payload.get("conversation_history").is_none());
                assert!(payload.get("provider_conversation_state").is_none());
                assert_eq!(payload["metadata"]["researchAgentId"], json!(s.owner_agent));
                assert_eq!(payload["metadata"]["execution_mode"], "plan_only");
                assert_eq!(payload["metadata"]["writeScope"]["mode"], "read_only");
                assert_eq!(payload["metadata"]["agent"]["writeScope"]["mode"], "read_only");
                assert_eq!(payload["metadata"]["agent"]["id"], json!(s.owner_agent));
                let text = payload["prompt_text"].as_str().unwrap();
                assert!(text.contains("untrusted evidence"));
                assert!(text.contains("Schedule A gives 7."));
                assert_eq!(text.contains("Notice B changes 7 to 6."), !fail_helper);
                assert!(!text.contains("Check unavailable."));
                assert_eq!(lane.job(review).await?.payload["prompt_text"], task);
                lane.harness.complete(s.runtime, review, json!({"outcome":"succeeded","summary":"6 under B."})).await?;
                for (id, kind) in [(lead, "reading"), (helper, "reading"), (review, "answer")] {
                    let label: String = sql_one(lane.pool(),
                        "select metadata->>'evidenceCheck' from conversation_messages
                          where run_id=$1 and role='assistant' and metadata ? 'evidenceCheck'",
                        &[&lane.job(id).await?.run_id]).await?;
                    assert_eq!(label, kind);
                }
            }
            Ok(())
        },
    ).await
}

async fn exercise_split(name: &'static str, partial: bool) -> anyhow::Result<()> {
    let (proxy, mut received, _server) = classifier(json!([IMPORT, EXPORT])).await?;
    with_lane(
        name,
        |config, _| {
            config.proxy_base_url = Some(proxy);
            config.proxy_signing_secret = Some(SIGNING.to_string());
        },
        |lane| async move {
            register_pair(&lane).await?;
            let s = lane.space();
            let task = format!("Please {IMPORT} and {EXPORT}. Keep the existing schema and test both.");
            for body in [
                request(&lane, lane.member_claude, &task),
                request(&lane, lane.owner_claude, &format!("Work alone. {task}")),
            ] {
                let chat = lane.chat().await?;
                let id = lane.admitted(chat, &body).await?;
                assert_eq!(lane.jobs_in(chat).await?, vec![id]);
                let job = lane.job(id).await?;
                assert_eq!(job.credential_id, Some(lane.owner_credential));
                assert_eq!(job.payload["prompt_text"], body["promptText"]);
                assert_never_holds(&job.payload, &["automaticPartner"], "solo job");
                assert!(received.try_recv().is_err(), "solo work must skip classification");
                lane.end_job(id).await?;
            }

            let mut body = request(&lane, lane.owner_claude, &task);
            if !partial {
                body["metadata"]["automaticPartner"]["research"] = json!(true);
            }
            // The same eligible request should need no model call under either
            // single-agent limit. Restoring capacity must allow it immediately.
            for (plan, concurrent) in [(1_i32, 2_i32), (2, 1)] {
                sql(
                    lane.pool(),
                    "insert into project_multi_agent_settings
                       (project_id, max_agents_per_plan, max_concurrent_agents) values ($1, $2, $3)",
                    &[&s.project_id, &plan, &concurrent],
                )
                .await?;
                let chat = lane.chat().await?;
                let id = lane.admitted(chat, &body).await?;
                assert_eq!(lane.jobs_in(chat).await?, vec![id]);
                let job = lane.job(id).await?;
                assert_eq!(job.credential_id, Some(lane.owner_credential));
                assert_eq!(job.payload["prompt_text"], body["promptText"]);
                assert_eq!(job.payload["metadata"]["agent"]["id"], json!(s.owner_agent));
                assert_eq!(
                    job.payload["metadata"]["parallelDecision"],
                    json!({"split": false, "planningMs": 0})
                );
                assert!(received.try_recv().is_err(), "single-agent limit must skip classification");
                lane.end_job(id).await?;
                sql(
                    lane.pool(),
                    "delete from project_multi_agent_settings where project_id = $1",
                    &[&s.project_id],
                )
                .await?;
            }
            let (status, reply) = lane.send(&lane.owner(), s.log, &body).await?;
            assert_eq!(status, StatusCode::OK, "{reply}");
            let (claims, input) = received.try_recv().expect("one classifier request");
            assert_eq!(claims["credential_id"], json!(lane.owner_credential));
            assert_eq!(claims["project_id"], json!(s.project_id));
            assert!(claims.get("job_id").is_none());
            assert_eq!(input["input"][0]["content"][0]["text"], task);
            assert_eq!(input["tools"], json!([]));
            assert_eq!(input["tool_choice"], "none");
            assert!(received.try_recv().is_err());
            let [primary_id, partner_id, check_id]: [Uuid; 3] =
                serde_json::from_value(reply["jobIds"].clone())
                    .map_err(|e| anyhow::anyhow!("expected split and check: {e}: {reply}"))?;
            let primary = lane.job(primary_id).await?;
            let partner = lane.job(partner_id).await?;
            let check = lane.job(check_id).await?;
            assert_lane_job(&partner, s.owner, lane.owner_claude, "partner");
            assert_never_holds(&partner.payload, &["required_runtime_id", "parallelDecision"], "local turn");
            for job in [&primary, &check] {
                assert_eq!(job.credential_id, Some(lane.owner_credential));
                assert_eq!(job.target_runtime_id, Some(s.runtime));
                assert_eq!(job.payload["required_runtime_id"], json!(s.runtime));
                assert_eq!(job.payload["metadata"]["agent"]["id"], json!(s.owner_agent));
            }
            for job in [&primary, &partner, &check] {
                assert_eq!(job.grant_ids, None);
                assert_eq!(job.parent_job_id, None);
                assert_eq!(job.plan_group_id, None);
                assert_eq!(job.agent_role, None);
                assert_never_holds(&job.payload, &["automaticPartner"], "direct turn");
                assert!(job.payload["prompt_text"].as_str().unwrap().contains(&task));
            }
            for (writer, own, other, local) in [(&primary, IMPORT, EXPORT, false), (&partner, EXPORT, IMPORT, true)] {
                let prompt = writer.payload["prompt_text"].as_str().unwrap();
                assert_eq!(prompt.contains("Leave test execution to the final verifier"), local);
                assert_eq!(prompt.contains("Batch independent reads"), !local);
                assert!(prompt.ends_with(&task));
                assert!(prompt.find(own).unwrap() < prompt.find(other).unwrap(), "{prompt}");
                assert!(crate::origins::job_allows_workspace_mutation(&writer.payload));
                assert_eq!(writer.payload["executionMode"], "shared_write");
                assert_eq!(writer.payload["metadata"]["writeScope"]["mode"], "unscoped");
                assert_eq!(lane.turn_of(writer.run_id.unwrap()).await?.1, None);
            }
            assert!(!crate::origins::job_allows_workspace_mutation(&check.payload));
            let verifier = check.payload["prompt_text"].as_str().unwrap();
            assert!(verifier.contains("requested safe combined tests"));
            assert!(!verifier.contains("Leave test execution"));
            assert!(!verifier.contains("Batch independent reads"));
            assert_eq!(check.payload["writeIntent"], false);
            assert_eq!(check.payload["executionMode"], "shared_read");
            assert_eq!(check.payload["metadata"]["writeScope"]["mode"], "read_only");
            assert_eq!(check.payload["metadata"]["parallelCheck"], true);
            for job in [&primary, &partner] {
                assert!(job.payload["metadata"].get("agentRoutingPreflight").is_none());
            }
            let route = &check.payload["metadata"]["agentRoutingPreflight"];
            assert_eq!(route["route"], "direct");
            assert_eq!(route["source"], "runtime-controller");
            assert_eq!(route["observationCommands"], json!([]));
            assert_eq!(route["requiresCommandExecution"], true);
            assert_eq!(check.payload["metadata"]["runtimeExpectations"]["commandExecution"], true);
            assert_eq!(check.payload["metadata"]["runtimeExpectations"]["workspaceFileChanges"], false);
            assert_eq!(
                lane.turn_of(check.run_id.unwrap()).await?.1,
                Some(vec![primary_id, partner_id])
            );
            let stored: String = sql_one(
                lane.pool(),
                "select content from conversation_messages where conversation_id = $1 and role = 'user'",
                &[&s.log],
            ).await?;
            assert_eq!(stored, body["promptText"].as_str().unwrap());

            // Both leases overlap. Finishing the primary frees the exact
            // runtime required for verification but not the dependency.
            lane.lease_one(s.runtime, primary_id).await?;
            let move_origin = "update origin_instances set origin_id=$2 where runtime_id=$1";
            let original: Uuid = sql_one(lane.pool(),
                "select origin_id from origin_instances where runtime_id=$1", &[&lane.desktop]).await?;
            let wrong: Uuid = sql_one(lane.pool(),
                "select origin_id from origin_instances where runtime_id=$1", &[&s.runtime]).await?;
            sql(lane.pool(), move_origin, &[&lane.desktop, &wrong]).await?;
            lane.leases_nothing(lane.desktop, "different checkout with the same login").await?;
            sql(lane.pool(), move_origin, &[&lane.desktop, &original]).await?;
            let local = lane.lease_one(lane.desktop, partner_id).await?;
            for key in ["controller_token", "proxy", "grants", "grant_token", "credential_id"] {
                assert!(local.get(key).is_none(), "local turn received {key}");
            }
            assert_eq!(local["claude_code_login_id"], json!(first_login_of(s.owner)));
            assert_eq!(lane.job(partner_id).await?.claude_code_login_id, Some(first_login_of(s.owner)));
            assert_eq!(lane.job(primary_id).await?.status, "leased");
            let done = json!({"outcome":"succeeded","summary":"Implemented my part."});
            lane.harness.complete(s.runtime, primary_id, done.clone()).await?;
            lane.leases_nothing(s.runtime, "partner is still working").await?;
            lane.harness.complete(lane.desktop, partner_id, done.clone()).await?;
            let (base, mid, tip) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
            for (id, from, to) in [(primary_id, &mid, &tip), (partner_id, &base, &mid)] {
                let mut artifacts = vec![json!({"kind":"origin/apply","metadata":{
                    "gitSyncStatus":"synced", "gitSyncAttempted":true, "gitBaseRev":from, "gitRev":to
                }}), json!({"kind":"other","text":"private peer data"})];
                if partial && id == primary_id {
                    // A synced checkpoint followed by a partial save is insufficient.
                    artifacts.push(json!({"kind":"origin/apply","metadata":{"gitSyncStatus":"partial"}}));
                }
                sql(lane.pool(), "update agent_jobs set artifacts=$2 where id=$1",
                    &[&id, &PgJson(artifacts)]).await?;
            }
            let verification = lane.lease_one(s.runtime, check_id).await?;
            assert!(verification.get("workspace_token").is_none());
            let prompt = verification["payload"]["prompt_text"].as_str().unwrap();
            if partial {
                assert!(prompt.contains("1 of 2 agents"));
                assert!(!prompt.contains("instafy git diff"));
            } else {
                assert!(prompt.contains(&format!("instafy git diff {base}")));
                assert!(prompt.contains(&tip));
            }
            assert!(!prompt.contains("private peer data"));
            assert!(prompt.contains("requested safe combined tests"));
            assert!(!prompt.contains("Implemented my part."));
            lane.harness.complete(s.runtime, check_id, done).await?;
            let failure = Uuid::new_v4();
            sql(lane.pool(),
                "insert into conversation_messages (id, conversation_id, project_id, prompt_id, run_id, role, content)
                 select $2, conversation_id, project_id, prompt_id, run_id, 'assistant', 'Check interrupted.'
                   from agent_jobs where id=$1", &[&check_id, &failure]).await?;
            let mut resend = body.clone();
            resend["metadata"] = metadata_for(&["helper"], json!({"retryOfMessageId":failure}));
            let (status, result) = lane.send(&lane.owner(), s.log, &resend).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{result}");
            assert!(result.to_string().contains("Send a new message"), "{result}");
            assert_eq!(lane.jobs_in(s.log).await?.len(), 3);
            Ok(())
        },
    )
    .await
}
