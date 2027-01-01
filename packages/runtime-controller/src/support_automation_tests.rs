//! The reporter has no membership in the automation's private workspace.
use super::*;
use crate::automations::assignment::pause_single_submission;
use serde_json::Value;

const SCREEN: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

struct SupportAutomation {
    pool: PgPool,
    app: axum::Router,
    state: AppState,
    automation_id: Uuid,
    conversation_id: Uuid,
    owner_token: String,
    org_id: Uuid,
    project_id: Uuid,
    reporter_id: Uuid,
    owner_id: Uuid,
    operator_id: Uuid,
    operator_token: String,
    reporter_token: String,
    route_id: Uuid,
}

impl SupportAutomation {
    async fn create(label: &str) -> anyhow::Result<Self> {
        let pool = require_origin_test_pool(label).await?;
        let (org_id, project_id) = (Uuid::new_v4(), Uuid::new_v4());
        let (reporter_id, owner_id, operator_id) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for user in [reporter_id, owner_id, operator_id] {
            ensure_test_user(&pool, &user).await?;
        }
        seed_group_participation_project(
            &pool,
            &org_id,
            &project_id,
            &owner_id,
            &operator_id,
            label,
        )
        .await?;
        let mut config =
            build_app_config(test_origin_private_key(), test_origin_public_key(), label);
        config.bug_reports_operator_user_ids = vec![operator_id];
        config.credential_keys =
            Some(crate::config::CredentialEncryptionKey::for_test("support").into());
        config.proxy_signing_secret = Some("fixture-signing".into());
        let token = |user| {
            crate::auth::issue_controller_token(&config, &user)
                .map(|issued| issued.token)
                .map_err(|error| controller_error("issue support fixture token", error))
        };
        let reporter_token = token(reporter_id)?;
        let owner_token = token(owner_id)?;
        let operator_token = token(operator_id)?;
        let state = build_test_state(pool.clone(), config);
        let app = crate::bug_reports::router()
            .merge(automations::router())
            .merge(crate::secrets::router())
            .merge(crate::agent::router())
            .with_state(state.clone());
        let (status, automation) = automation_json_request(
            &app,
            "POST",
            &format!("/projects/{project_id}/automations"),
            &owner_token,
            json!({
                "name": "Private support fixture",
                "promptText": "Check for a new support event.",
                "mode": "prompt",
                "scheduleKind": "hourly",
                "intervalHours": 24,
                "resultVisibility": "private",
                "runtimeMode": "existing"
            }),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{automation}");
        let automation_id =
            Uuid::parse_str(automation["id"].as_str().context("missing automation")?)?;
        let conversation_id = Uuid::parse_str(
            automation["conversationId"]
                .as_str()
                .context("missing thread")?,
        )?;
        let private: bool = sql_one(
            &pool,
            "select c.visibility='private' and c.created_by=$2 and count(*)=1
                    and bool_and(p.user_id=$2 and p.role='owner')
             from conversations c join conversation_participants p on p.conversation_id=c.id
             where c.id=$1 group by c.id",
            &[&conversation_id, &owner_id],
        )
        .await?;
        assert!(private);
        let route_id = sql_one(
            &pool,
            "insert into support_automation_routes (
                 reporter_id, source_project_id, automation_id,
                 owner_id, project_id, conversation_id, enabled
             ) values ($1, null, $2, $3, $4, $5, true) returning id",
            &[
                &reporter_id,
                &automation_id,
                &owner_id,
                &project_id,
                &conversation_id,
            ],
        )
        .await?;
        Ok(Self {
            pool,
            app,
            state,
            automation_id,
            conversation_id,
            owner_token,
            org_id,
            project_id,
            reporter_id,
            owner_id,
            operator_id,
            reporter_token,
            operator_token,
            route_id,
        })
    }

    async fn submit(
        &self,
        user: Uuid,
        token: &str,
        request_id: Uuid,
    ) -> anyhow::Result<(StatusCode, Value)> {
        automation_json_request(
            &self.app,
            "POST",
            "/support/reports",
            token,
            json!({
                "expectedUserId": user,
                "clientRequestId": request_id,
                "message": "PRIVATE-SUPPORT-SUMMARY",
                "details": "PRIVATE-SUPPORT-DETAILS",
                "metadata": {"source": "PRIVATE-SUPPORT-METADATA"},
                "logs": [{"message": "PRIVATE-SUPPORT-LOG"}],
                "screenshots": [{
                    "fileName": "PRIVATE-SUPPORT-SCREEN.png", "mediaType": "image/png",
                    "dataBase64": SCREEN, "byteLength": 68
                }]
            }),
        )
        .await
    }

    async fn source_space(&self) -> anyhow::Result<Uuid> {
        let project = Uuid::new_v4();
        sql(
            &self.pool,
            "insert into projects(id, org_id, name, owner_user_id, project_type, status)
             values ($1,$2,$3,$4,'customer','active')",
            &[
                &project,
                &self.org_id,
                &format!("source-{project}"),
                &self.reporter_id,
            ],
        )
        .await?;
        Ok(project)
    }

    async fn set_all_sources(&self, enabled: bool) -> anyhow::Result<()> {
        sql(
            &self.pool,
            "update support_automation_routes set all_source_projects=$2 where id=$1",
            &[&self.route_id, &enabled],
        )
        .await?;
        Ok(())
    }

    async fn report(&self) -> anyhow::Result<Uuid> {
        let (status, body) = self
            .submit(self.reporter_id, &self.reporter_token, Uuid::new_v4())
            .await?;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        Ok(Uuid::parse_str(
            body["id"].as_str().context("missing report")?,
        )?)
    }

    async fn elapse_report_cooldown(&self, report: Uuid) -> anyhow::Result<()> {
        sql(
            &self.pool,
            "update bug_reports set created_at=created_at-interval '1 minute' where id=$1",
            &[&report],
        )
        .await?;
        Ok(())
    }

    async fn follow_up(&self, report: Uuid, request: Uuid) -> anyhow::Result<(StatusCode, Value)> {
        automation_json_request(
            &self.app,
            "POST",
            &format!("/support/reports/{report}/messages"),
            &self.reporter_token,
            json!({"body": "PRIVATE-SUPPORT-REPLY", "clientRequestId": request}),
        )
        .await
    }

    async fn event_count(&self) -> anyhow::Result<i64> {
        sql_one(
            &self.pool,
            "select count(*) from support_automation_events where route_id=$1",
            &[&self.route_id],
        )
        .await
    }

    async fn prepare_dispatch(&self) -> anyhow::Result<()> {
        // The same inert credential as the ordinary scheduled prompt fixture.
        // No worker leases the resulting job or calls a provider.
        sql(
            &self.pool,
            "insert into user_credentials (
                 id, user_id, kind, label, nonce_b64, ciphertext_b64, metadata, is_default
             ) values ($1,$2,'openai_api_key','Support fixture',
                       'test-nonce','test-ciphertext','{}'::jsonb,true)",
            &[&Uuid::new_v4(), &self.owner_id],
        )
        .await?;
        Ok(())
    }

    async fn pin_for_shared_steps(&self) -> anyhow::Result<Uuid> {
        use sha2::{Digest, Sha256};
        let selected = Uuid::new_v4();
        sql(
            &self.pool,
            "insert into user_credentials (id,user_id,kind,nonce_b64,ciphertext_b64,metadata,is_default)
             values ($1,$2,'codex_auth_json','inert','fixture','{}',true)",
            &[&selected, &self.owner_id],
        )
        .await?;
        let pin = json!({"supportSubscription":{
            "schemaVersion":1, "credentialId":selected, "reporterId":self.reporter_id,
            "oneSubmissionSha256":hex::encode(Sha256::digest(SHARED_STEPS.as_bytes()))
        }});
        sql(
            &self.pool,
            "update automations set metadata=$2 where id=$1",
            &[&self.automation_id, &pin],
        )
        .await?;
        Ok(selected)
    }

    async fn report_with_shared_steps(&self) -> anyhow::Result<Uuid> {
        let report = self.shared_steps_receipt().await?;
        Ok(serde_json::from_value(report["id"].clone())?)
    }

    async fn shared_steps_receipt(&self) -> anyhow::Result<Value> {
        let (status, report) = automation_json_request(
            &self.app,
            "POST",
            "/support/reports",
            &self.reporter_token,
            json!({"expectedUserId":self.reporter_id,"clientRequestId":Uuid::new_v4(),
                   "message":"Private summary","automationReproduction":SHARED_STEPS}),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED);
        Ok(report)
    }

    async fn wait_for_worker(&self, pid: i32, reason: &str) -> anyhow::Result<()> {
        eventually(reason, || async {
            let waiting: bool = sql_one(
                &self.pool,
                "select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid)))",
                &[&pid],
            )
            .await?;
            Ok(waiting.then_some(()))
        })
        .await
    }

    async fn tick(&self) -> anyhow::Result<()> {
        crate::automations::run_support_automation_tick(&self.state, Some(self.automation_id))
            .await?;
        Ok(())
    }

    // A customer reply locks the report first. Once the worker waits on that
    // report, the reply must be able to reference the route, but nobody may
    // change its enrollment under the worker. Roll the simulated reply back.
    async fn beside_follow_up<T>(
        &self,
        report: Uuid,
        worker: impl std::future::Future<Output = anyhow::Result<T>>,
    ) -> anyhow::Result<T> {
        let mut connection = self.pool.get().await?;
        let reply = connection.transaction().await?;
        let pid: i32 = reply
            .query_one(
                "select pg_backend_pid() from bug_reports where id=$1 for update",
                &[&report],
            )
            .await?
            .get(0);
        let check_route = async move {
            self.wait_for_worker(pid, "Support worker waiting for the customer reply")
                .await?;
            reply
                .query_one(
                    "select id from support_automation_routes where id=$1 for key share nowait",
                    &[&self.route_id],
                )
                .await
                .context("worker blocked the follow-up event's route foreign key")?;
            let edit = reply
                .query_one(
                    "select id from support_automation_routes where id=$1 for no key update nowait",
                    &[&self.route_id],
                )
                .await;
            reply.rollback().await?;
            anyhow::ensure!(
                matches!(edit, Err(ref e)
                if e.code() == Some(&tokio_postgres::error::SqlState::LOCK_NOT_AVAILABLE)),
                "worker must prevent route edits"
            );
            anyhow::Ok(())
        };
        let (result, checked) = tokio::join!(worker, check_route);
        checked?;
        result
    }

    async fn jobs(&self) -> anyhow::Result<i64> {
        sql_one(
            &self.pool,
            "select count(*) from agent_jobs where conversation_id=$1",
            &[&self.conversation_id],
        )
        .await
    }

    async fn set_status(&self, status: &str) -> anyhow::Result<()> {
        let (response, body) = automation_json_request(
            &self.app,
            "PATCH",
            &format!("/automations/{}", self.automation_id),
            &self.owner_token,
            json!({"status": status}),
        )
        .await?;
        assert_eq!(response, StatusCode::OK, "{body}");
        assert_eq!(body["status"], status);
        Ok(())
    }

    async fn cleanup(self) -> anyhow::Result<()> {
        sql(
            &self.pool,
            "delete from support_automation_routes where id=$1",
            &[&self.route_id],
        )
        .await?;
        sql(
            &self.pool,
            "delete from notification_events where resource_type='support_report'
             and resource_id in (select id from bug_reports where user_id in ($1,$2))",
            &[&self.reporter_id, &self.operator_id],
        )
        .await?;
        sql(
            &self.pool,
            "delete from bug_reports where user_id in ($1,$2)",
            &[&self.reporter_id, &self.operator_id],
        )
        .await?;
        cleanup_origin_project(&self.pool, &self.project_id).await?;
        cleanup_org(&self.pool, &self.org_id).await?;
        for user in [self.reporter_id, self.owner_id, self.operator_id] {
            cleanup_test_user(&self.pool, &user).await?;
        }
        Ok(())
    }
}

async fn with_fixture(
    label: &str,
    run: impl AsyncFnOnce(&SupportAutomation) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let case = SupportAutomation::create(label).await?;
    let result =
        futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(run(&case))).await;
    let cleanup = case.cleanup().await;
    match result {
        Ok(result) => result.and(cleanup),
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[tokio::test]
async fn support_dispatches_matching_steps_before_first_scheduler_tick() -> anyhow::Result<()> {
    with_fixture("support-wake", async |case| {
        let selected = case.pin_for_shared_steps().await?;
        let before_poll = crate::background_loops::AUTOMATION_SCHEDULER.offset / 2;
        tokio::time::timeout(before_poll, async {
            crate::automations::spawn_automation_scheduler(case.state.clone());
            let ordinary = case.report().await?;
            case.elapse_report_cooldown(ordinary).await?;
            let report = case.report_with_shared_steps().await?;
            // The job commits before runtime reconnect and alert writes. Wait for the
            // final dispatch write before the next tick and cascading fixture cleanup.
            eventually(
                "subscription-only dispatch on the matching submission",
                || async {
                    let ready: bool = sql_one(
                        &case.pool,
                        "select exists(select 1 from support_automation_events e
                       join agent_jobs j on j.id=e.job_id join runs r on r.id=e.run_id
                      where e.report_id=$1 and j.credential_id=$2
                        and j.payload->'support_subscription_only'='true'::jsonb
                        and r.metadata->>'managedAiUsed'='false'
                        and r.metadata ? 'dispatchTimings')",
                        &[&report, &selected],
                    )
                    .await?;
                    Ok(ready.then_some(()))
                },
            )
            .await
        })
        .await
        .context("support waited for the polling scheduler")??;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn support_submission_replay_enqueues_once() -> anyhow::Result<()> {
    with_fixture("support-submit", async |case| {
        let mut wakes = case.state.events.support_automation_wakes();
        let request_id = Uuid::new_v4();
        let (a, b) = tokio::try_join!(
            case.submit(case.reporter_id, &case.reporter_token, request_id),
            case.submit(case.reporter_id, &case.reporter_token, request_id)
        )?;
        let mut statuses = [a.0.as_u16(), b.0.as_u16()];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 201]);
        assert_eq!(a.1, b.1);
        assert_eq!(wakes.try_recv()?, case.automation_id);
        assert!(wakes.is_empty());
        let report_id = Uuid::parse_str(a.1["id"].as_str().context("missing report")?)?;
        let count: i64 = sql_one(
            &case.pool,
            "select count(*) from support_automation_events e
             join bug_reports r on r.id=e.report_id
             where e.route_id=$1 and e.report_id=$2 and e.source_id=r.id and e.kind='submitted'
               and e.activity_at=r.customer_last_message_at and e.run_id is null",
            &[&case.route_id, &report_id],
        )
        .await?;
        let shared: i64 = sql_one(
            &case.pool,
            "select count(*) from support_automation_reproductions p
              join support_automation_events e on e.id=p.submission_id where e.report_id=$1",
            &[&report_id],
        )
        .await?;
        assert_eq!(shared, 0);
        assert_eq!(count, 1);
        assert_eq!(case.event_count().await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn only_customer_messages_enqueue_follow_up_and_reopen_once() -> anyhow::Result<()> {
    with_fixture("support-reopen", async |case| {
        let report = case.report().await?;
        let mut wakes = case.state.events.support_automation_wakes();
        let path = format!("/bug-reports/{report}");
        let operator = async |method: &str, path: &str, body| {
            automation_json_request(&case.app, method, path, &case.operator_token, body).await
        };
        let (status, reply) = operator(
            "POST",
            &format!("{path}/replies"),
            json!({"body": "Support is investigating."}),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED, "{reply}");
        assert_eq!(case.event_count().await?, 1);
        for kind in ["follow_up", "reopened"] {
            if kind == "reopened" {
                let (status, detail) = operator("GET", &path, Value::Null).await?;
                assert_eq!(status, StatusCode::OK);
                let (status, resolved) = operator(
                    "PATCH",
                    &format!("{path}/triage"),
                    json!({
                        "status": "resolved", "expectedUpdatedAt": detail["updatedAt"],
                        "expectedCustomerLastMessageAt": detail["customerLastMessageAt"]
                    }),
                )
                .await?;
                assert_eq!(status, StatusCode::OK, "{resolved}");
                assert_eq!(case.event_count().await?, 2);
            }
            let request = Uuid::new_v4();
            assert!(wakes.is_empty());
            let (status, posted) = case.follow_up(report, request).await?;
            assert_eq!(status, StatusCode::CREATED, "{posted}");
            let replay = case.follow_up(report, request).await?;
            assert_eq!(replay.0, StatusCode::OK);
            assert_eq!(posted, replay.1);
            assert_eq!(wakes.try_recv()?, case.automation_id);
            assert!(wakes.is_empty());
            let message = Uuid::parse_str(
                posted["message"]["id"]
                    .as_str()
                    .context("missing message")?,
            )?;
            let event: String = sql_one(
                &case.pool,
                "select e.kind from support_automation_events e
                 join bug_report_messages m on m.id=e.source_id
                 where e.route_id=$1 and e.report_id=$2 and m.id=$3 and m.author_type='customer'
                   and e.activity_at=m.created_at and e.run_id is null",
                &[&case.route_id, &report, &message],
            )
            .await?;
            assert_eq!(event, kind);
        }
        assert_eq!(case.event_count().await?, 3);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn support_enrollment_requires_the_exact_reporter_and_source() -> anyhow::Result<()> {
    with_fixture("support-excluded", async |case| {
        case.prepare_dispatch().await?;
        let wakes = case.state.events.support_automation_wakes();
        // Even a member of the destination project cannot activate the route.
        let (status, _) = case
            .submit(case.operator_id, &case.operator_token, Uuid::new_v4())
            .await?;
        assert_eq!(status, StatusCode::CREATED);
        sql(
            &case.pool,
            "update support_automation_routes set enabled=false where id=$1",
            &[&case.route_id],
        )
        .await?;
        let report = case.report().await?;
        let (status, _) = case.follow_up(report, Uuid::new_v4()).await?;
        assert_eq!(status, StatusCode::CREATED);
        // A report without a space must not match a route bound to a space.
        sql(
            &case.pool,
            "update support_automation_routes set enabled=true, source_project_id=$2 where id=$1",
            &[&case.route_id, &Uuid::new_v4()],
        )
        .await?;
        case.elapse_report_cooldown(report).await?;
        let outside_space = case.report().await?;
        let (status, _) = case.follow_up(outside_space, Uuid::new_v4()).await?;
        assert_eq!(status, StatusCode::CREATED);

        // Enrolling this reporter later must not turn a reply on an old case into AI work.
        sql(
            &case.pool,
            "update support_automation_routes set source_project_id=null where id=$1",
            &[&case.route_id],
        )
        .await?;
        let (status, _) = case.follow_up(report, Uuid::new_v4()).await?;
        assert_eq!(status, StatusCode::CREATED);
        case.tick().await?;
        assert_eq!(case.event_count().await?, 0);
        assert_eq!(case.jobs().await?, 0);

        assert!(wakes.is_empty());
        // The same active automation should pick up a new report from the enrolled account.
        case.elapse_report_cooldown(outside_space).await?;
        case.report().await?;
        case.tick().await?;
        assert_eq!(case.event_count().await?, 1);
        assert_eq!(case.jobs().await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn account_scope_follows_one_reporter_across_spaces() -> anyhow::Result<()> {
    with_fixture("support-account", async |case| {
        let first = case.source_space().await?;
        let second = case.source_space().await?;
        let available = async |source: Option<Uuid>| -> anyhow::Result<bool> {
            let mut path = format!(
                "/support/automation-availability?expectedUserId={}",
                case.reporter_id
            );
            if let Some(id) = source {
                path.push_str(&format!("&projectId={id}"));
            }
            let (status, body) =
                automation_json_request(&case.app, "GET", &path, &case.reporter_token, Value::Null)
                    .await?;
            assert_eq!(status, StatusCode::OK);
            body["available"].as_bool().context("missing availability")
        };
        // Existing NULL sources remain limited to reports without a space.
        assert!(available(None).await?);
        assert!(!available(Some(first)).await?);
        case.set_all_sources(true).await?;
        assert!(available(Some(first)).await?);
        assert!(available(Some(second)).await?);
        assert!(available(None).await?);
        assert!(!available(Some(case.project_id)).await?);
        assert!(sql(
            &case.pool,
            "update support_automation_routes set source_project_id=$2 where id=$1",
            &[&case.route_id, &first],
        )
        .await
        .is_err());

        // Another person can file a regular report in the very same space.
        sql(
            &case.pool,
            "insert into project_memberships(project_id,user_id,role) values ($1,$2,'builder')",
            &[&first, &case.operator_id],
        )
        .await?;
        let submit = async |user: Uuid, token: &str, project: Uuid| {
            automation_json_request(
                &case.app,
                "POST",
                "/support/reports",
                token,
                json!({"expectedUserId":user, "clientRequestId":Uuid::new_v4(),
                       "message":"Private support", "projectId":project}),
            )
            .await
        };
        assert_eq!(
            submit(case.operator_id, &case.operator_token, first)
                .await?
                .0,
            StatusCode::CREATED
        );
        assert_eq!(case.event_count().await?, 0);
        for project in [first, second] {
            let (status, body) = submit(case.reporter_id, &case.reporter_token, project).await?;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            case.elapse_report_cooldown(serde_json::from_value(body["id"].clone())?)
                .await?;
        }
        assert_eq!(case.event_count().await?, 2);
        // Narrowing the route before dispatch must make pending cross-space work ineligible.
        case.prepare_dispatch().await?;
        case.set_all_sources(false).await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}

// Only our disposable route can fail. The trigger is committed before the
// request starts and removed even when an assertion fails.
async fn refuse_event_writes(
    case: &SupportAutomation,
    run: impl AsyncFnOnce() -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let refusal = format!("refuse_support_{}", case.route_id.simple());
    let route = case.route_id;
    case.pool
        .get()
        .await?
        .batch_execute(&format!(
            "create function {refusal}() returns trigger language plpgsql as $$
         begin
             raise exception 'support event refused (injected)' using errcode = '23514';
         end $$;
         create constraint trigger {refusal} after insert or update of run_id on support_automation_events
           deferrable initially deferred for each row when (new.route_id = '{route}') execute function {refusal}();"
        ))
        .await?;
    let result = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(run())).await;
    case.pool
        .get()
        .await?
        .batch_execute(&format!(
            "drop trigger {refusal} on support_automation_events;
         drop function {refusal}();"
        ))
        .await?;
    result.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

#[tokio::test]
async fn failed_event_insertion_rolls_back_customer_submission() -> anyhow::Result<()> {
    with_fixture("support-rollback", async |case| {
        // Queue insertion succeeds but the transaction fails at commit.
        let mut wakes = case.state.events.support_automation_wakes();
        let request_id = Uuid::new_v4();
        refuse_event_writes(case, async || {
            let (status, _) = case
                .submit(case.reporter_id, &case.reporter_token, request_id)
                .await?;
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            Ok(())
        })
        .await?;
        assert_eq!(case.event_count().await?, 0);
        let persisted: bool = sql_one(
            &case.pool,
            "select exists(select 1 from bug_reports where user_id=$1 and client_request_id=$2)",
            &[&case.reporter_id, &request_id],
        )
        .await?;
        assert!(!persisted);
        assert!(wakes.is_empty());
        let (status, _) = case
            .submit(case.reporter_id, &case.reporter_token, request_id)
            .await?;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(case.event_count().await?, 1);
        assert_eq!(wakes.try_recv()?, case.automation_id);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn support_subscription_blocks_missing_swapped_and_revoked_logins() -> anyhow::Result<()> {
    with_fixture("support-subscription", async |case| {
        check_subscription_worker(case, false).await
    })
    .await
}

#[tokio::test]
async fn single_submission_only_runs_matching_steps_once_on_the_pinned_subscription(
) -> anyhow::Result<()> {
    with_fixture("support-single", async |case| {
        check_subscription_worker(case, true).await
    })
    .await
}

#[tokio::test]
async fn recurring_subscription_requires_fresh_shared_steps_on_each_submission(
) -> anyhow::Result<()> {
    with_fixture("support-recurring", check_recurring_subscription).await
}

async fn check_recurring_subscription(case: &SupportAutomation) -> anyhow::Result<()> {
    case.set_status("paused").await?;
    sql(
        &case.pool,
        "update support_automation_routes set enabled=false,all_source_projects=true where id=$1",
        &[&case.route_id],
    )
    .await?;
    let selected = Uuid::new_v4();
    sql(
        &case.pool,
        "insert into user_credentials (
             id, user_id, kind, nonce_b64, ciphertext_b64, metadata, is_default
         ) values ($1,$2,'codex_auth_json','inert','fixture','{}',true)",
        &[&selected, &case.owner_id],
    )
    .await?;
    let start: i64 = sql_one(
        &case.pool,
        "select (extract(epoch from clock_timestamp()) * 1000000)::bigint",
        &[],
    )
    .await?;
    let pin = json!({
        "schemaVersion": 2, "credentialId": selected,
        "reporterId": case.reporter_id, "routeId": case.route_id,
        "requireSharedSteps": true, "enrolledAtMicros": start
    });
    let set_pin = async |value: Value| {
        sql(
            &case.pool,
            "update automations set metadata=jsonb_set(metadata,'{supportSubscription}',$2)
             where id=$1",
            &[&case.automation_id, &value],
        )
        .await
    };
    set_pin(pin.clone()).await?;
    sql(
        &case.pool,
        "update support_automation_routes set enabled=true where id=$1",
        &[&case.route_id],
    )
    .await?;
    let ordinary = case.report().await?;
    case.elapse_report_cooldown(ordinary).await?;
    let first = case.report_with_shared_steps().await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    case.set_status("active").await?;

    // A submission at the exact enrollment boundary must stay ineligible.
    let submitted: i64 = sql_one(
        &case.pool,
        "select (extract(epoch from activity_at) * 1000000)::bigint
         from support_automation_events where report_id=$1",
        &[&first],
    )
    .await?;
    assert!(submitted > start);
    for (field, invalid) in [
        ("routeId", json!(Uuid::new_v4())),
        ("reporterId", json!(case.operator_id)),
        ("credentialId", json!(Uuid::new_v4())),
        ("schemaVersion", json!(3)),
        ("requireSharedSteps", json!(false)),
        ("enrolledAtMicros", json!(start.to_string())),
        ("enrolledAtMicros", json!(0)),
        ("enrolledAtMicros", json!(submitted)),
        ("enrolledAtMicros", json!(submitted + 1)),
        ("unknown", json!(true)),
    ] {
        let mut changed = pin.clone();
        changed[field] = invalid;
        set_pin(changed).await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0, "{field}");
    }
    set_pin(pin.clone()).await?;
    tokio::try_join!(case.tick(), case.tick())?;
    assert_eq!(case.jobs().await?, 1);
    let worker = lease_subscription_job(case, selected).await?;
    let renew = async || {
        automation_json_request(
            &case.app,
            "POST",
            &format!("/agent/jobs/{}/proxy-token", worker.job),
            &worker.machine,
            json!({"lease_attempt":1}),
        )
        .await
    };
    assert_eq!(renew().await?.0, StatusCode::OK);
    // A withdrawal holding a lock must not grant access using the
    // previous row version or wait on a lock held by that withdrawal.
    for (statement, id) in [
        (
            "update support_automation_routes set enabled=false where id=$1",
            case.route_id,
        ),
        (
            "update automations set metadata='{}' where id=$1",
            case.automation_id,
        ),
        (
            "delete from support_automation_reproductions where submission_id=$1",
            worker.event,
        ),
    ] {
        let mut connection = case.pool.get().await?;
        let edit = connection.transaction().await?;
        assert_eq!(edit.execute(statement, &[&id]).await?, 1);
        let result = tokio::time::timeout(std::time::Duration::from_secs(3), renew()).await??;
        assert_eq!(result.0, StatusCode::FORBIDDEN, "{statement}");
        edit.rollback().await?;
    }
    assert_eq!(renew().await?.0, StatusCode::OK);
    // Keep all eligibility fields valid while changing only the policy
    // fingerprint. The original lease is bound to the exact enrollment.
    let mut changed = pin.clone();
    changed["enrolledAtMicros"] = json!(start - 1);
    set_pin(changed).await?;
    assert_eq!(renew().await?.0, StatusCode::FORBIDDEN);
    let mut changed = pin.clone();
    changed["routeId"] = json!(Uuid::new_v4());
    set_pin(changed).await?;
    assert_eq!(renew().await?.0, StatusCode::FORBIDDEN);
    // A more permissive legacy pin must not revive the original lease.
    set_pin(json!(selected)).await?;
    assert_eq!(renew().await?.0, StatusCode::FORBIDDEN);
    set_pin(pin).await?;
    assert_eq!(
        sql(
            &case.pool,
            "delete from support_automation_reproductions where submission_id=$1",
            &[&worker.event]
        )
        .await?,
        1
    );
    assert_eq!(renew().await?.0, StatusCode::FORBIDDEN);
    sql(
        &case.pool,
        "update agent_jobs set status='completed' where id=$1",
        &[&worker.job],
    )
    .await?;
    case.elapse_report_cooldown(first).await?;

    // A reply supersedes even a submission that shared steps. Reopening
    // the case must not opt in again or hold up the next new submission.
    let stale = case.report_with_shared_steps().await?;
    assert_eq!(
        case.follow_up(stale, Uuid::new_v4()).await?.0,
        StatusCode::CREATED
    );
    case.tick().await?;
    assert_eq!(case.jobs().await?, 1);
    sql(
        &case.pool,
        "update bug_reports set status='resolved',resolved_at=now() where id=$1",
        &[&stale],
    )
    .await?;
    assert_eq!(
        case.follow_up(stale, Uuid::new_v4()).await?.0,
        StatusCode::CREATED
    );
    case.tick().await?;
    assert_eq!(case.jobs().await?, 1);
    case.elapse_report_cooldown(stale).await?;

    sql(
        &case.pool,
        "update user_credentials set revoked_at=now() where id=$1",
        &[&selected],
    )
    .await?;
    let next = case.report_with_shared_steps().await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 1);
    sql(
        &case.pool,
        "update user_credentials set revoked_at=null where id=$1",
        &[&selected],
    )
    .await?;
    tokio::try_join!(case.tick(), case.tick())?;
    assert_eq!(case.jobs().await?, 2);
    let reports: Vec<Uuid> = sql_one(
        &case.pool,
        "select array_agg(e.report_id order by e.activity_at) from support_automation_events e
               join agent_jobs j on j.id=e.job_id join runs r on r.id=e.run_id
              where e.route_id=$1 and e.kind='submitted' and j.credential_id=$2
                and j.payload->'support_subscription_only'='true'::jsonb
                and r.metadata->>'aiAccessMode'='byoc' and r.metadata->>'managedAiUsed'='false'",
        &[&case.route_id, &selected],
    )
    .await?;
    assert_eq!(reports, [first, next]);
    Ok(())
}

struct SubscriptionLease {
    job: Uuid,
    runtime: Uuid,
    active_lease: Uuid,
    machine: String,
    lease: Value,
    event: Uuid,
}

async fn subscription_runtime(case: &SupportAutomation) -> anyhow::Result<(Uuid, Uuid, String)> {
    let runtime = Uuid::new_v4();
    sql(
        &case.pool,
        "insert into runtimes (id, project_id, provider, status, task_ref, idle_ttl_seconds,
             last_seen_at, capabilities) values ($1,$2,'instafy-cloud','ready','support-runtime',600,now(),
             '{\"agent\":true,\"origin\":true}'::jsonb)",
        &[&runtime, &case.project_id],
    )
    .await?;
    let active_lease = Uuid::new_v4();
    sql(
        &case.pool,
        "insert into runtime_leases(id,project_id,runtime_id,status,launched_at)
         values($1,$2,$3,'active',now())",
        &[&active_lease, &case.project_id, &runtime],
    )
    .await?;
    sql(
        &case.pool,
        "update runtimes set active_lease_id=$2 where id=$1",
        &[&runtime, &active_lease],
    )
    .await?;
    let machine = crate::auth::issue_agent_token(
        &case.state.config,
        &case.project_id,
        &runtime,
        Some(&active_lease),
        None,
    )
    .map_err(|e| controller_error("support runtime", e))?
    .token;
    Ok((runtime, active_lease, machine))
}

#[tokio::test]
async fn support_subscription_rechecks_limits_at_lease_and_renewal() -> anyhow::Result<()> {
    with_fixture("support-quota", async |case| {
        let selected = case.pin_for_shared_steps().await?;
        case.report_with_shared_steps().await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        let (_, _, machine) = subscription_runtime(case).await?;
        let lease = async || {
            automation_json_request(
                &case.app,
                "POST",
                "/agent/lease",
                &machine,
                json!({"max":1, "supports_workspace_token":true}),
            )
            .await
        };
        // A limit learned while the hosted machine starts must leave this
        // same job queued, without consuming a lease attempt.
        sql(
            &case.pool,
            "update user_credentials set limit_resets_at=now()+interval '1 hour' where id=$1",
            &[&selected],
        )
        .await?;
        assert_eq!(lease().await?.0, StatusCode::FORBIDDEN);
        let job: Uuid = sql_one(
            &case.pool,
            "select id from agent_jobs where conversation_id=$1 and credential_id=$2
               and status='queued' and lease_attempts=0 and leased_by_runtime_id is null",
            &[&case.conversation_id, &selected],
        )
        .await?;
        sql(
            &case.pool,
            "update user_credentials set limit_resets_at=now()-interval '1 second' where id=$1",
            &[&selected],
        )
        .await?;
        let (status, leased) = lease().await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(leased["jobs"][0]["id"], json!(job));

        // The proxy can also report a full usage window without a rate-limit error.
        let renew = async || {
            automation_json_request(
                &case.app,
                "POST",
                &format!("/agent/jobs/{job}/proxy-token"),
                &machine,
                json!({"lease_attempt":1}),
            )
            .await
        };
        for (offset, expected) in [(3600, StatusCode::FORBIDDEN), (-1, StatusCode::OK)] {
            let usage =
                json!({"windows":[{"usedPercent":100,"resetAt":Utc::now().timestamp()+offset}]});
            sql(
                &case.pool,
                "update user_credentials set subscription_usage=$2 where id=$1",
                &[&selected, &usage],
            )
            .await?;
            assert_eq!(renew().await?.0, expected);
        }
        assert_eq!(case.jobs().await?, 1);
        Ok(())
    })
    .await
}

async fn lease_subscription_job(
    case: &SupportAutomation,
    selected: Uuid,
) -> anyhow::Result<SubscriptionLease> {
    let job: Uuid = sql_one(
        &case.pool,
        "select j.id from agent_jobs j join runs r on r.id=j.run_id
            where j.conversation_id=$1 and j.credential_id=$2 and j.engine is null
              and j.payload->'support_subscription_only'='true'::jsonb
              and r.metadata->>'aiAccessMode'='byoc' and r.metadata->>'managedAiUsed'='false'",
        &[&case.conversation_id, &selected],
    )
    .await?;
    let (runtime, active_lease, machine) = subscription_runtime(case).await?;
    let (status, lease) = automation_json_request(
        &case.app,
        "POST",
        "/agent/lease",
        &machine,
        json!({"max":1, "supports_workspace_token":true}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{lease}");
    assert_eq!(lease["jobs"][0]["id"], json!(job));
    let event: Uuid = sql_one(
        &case.pool,
        "select id from support_automation_events where job_id=$1",
        &[&job],
    )
    .await?;
    Ok(SubscriptionLease {
        job,
        runtime,
        active_lease,
        machine,
        lease,
        event,
    })
}

#[tokio::test]
async fn support_claims_are_isolated_and_refuse_pending_and_committed_revocation(
) -> anyhow::Result<()> {
    with_fixture("support-isolation", async |first| {
        with_fixture("support-isolation", async |second| {
            check_claim_isolation(first, second).await
        })
        .await
    })
    .await
}

async fn check_claim_isolation(
    first: &SupportAutomation,
    second: &SupportAutomation,
) -> anyhow::Result<()> {
    let prepare = async |case: &SupportAutomation| {
        let selected = case.pin_for_shared_steps().await?;
        case.report_with_shared_steps().await?;
        case.tick().await?;
        anyhow::Ok((selected, lease_subscription_job(case, selected).await?))
    };
    let (own, a) = prepare(first).await?;
    let (other, b) = prepare(second).await?;
    // Use one controller for both valid workers so the test exercises the
    // stored job and event bindings, independent of which space sent the request.
    let claim = async |event: Uuid, worker: &SubscriptionLease| {
        automation_json_request(
            &first.app,
            "POST",
            &format!("/support/automation-events/{event}/claim"),
            worker.lease["jobs"][0]["controller_token"]
                .as_str()
                .context("missing event token")?,
            json!({}),
        )
        .await
    };
    assert_eq!(claim(a.event, &b).await?.0, StatusCode::NOT_FOUND);
    assert_eq!(claim(b.event, &a).await?.0, StatusCode::NOT_FOUND);

    // Even matching pins on the job and automation cannot authorize a different
    // owner's real, active default login.
    let point_at = async |id: Uuid| {
        sql(
            &first.pool,
            "update automations set metadata=jsonb_set(metadata,
                 '{supportSubscription,credentialId}', to_jsonb($2::uuid)) where id=$1",
            &[&first.automation_id, &id],
        )
        .await?;
        sql(
            &first.pool,
            "update agent_jobs set credential_id=$2 where id=$1",
            &[&a.job, &id],
        )
        .await
    };
    point_at(other).await?;
    assert_eq!(claim(a.event, &a).await?.0, StatusCode::FORBIDDEN);
    point_at(own).await?;

    // Fail closed on an in-flight revocation, then check the committed state.
    let mut connection = first.pool.get().await?;
    let revoke = connection.transaction().await?;
    revoke
        .execute(
            "update user_credentials set revoked_at=now() where id=$1",
            &[&own],
        )
        .await?;
    let response =
        tokio::time::timeout(std::time::Duration::from_secs(3), claim(a.event, &a)).await??;
    assert_eq!(response.0, StatusCode::FORBIDDEN);
    revoke.commit().await?;
    assert_eq!(claim(a.event, &a).await?.0, StatusCode::FORBIDDEN);
    let untouched: bool = sql_one(
        &first.pool,
        "select e.claim_action is null and b.assignee is null from support_automation_events e
           join bug_reports b on b.id=e.report_id where e.id=$1",
        &[&a.event],
    )
    .await?;
    assert!(untouched);
    let (status, receipt) = claim(b.event, &b).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(receipt["claimed"], true);
    Ok(())
}

async fn check_subscription_worker(case: &SupportAutomation, single: bool) -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    let selected = Uuid::new_v4();
    let url = format!("/automations/{}", case.automation_id);
    let patch = |body| automation_json_request(&case.app, "PATCH", &url, &case.owner_token, body);
    let pin = if single {
        json!({"supportSubscription":{
            "schemaVersion":1, "credentialId":selected, "reporterId":case.reporter_id,
            "oneSubmissionSha256":hex::encode(Sha256::digest(SHARED_STEPS.as_bytes()))
        }})
    } else {
        json!({"supportSubscription":selected})
    };
    assert_eq!(
        patch(json!({"metadata":pin})).await?.0,
        StatusCode::BAD_REQUEST
    );
    // Only a private operator writes the pin. A client cannot erase or replace it.
    sql(
        &case.pool,
        "update automations set metadata=$2 where id=$1",
        &[&case.automation_id, &pin],
    )
    .await?;
    assert_eq!(
        patch(json!({"metadata":{"supportSubscription": Uuid::new_v4()}}))
            .await?
            .0,
        StatusCode::BAD_REQUEST
    );
    let (status, updated) =
        patch(json!({"status":"active","metadata":{"agentSelection":{"active":["other"]}}}))
            .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(updated["metadata"].get("supportSubscription").is_none());
    if single {
        case.set_all_sources(true).await?;
        // Earlier ordinary reports and other reproductions still reach Support.
        // They cannot run or block the single authorized event.
        let ordinary = case.report().await?;
        case.elapse_report_cooldown(ordinary).await?;
        let (status, other) = automation_json_request(
            &case.app,
            "POST",
            "/support/reports",
            &case.reporter_token,
            json!({"expectedUserId":case.reporter_id,"clientRequestId":Uuid::new_v4(),
                   "message":"Unrelated","automationReproduction":"Different steps"}),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED);
        case.elapse_report_cooldown(Uuid::parse_str(other["id"].as_str().unwrap())?)
            .await?;
    }
    case.report_with_shared_steps().await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    case.prepare_dispatch().await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    // Even a second subscription on the same account cannot take the job.
    sql(
        &case.pool,
        "update user_credentials set kind='codex_auth_json' where user_id=$1",
        &[&case.owner_id],
    )
    .await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    sql(
        &case.pool,
        "update user_credentials set is_default=false where user_id=$1",
        &[&case.owner_id],
    )
    .await?;
    sql(
        &case.pool,
        "insert into user_credentials (id,user_id,kind,nonce_b64,ciphertext_b64,metadata,is_default)
             values ($1,$2,'openai_api_key','inert','fixture','{}',true)",
        &[&selected, &case.owner_id],
    )
    .await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    sql(
        &case.pool,
        "update user_credentials set kind='codex_auth_json',revoked_at=now() where id=$1",
        &[&selected],
    )
    .await?;
    case.tick().await?;
    assert_eq!(case.jobs().await?, 0);
    sql(
        &case.pool,
        "update user_credentials set revoked_at=null, limit_resets_at=now()+interval '1 hour' where id=$1",
        &[&selected],
    )
    .await?;
    // Simulate an exhausted plan after the scheduler selected a login,
    // and a manual continuation that lacks the scheduler's trusted claim.
    let mut connection = case.pool.get().await?;
    let transaction = connection.transaction().await?;
    for subscription in [Some(selected), None] {
        let denied = crate::automations::subscription::authorize_dispatch(
            &transaction,
            case.conversation_id,
            Some(case.owner_id),
            subscription,
        )
        .await;
        assert!(matches!(denied, Err((StatusCode::FORBIDDEN, _))));
    }
    transaction.rollback().await?;
    drop(connection);
    sql(
        &case.pool,
        "update user_credentials set limit_resets_at=null where id=$1",
        &[&selected],
    )
    .await?;
    if single {
        let set_pin = async |value: Value| {
            sql(
                &case.pool,
                "update automations set metadata=$2 where id=$1",
                &[&case.automation_id, &value],
            )
            .await
        };
        for (field, invalid) in [
            ("reporterId", json!(case.operator_id)),
            ("schemaVersion", json!(2)),
            ("oneSubmissionSha256", json!(null)),
            ("unknown", json!(true)),
        ] {
            let mut changed = pin.clone();
            changed["supportSubscription"][field] = invalid;
            set_pin(changed).await?;
            case.tick().await?;
            assert_eq!(case.jobs().await?, 0, "{field}");
        }
        set_pin(pin.clone()).await?;
    }
    tokio::try_join!(case.tick(), case.tick())?;
    assert_eq!(case.jobs().await?, 1);
    let SubscriptionLease {
        job,
        runtime,
        active_lease,
        machine,
        lease,
        event,
    } = lease_subscription_job(case, selected).await?;
    let agent_call = async |path: &str, body| {
        automation_json_request(&case.app, "POST", path, &machine, body).await
    };
    let check_grant = |token: &Value| -> anyhow::Result<()> {
        let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
        validation.set_audience(&["proxy-support-subscription"]);
        let signed = jsonwebtoken::decode::<Value>(
            token.as_str().context("missing grant")?,
            &jsonwebtoken::DecodingKey::from_secret(b"fixture-signing"),
            &validation,
        )?
        .claims;
        assert_eq!(signed["credential_id"], json!(selected));
        assert_eq!(signed["job_id"], json!(job));
        assert_eq!(signed["native_web_search"], false);
        Ok(())
    };
    check_grant(&lease["jobs"][0]["proxy"]["token"])?;
    assert_eq!(
        lease["jobs"][0]["controller_token_scopes"],
        json!(["support.event", crate::origins::JOB_TOKEN_SEPARATED_SCOPE])
    );
    assert!(lease["jobs"][0]["workspace_token"].is_string());
    let token = lease["jobs"][0]["controller_token"]
        .as_str()
        .context("missing event token")?;
    let claim = format!("/support/automation-events/{event}/claim");
    // A grant minted before this controller could sign the job attempt
    // must not be able to claim the event, even on the first attempt.
    let legacy = mint_scoped_token(
        &case.state.config,
        ScopedTokenRequest {
            audience: runtime.to_string(),
            subject: case.owner_id.to_string(),
            project_id: case.project_id.to_string(),
            origin_id: None,
            runtime_id: Some(runtime.to_string()),
            protocol: None,
            scopes: vec![
                "support.event".into(),
                crate::origins::JOB_TOKEN_SEPARATED_SCOPE.into(),
            ],
            lease_id: Some(active_lease.to_string()),
            run_id: Some(
                lease["jobs"][0]["run_id"]
                    .as_str()
                    .context("missing run")?
                    .to_owned(),
            ),
            prefer_runtime: None,
            ttl_seconds: Some(300),
        },
    )
    .map_err(|error| controller_error("legacy support token", error))?;
    assert_eq!(
        automation_json_request(&case.app, "POST", &claim, &legacy.token, json!({}))
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, receipt) =
        automation_json_request(&case.app, "POST", &claim, token, json!({})).await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["claimed"], true);
    let reproduction = format!("/support/automation-events/{event}/reproduction");
    let (status, shared) =
        automation_json_request(&case.app, "GET", &reproduction, token, Value::Null).await?;
    assert_eq!(status, StatusCode::OK, "{shared}");
    assert_eq!(shared["untrustedSteps"], SHARED_STEPS);
    // Re-leasing the same job on the very same runtime keeps the run,
    // machine lease, owner and subscription. Only the job attempt changes.
    sql(
        &case.pool,
        "update agent_jobs set status='queued', leased_by_runtime_id=null,
            lease_expires_at=null, leased_at=null where id=$1",
        &[&job],
    )
    .await?;
    let (status, retry) = agent_call(
        "/agent/lease",
        json!({"max":1, "supports_workspace_token":true}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(retry["jobs"][0]["id"], json!(job));
    for (method, path) in [("POST", &claim), ("GET", &reproduction)] {
        assert_eq!(
            automation_json_request(&case.app, method, path, token, Value::Null)
                .await?
                .0,
            StatusCode::NOT_FOUND
        );
    }
    let token = retry["jobs"][0]["controller_token"]
        .as_str()
        .context("missing retry event token")?;
    let (status, replayed) =
        automation_json_request(&case.app, "POST", &claim, token, json!({})).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replayed, receipt);
    let (status, reread) =
        automation_json_request(&case.app, "GET", &reproduction, token, Value::Null).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reread, shared);
    let renew = format!("/agent/jobs/{job}/proxy-token");
    let (status, envelope) = agent_call(&renew, json!({"lease_attempt":2})).await?;
    assert_eq!(status, StatusCode::OK, "{envelope}");
    check_grant(&envelope["token"])?;
    let (status, result) = agent_call("/agent/secrets", json!({"jobId":job})).await?;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["inventory"], json!([]));
    assert_eq!(
        result["env"],
        json!({
            "CODEX_SUPPORT_SUBSCRIPTION_ONLY":"1","CODEX_MODEL":"gpt-6.3-astra",
            "CODEX_MODEL_PROVIDER":"openai","CODEX_AGENT_REASONING_EFFORT":"ultra"
        })
    );
    if single {
        sql(
            &case.pool,
            "update automations set metadata=jsonb_set(metadata,
            '{supportSubscription,oneSubmissionSha256}', 'null') where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert_eq!(
            agent_call(&renew, json!({"lease_attempt":2})).await?.0,
            StatusCode::FORBIDDEN
        );
        sql(
            &case.pool,
            "update automations set metadata=$2 where id=$1",
            &[&case.automation_id, &pin],
        )
        .await?;
    }
    sql(
        &case.pool,
        "update user_credentials set revoked_at=now() where id=$1",
        &[&selected],
    )
    .await?;
    assert_eq!(
        automation_json_request(&case.app, "POST", &claim, token, json!({}))
            .await?
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        automation_json_request(&case.app, "GET", &reproduction, token, Value::Null)
            .await?
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_call(&renew, json!({"lease_attempt":2})).await?.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        agent_call("/agent/secrets", json!({"jobId":job})).await?.0,
        StatusCode::FORBIDDEN
    );
    if single {
        sql(
            &case.pool,
            "update agent_jobs set status='completed' where id=$1",
            &[&job],
        )
        .await?;
        sql(
            &case.pool,
            "update user_credentials set revoked_at=null where id=$1",
            &[&selected],
        )
        .await?;
        let first: Uuid = sql_one(
            &case.pool,
            "select report_id from support_automation_events where id=$1",
            &[&event],
        )
        .await?;
        case.elapse_report_cooldown(first).await?;
        assert_eq!(
            case.follow_up(first, Uuid::new_v4()).await?.0,
            StatusCode::CREATED
        );
        let (status, _) = automation_json_request(
            &case.app,
            "POST",
            "/support/reports",
            &case.reporter_token,
            json!({"expectedUserId":case.reporter_id,"clientRequestId":Uuid::new_v4(),
                   "message":"Same steps again","automationReproduction":SHARED_STEPS}),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED);
        tokio::try_join!(case.tick(), case.tick())?;
        assert_eq!(case.jobs().await?, 1);
    }
    Ok(())
}

#[tokio::test]
async fn paused_support_keeps_events_and_concurrent_ticks_dispatch_once() -> anyhow::Result<()> {
    with_fixture("support-dispatch", async |case| {
        case.prepare_dispatch().await?;
        case.set_status("paused").await?;
        let request_id = Uuid::new_v4();
        let (status, body) = case
            .submit(case.reporter_id, &case.reporter_token, request_id)
            .await?;
        assert_eq!(status, StatusCode::CREATED);
        let report = Uuid::parse_str(body["id"].as_str().context("missing report")?)?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        assert_eq!(case.event_count().await?, 1);

        // A follow-up overtakes the original submission before the worker resumes.
        let (status, _) = case.follow_up(report, Uuid::new_v4()).await?;
        assert_eq!(status, StatusCode::CREATED);
        let event_id: Uuid = sql_one(
            &case.pool,
            "select id from support_automation_events where route_id=$1 and kind='follow_up'",
            &[&case.route_id],
        )
        .await?;
        let mut wakes = case.state.events.support_automation_wakes();
        case.set_status("active").await?;
        assert_eq!(wakes.try_recv()?, case.automation_id);
        case.set_status("active").await?;
        assert!(wakes.is_empty());
        // Simulate another scheduler already working on this automation.
        sql(
            &case.pool,
            "update automations set locked_until=now()+interval '10 minutes' where id=$1",
            &[&case.automation_id],
        )
        .await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        sql(
            &case.pool,
            "update automations set locked_until=null where id=$1",
            &[&case.automation_id],
        )
        .await?;
        tokio::try_join!(case.tick(), case.tick())?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        let job: Value = sql_one(
            &case.pool,
            "select j.payload
               from agent_jobs j join support_automation_events e on e.run_id=j.run_id
              where j.conversation_id=$1 and j.project_id=$2 and j.status='queued'
                and e.route_id=$3 and e.report_id=$4 and e.id=$5",
            &[
                &case.conversation_id,
                &case.project_id,
                &case.route_id,
                &report,
                &event_id,
            ],
        )
        .await?;
        assert!(job["prompt_text"]
            .as_str()
            .context("missing prompt")?
            .contains(&event_id.to_string()));
        let serialized = job.to_string();
        assert!(!serialized.contains("PRIVATE-SUPPORT-"));
        assert!(!serialized.contains(SCREEN));
        assert!(!serialized.contains(&case.reporter_id.to_string()));
        assert!(!serialized.contains(&request_id.to_string()));

        // A subsequent event stays pending while the first job owns the lane.
        let (status, _) = case.follow_up(report, Uuid::new_v4()).await?;
        assert_eq!(status, StatusCode::CREATED);
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        let pending: bool = sql_one(
            &case.pool,
            "select run_id is null from support_automation_events
             where route_id=$1 and kind='follow_up' and id<>$2",
            &[&case.route_id, &event_id],
        )
        .await?;
        assert!(pending);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn refusing_the_run_binding_rolls_back_the_job_and_retains_the_event() -> anyhow::Result<()> {
    with_fixture("support-retry", async |case| {
        case.prepare_dispatch().await?;
        let first = case.report().await?;
        refuse_event_writes(case, async || case.tick().await).await?;
        assert_eq!(case.jobs().await?, 0);
        let retained: bool = sql_one(
            &case.pool,
            "select e.run_id is null and a.last_error is not null and a.locked_until > now()
                and not exists(select 1 from runs where conversation_id=$2)
             from support_automation_events e
             join support_automation_routes r on r.id=e.route_id
             join automations a on a.id=r.automation_id
             where e.route_id=$1",
            &[&case.route_id, &case.conversation_id],
        )
        .await?;
        assert!(retained);
        // No tight retry. Let the backoff expire without a wall-clock delay.
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        sql(
            &case.pool,
            "update automations set locked_until=null where id=$1",
            &[&case.automation_id],
        )
        .await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);

        // The caller lost the successful response. A second case queues
        // independently and must survive the first job finishing.
        case.elapse_report_cooldown(first).await?;
        let second = case.report().await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 1);
        sql(
            &case.pool,
            "update agent_jobs set status='completed' where conversation_id=$1",
            &[&case.conversation_id],
        )
        .await?;
        case.tick().await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 2);
        let delivered: i64 = sql_one(
            &case.pool,
            "select count(distinct e.report_id) from support_automation_events e
             join agent_jobs j on e.run_id=j.run_id and e.job_id=j.id
             where e.route_id=$1 and e.report_id in ($2,$3)",
            &[&case.route_id, &first, &second],
        )
        .await?;
        assert_eq!(delivered, 2);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn owner_can_distinguish_support_intake_from_pausing() -> anyhow::Result<()> {
    with_fixture("support-intake", async |case| {
        let path = format!("/automations/{}", case.automation_id);
        let list = format!("/projects/{}/automations", case.project_id);
        let get = async |url: &str, token: &str| {
            automation_json_request(&case.app, "GET", url, token, Value::Null).await
        };
        let (status, items) = get(&list, &case.owner_token).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(items[0]["supportIntake"], "enabled");
        let (status, items) = get(&list, &case.operator_token).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(items, json!([]));
        assert_ne!(get(&path, &case.operator_token).await?.0, StatusCode::OK);

        let credential = case.pin_for_shared_steps().await?;
        let (status, paused) = automation_json_request(
            &case.app,
            "PATCH",
            &path,
            &case.owner_token,
            json!({"status":"paused"}),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(paused["supportIntake"], "enabled");
        assert_eq!(paused["status"], "paused");
        assert!(paused["nextRunAt"].is_null());
        for (change, expected) in [
            (
                "update support_automation_routes set enabled=false where id=$1",
                "disabled",
            ),
            (
                "update support_automation_routes set retired_at=now() where id=$1",
                "retired",
            ),
            (
                "delete from support_automation_routes where id=$1",
                "unconfigured",
            ),
        ] {
            sql(&case.pool, change, &[&case.route_id]).await?;
            let (status, current) = get(&path, &case.owner_token).await?;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(current["supportIntake"], expected);
            assert_eq!(current["status"], "paused");
            assert!(current["metadata"].get("supportSubscription").is_none());
            for private_id in [credential, case.reporter_id, case.route_id] {
                assert!(!current.to_string().contains(&private_id.to_string()));
            }
        }
        sql(
            &case.pool,
            "update automations set metadata=metadata-'supportSubscription' where id=$1",
            &[&case.automation_id],
        )
        .await?;
        let (_, normal) = get(&path, &case.owner_token).await?;
        assert!(normal.get("supportIntake").is_none());
        Ok(())
    })
    .await
}

#[tokio::test]
async fn support_route_refuses_manual_runs_sharing_and_new_participants() -> anyhow::Result<()> {
    with_fixture("support-private", async |case| {
        case.prepare_dispatch().await?;
        let path = format!("/automations/{}", case.automation_id);
        let (manual, _) = automation_json_request(
            &case.app, "POST", &format!("{path}/run"), &case.owner_token, json!({}),
        ).await?;
        assert_eq!(manual, StatusCode::CONFLICT);
        let (share, _) = automation_json_request(
            &case.app, "PATCH", &path, &case.owner_token, json!({"resultVisibility": "team"}),
        ).await?;
        assert_eq!(share, StatusCode::FORBIDDEN);

        // A private thread can still gain another participant between
        // enrollment and dispatch. Its visibility flag alone is insufficient.
        let report = case.report().await?;
        sql(
            &case.pool,
            "insert into conversation_participants (conversation_id, user_id, role, added_by)
             values ($1,$2,'member',$3)",
            &[&case.conversation_id, &case.operator_id, &case.owner_id],
        ).await?;
        case.tick().await?;
        assert_eq!(case.jobs().await?, 0);
        let unbound: bool = sql_one(
            &case.pool,
            "select e.run_id is null and c.visibility='private' and a.result_visibility='private'
             from support_automation_events e join support_automation_routes r on r.id=e.route_id
             join conversations c on c.id=r.conversation_id join automations a on a.id=r.automation_id
             where e.route_id=$1 and e.report_id=$2",
            &[&case.route_id, &report],
        ).await?;
        assert!(unbound);
        Ok(())
    }).await
}

const SHARED_STEPS: &str = "Open the draft.\nDismiss it, then repeat.";

#[tokio::test]
async fn reporter_progress_is_scoped_to_shared_steps_and_current_activity() -> anyhow::Result<()> {
    with_fixture("support-progress", async |case| {
        let detail = async |id: Uuid, token: &str| {
            automation_json_request(&case.app, "GET", &format!("/support/reports/{id}"), token, Value::Null).await
        };
        let progress = async |id: Uuid, stage: Option<&str>| -> anyhow::Result<()> {
            let (status, body) = detail(id, &case.reporter_token).await?;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body.get("automationProgress"), stage.map(|stage| json!({"stage": stage})).as_ref());
            for private in ["assignee","labels","githubIssueUrl","routeId","jobId","runId","automationReproduction"] {
                assert!(body.get(private).is_none());
            }
            Ok(())
        };

        // A route alone is not consent to share reproduction steps.
        case.set_status("paused").await?;
        let ordinary = case.report().await?;
        progress(ordinary, None).await?;
        case.elapse_report_cooldown(ordinary).await?;
        let (created, response) = automation_json_request(
            &case.app, "POST", "/support/reports", &case.reporter_token,
            json!({"expectedUserId":case.reporter_id,"clientRequestId":Uuid::new_v4(),
                   "message":"Test progress","automationReproduction":SHARED_STEPS}),
        ).await?;
        assert_eq!(created, StatusCode::CREATED, "{response}");
        let report: Uuid = serde_json::from_value(response["id"].clone())?;
        progress(report, Some("received")).await?;
        assert_eq!(detail(report, &case.owner_token).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(detail(report, &case.operator_token).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(case.jobs().await?, 0);

        // Only the opted-in submission will be dispatched in this fixture.
        sql(&case.pool, "update support_automation_events set superseded=true where report_id=$1", &[&ordinary]).await?;
        case.prepare_dispatch().await?;
        case.set_status("active").await?;
        case.tick().await?;
        progress(report, Some("queued")).await?;
        let job: Uuid=sql_one(&case.pool,"select job_id from support_automation_events where report_id=$1",&[&report]).await?;
        let labels = async |stage: &str| {
            sql(&case.pool, "update bug_reports b set
                    assignee=case when $2::text='autofix:pending-release' then null else 'autofix' end,
                    labels=jsonb_build_array('PRIVATE','autofix:head:'||repeat('a',40)) ||
                      case when $2='autofix:pending-release' then jsonb_build_array('autofix:pr',$2)
                           else jsonb_build_array('autofix:worker:'||e.id::text,$2) end,
                    github_issue_url='https://example.invalid/internal'
                  from support_automation_events e where b.id=$1 and e.report_id=b.id and e.kind='submitted'",
                &[&report,&stage]).await
        };
        labels("autofix:pending-release").await?;
        progress(report, Some("queued")).await?;
        sql(&case.pool, "update agent_jobs set status='leased', lease_expires_at=now()+interval '10 minutes' where id=$1",&[&job]).await?;
        sql(&case.pool, "update support_automation_events set claim_action='investigate',claimed_at=now(),claimed_version=now() where job_id=$1",&[&job]).await?;
        progress(report, Some("investigating")).await?;
        sql(&case.pool, "update agent_jobs set status='failed', outcome='failed', error_message='private failure' where id=$1",&[&job]).await?;
        progress(report, Some("needsAttention")).await?;
        labels("autofix:claimed").await?;
        sql(&case.pool, "update agent_jobs set status='completed', outcome='succeeded', completed_at=now(), error_message=null where id=$1",&[&job]).await?;
        progress(report, Some("investigated")).await?;
        labels("autofix:pr").await?;
        progress(report, Some("changeProposed")).await?;
        sql(&case.pool, "update bug_reports set github_issue_url=null where id=$1", &[&report]).await?;
        progress(report, Some("investigated")).await?;
        labels("autofix:pending-release").await?;
        progress(report, Some("awaitingRelease")).await?;
        sql(&case.pool, "update bug_reports set status='resolved',resolved_at=now() where id=$1",&[&report]).await?;
        progress(report, Some("resolved")).await?;

        assert_eq!(case.follow_up(report, Uuid::new_v4()).await?.0, StatusCode::CREATED);
        progress(report, Some("received")).await?;
        sql(&case.pool, "update support_automation_routes set enabled=false where id=$1",&[&case.route_id]).await?;
        progress(report, None).await?;
        Ok(())
    }).await
}

#[tokio::test]
async fn reproduction_sharing_requires_the_exact_enrollment_and_consent() -> anyhow::Result<()> {
    with_fixture("support-reproduction", async |case| {
        let path = format!(
            "/support/automation-availability?expectedUserId={}",
            case.reporter_id
        );
        for (query, expected) in [
            (path.clone(), true),
            (format!("{path}&projectId={}", case.project_id), false),
        ] {
            let (status, body) = automation_json_request(
                &case.app,
                "GET",
                &query,
                &case.reporter_token,
                Value::Null,
            )
            .await?;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, json!({"available": expected}));
        }
        let wrong =
            automation_json_request(&case.app, "GET", &path, &case.owner_token, Value::Null)
                .await?;
        assert_eq!(wrong.0, StatusCode::CONFLICT);
        let id = Uuid::new_v4();
        let submit = async |steps: &str| {
            automation_json_request(
                &case.app,
                "POST",
                "/support/reports",
                &case.reporter_token,
                json!({
                    "expectedUserId": case.reporter_id,
                    "clientRequestId": id,
                    "message": "Private notes",
                    "automationReproduction": steps,
                }),
            )
            .await
        };
        let enabled = async |value: bool| {
            sql(
                &case.pool,
                "update support_automation_routes set enabled=$2 where id=$1",
                &[&case.route_id, &value],
            )
            .await
        };
        enabled(false).await?;
        assert_eq!(submit(SHARED_STEPS).await?.0, StatusCode::CONFLICT);
        assert_eq!(case.event_count().await?, 0);
        enabled(true).await?;
        case.set_status("paused").await?;
        let original = submit(SHARED_STEPS).await?;
        assert_eq!(original.0, StatusCode::CREATED);
        let retry = submit(SHARED_STEPS).await?;
        assert_eq!(retry.0, StatusCode::OK);
        assert_eq!(retry.1, original.1);
        assert_eq!(submit("Changed").await?.0, StatusCode::CONFLICT);
        assert_eq!(case.event_count().await?, 1);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn reproduction_text_validation_precedes_storage() -> anyhow::Result<()> {
    // Keep each reporter below the normal five-attempt submission limit.
    for (name, invalid) in [
        ("support-controls", ["\u{202e}unsafe", "one\rtwo", "   "]),
        (
            "support-sensitive",
            [
                "token=example",
                "contact@example.invalid",
                &"é".repeat(1025),
            ],
        ),
    ] {
        with_fixture(name, async |case| {
            for steps in invalid {
                let (status, _) = automation_json_request(
                    &case.app,
                    "POST",
                    "/support/reports",
                    &case.reporter_token,
                    json!({
                        "expectedUserId": case.reporter_id,
                        "clientRequestId": Uuid::new_v4(),
                        "message": "Private notes",
                        "automationReproduction": steps,
                    }),
                )
                .await?;
                assert_eq!(status, StatusCode::BAD_REQUEST);
            }
            assert_eq!(case.event_count().await?, 0);
            Ok(())
        })
        .await?;
    }
    Ok(())
}

// Exercise the scoped job API against the real dispatch row, without a worker.
#[tokio::test]
async fn only_the_current_leased_support_job_can_claim_an_event_once() -> anyhow::Result<()> {
    exercise_job_claim(None, false).await
}

#[tokio::test]
async fn account_scope_rechecks_the_space_on_claim_and_follow_up() -> anyhow::Result<()> {
    exercise_job_claim(None, true).await
}

#[tokio::test]
#[ignore = "requires a built Instafy CLI and an isolated controller database"]
async fn built_cli_replays_the_same_support_claim() -> anyhow::Result<()> {
    let cli =
        std::env::var("INSTAFY_SUPPORT_TEST_CLI").context("provide the built CLI entry point")?;
    exercise_job_claim(Some(cli), false).await
}

async fn exercise_job_claim(cli: Option<String>, all_sources: bool) -> anyhow::Result<()> {
    with_fixture("support-job-claim", async |case| {
        case.prepare_dispatch().await?;
        let source = if all_sources {
            case.set_all_sources(true).await?;
            Some(case.source_space().await?)
        } else {
            None
        };
        let (created, response) = automation_json_request(
            &case.app,
            "POST",
            "/support/reports",
            &case.reporter_token,
            json!({
                "expectedUserId": case.reporter_id,
                "clientRequestId": Uuid::new_v4(),
                "projectId": source,
                "message": "PRIVATE-SUPPORT-SUMMARY",
                "details": "PRIVATE-SUPPORT-DETAILS",
                "automationReproduction": SHARED_STEPS,
                "logs": [{"message": "PRIVATE-LOG"}],
            }),
        )
        .await?;
        assert_eq!(created, StatusCode::CREATED);
        let report: Uuid = serde_json::from_value(response["id"].clone())?;
        case.tick().await?;
        let dispatch = async |kind: &str| {
            case.pool
                .get()
                .await?
                .query_one(
                    "select e.id, e.run_id, e.activity_at, j.id as job_id
                 from support_automation_events e join agent_jobs j on j.run_id=e.run_id
                 where e.route_id=$1 and e.report_id=$2 and e.kind=$3",
                    &[&case.route_id, &report, &kind],
                )
                .await
                .map_err(anyhow::Error::from)
        };
        let row = dispatch("submitted").await?;
        let event: Uuid = row.get("id");
        let run: Uuid = row.get("run_id");
        let job: Uuid = row.get("job_id");
        let runtime_token =
            lease_job_to_space_runtime(&case.pool, &case.state.config, &case.project_id, &job)
                .await?;
        let runtime: Uuid = sql_one(
            &case.pool,
            "select leased_by_runtime_id from agent_jobs where id=$1",
            &[&job],
        )
        .await?;
        let lease = Uuid::new_v4();
        sql(
            &case.pool,
            "insert into runtime_leases(id,project_id,runtime_id,status,launched_at)
             values($1,$2,$3,'active',now())",
            &[&lease, &case.project_id, &runtime],
        )
        .await?;
        sql(
            &case.pool,
            "update runtimes set active_lease_id=$2 where id=$1",
            &[&runtime, &lease],
        )
        .await?;
        let lease_prompt =
            async |run: Uuid, legacy: bool| {
                let leased = sql(&case.pool,
                "update agent_jobs set status='leased', leased_by_runtime_id=$2, leased_at=now(),
                 lease_expires_at=now()+interval '5 minutes' where run_id=$1",
                &[&run, &runtime],
            ).await?;
                assert_eq!(leased, 1);
                mint_scoped_token(
                    &case.state.config,
                    ScopedTokenRequest {
                        audience: runtime.to_string(),
                        subject: case.owner_id.to_string(),
                        project_id: case.project_id.to_string(),
                        origin_id: None,
                        runtime_id: Some(runtime.to_string()),
                        protocol: None,
                        scopes: if legacy {
                            vec!["prompt.execute".into()]
                        } else {
                            vec![
                                "prompt.execute".into(),
                                crate::origins::JOB_TOKEN_SEPARATED_SCOPE.into(),
                            ]
                        },
                        lease_id: (!legacy).then(|| lease.to_string()),
                        run_id: Some(run.to_string()),
                        prefer_runtime: None,
                        ttl_seconds: Some(300),
                    },
                )
                .map(|issued| issued.token)
                .map_err(|error| controller_error("support job token", error))
            };
        let legacy = lease_prompt(run, true).await?;
        let token = lease_prompt(run, false).await?;
        // A live sibling with the same owner, runtime, thread and copied payload
        // still lacks the event's run binding.
        let sibling = Uuid::new_v4();
        sql(
            &case.pool,
            "insert into runs(id,project_id,conversation_id,run_type,status)
             values($1,$2,$3,'prompt','in_progress')",
            &[&sibling, &case.project_id, &case.conversation_id],
        )
        .await?;
        sql(
            &case.pool,
            "insert into agent_jobs(project_id,conversation_id,run_id,payload)
             select project_id,conversation_id,$2,payload from agent_jobs where id=$1",
            &[&job, &sibling],
        )
        .await?;
        let wrong = lease_prompt(sibling, false).await?;
        let claim = async |id: Uuid, bearer: &str| {
            automation_json_request(
                &case.app,
                "POST",
                &format!("/support/automation-events/{id}/claim"),
                bearer,
                json!({}),
            )
            .await
        };
        let read = async |id: Uuid, bearer: &str| {
            automation_json_request(
                &case.app,
                "GET",
                &format!("/support/automation-events/{id}/reproduction"),
                bearer,
                Value::Null,
            )
            .await
        };
        for denied in [
            &case.owner_token,
            &case.operator_token,
            &case.reporter_token,
            &runtime_token,
            &wrong,
            &legacy,
        ] {
            assert!(matches!(
                read(event, denied).await?.0.as_u16(),
                401 | 403 | 404
            ));
            let (status, _) = claim(event, denied).await?;
            assert!(matches!(status.as_u16(), 401 | 403 | 404), "{status}");
        }
        let assignment = async || {
            sql_one::<Value>(&case.pool,
                "select jsonb_build_object('status', status, 'assignee', assignee, 'labels', labels,
                    'issue', github_issue_url, 'updated', updated_at,
                    'messages', (select count(*) from bug_report_messages where bug_report_id=$1))
                 from bug_reports where id=$1",
                &[&report],
            ).await
        };
        assert_eq!(read(event, &token).await?.0, StatusCode::CONFLICT);
        assert!(assignment().await?["assignee"].is_null());
        let (first, second) = tokio::try_join!(claim(event, &token), claim(event, &token))?;
        let receipt = |row: &tokio_postgres::Row, kind: &str, action: &str, body: &Value| {
            let activity = row.get::<_, chrono::DateTime<Utc>>("activity_at");
            assert_eq!(
                body,
                &json!({
                    "eventId": row.get::<_, Uuid>("id"), "kind": kind, "action": action,
                    "activityAt": body["activityAt"], "claimed": true
                })
            );
            assert_eq!(
                chrono::DateTime::parse_from_rfc3339(body["activityAt"].as_str().unwrap()).unwrap(),
                activity
            );
        };
        assert_eq!(first.0, StatusCode::OK, "{}", first.1);
        receipt(&row, "submitted", "investigate", &first.1);
        assert_eq!(first, second);
        let assigned = assignment().await?;
        assert_eq!(assigned["status"], "open");
        assert_eq!(assigned["assignee"], "autofix");
        assert_eq!(assigned["messages"], 0);
        let labels = assigned["labels"].as_array().context("missing labels")?;
        assert_eq!(labels.len(), 2);
        assert!(labels.contains(&json!("autofix:claimed")));
        assert!(labels.contains(&json!(format!("autofix:worker:{event}"))));
        assert_eq!(claim(event, &token).await?, first);
        assert_eq!(assignment().await?, assigned);

        let expected = json!({
            "eventId":event,
            "kind":"submitted",
            "activityAt":first.1["activityAt"],
            "action":"investigate",
            "untrustedSteps":SHARED_STEPS,
        });
        assert_eq!(
            read(event, &token).await?,
            (StatusCode::OK, expected.clone())
        );
        assert!(matches!(
            read(event, &wrong).await?.0.as_u16(),
            401 | 403 | 404
        ));
        assert_eq!(assignment().await?, assigned);

        // A new participant after the claim must also block reading the steps.
        sql(
            &case.pool,
            "insert into conversation_participants (conversation_id, user_id, role, added_by)
             values ($1,$2,'member',$3)",
            &[&case.conversation_id, &case.operator_id, &case.owner_id],
        )
        .await?;
        assert_eq!(read(event, &token).await?.0, StatusCode::FORBIDDEN);
        sql(
            &case.pool,
            "delete from conversation_participants where conversation_id=$1 and user_id=$2",
            &[&case.conversation_id, &case.operator_id],
        )
        .await?;

        if let Some(cli) = cli {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let url = format!("http://{}", listener.local_addr()?);
            let app = case.app.clone();
            let server = tokio::spawn(async move { axum::serve(listener, app).await });
            let credential = token.clone();
            let conversation = case.conversation_id;
            let outputs = tokio::task::spawn_blocking(move || {
                ["claim-support-event", "read-support-reproduction"].map(|command| {
                    std::process::Command::new("node")
                        .env_clear()
                        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                        .env("RUNTIME_ID", runtime.to_string())
                        .env("INSTAFY_CONVERSATION_ID", conversation.to_string())
                        .env("CONTROLLER_BASE_URL", &url)
                        .env("CONTROLLER_ACCESS_TOKEN", &credential)
                        .args([
                            cli.as_str(),
                            "automations",
                            command,
                            &event.to_string(),
                            "--json",
                        ])
                        .output()
                })
            })
            .await?;
            server.abort();
            for (output, body) in outputs.into_iter().zip([first.1, expected]) {
                let output = output?;
                assert!(output.status.success());
                assert!(output.stderr.is_empty());
                assert_eq!(serde_json::from_slice::<Value>(&output.stdout)?, body);
            }
            assert_eq!(assignment().await?, assigned);
        }

        // A job acting as the owner still has no interactive intake controls.
        let (status, visible) = automation_json_request(
            &case.app,
            "GET",
            &format!("/automations/{}", case.automation_id),
            &token,
            Value::Null,
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert!(visible.get("supportIntake").is_none());
        assert!(visible["metadata"].get("supportSubscription").is_none());

        // Even the assigned job cannot pause, delete or otherwise manage its trigger.
        for method in ["PATCH", "DELETE"] {
            let (denied, _) = automation_json_request(
                &case.app,
                method,
                &format!("/automations/{}", case.automation_id),
                &token,
                json!({"status":"paused"}),
            )
            .await?;
            assert_eq!(denied, StatusCode::FORBIDDEN, "{method}");
        }

        // A newer customer message makes the old receipt stale even before
        // the first job finishes. The next job must retain the existing work.
        let issue = "https://github.com/example/fixture/issues/13";
        sql(
            &case.pool,
            "update bug_reports set github_issue_url=$2 where id=$1",
            &[&report, &issue],
        )
        .await?;
        assert_eq!(
            case.follow_up(report, Uuid::new_v4()).await?.0,
            StatusCode::CREATED
        );
        assert_eq!(read(event, &token).await?.0, StatusCode::CONFLICT);
        assert_eq!(claim(event, &token).await?.0, StatusCode::CONFLICT);
        sql(
            &case.pool,
            "update agent_jobs set status='completed' where run_id in ($1,$2)",
            &[&run, &sibling],
        )
        .await?;
        assert!(matches!(claim(event, &token).await?.0.as_u16(), 401 | 403));
        case.beside_follow_up(report, case.tick()).await?;
        let next = dispatch("follow_up").await?;
        let next_token = lease_prompt(next.get("run_id"), false).await?;
        // A shared assignee alone must never transfer an earlier worker's case.
        let foreign = json!(format!("autofix:worker:{}", Uuid::new_v4()));
        for labels in [
            json!(["autofix:claimed", foreign]),
            json!(["autofix:claimed", labels[1], foreign]),
            json!(["autofix:claimed"]),
        ] {
            sql(
                &case.pool,
                "update bug_reports set labels=$2, updated_at=clock_timestamp() where id=$1",
                &[&report, &labels],
            )
            .await?;
            assert_eq!(
                claim(next.get("id"), &next_token).await?.0,
                StatusCode::CONFLICT
            );
        }
        sql(
            &case.pool,
            "update bug_reports set labels=$2, updated_at=clock_timestamp() where id=$1",
            &[&report, &assigned["labels"]],
        )
        .await?;
        let (status, body) = case
            .beside_follow_up(report, claim(next.get("id"), &next_token))
            .await?;
        assert_eq!(status, StatusCode::OK);
        receipt(&next, "follow_up", "reconcile", &body);
        let (status, follow_up) = read(next.get("id"), &next_token).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            follow_up,
            json!({
                "eventId": next.get::<_, Uuid>("id"),
                "kind": "follow_up",
                "activityAt": body["activityAt"],
                "action": "reconcile",
                "untrustedSteps": SHARED_STEPS,
            })
        );
        if all_sources {
            case.set_all_sources(false).await?;
            assert_eq!(
                claim(next.get("id"), &next_token).await?.0,
                StatusCode::NOT_FOUND
            );
            assert_eq!(
                read(next.get("id"), &next_token).await?.0,
                StatusCode::NOT_FOUND
            );
            case.set_all_sources(true).await?;
            assert_eq!(read(next.get("id"), &next_token).await?.0, StatusCode::OK);
        }
        // A claim without any shared text must never fall back to the
        // customer's private report, even when the owner and lease match.
        sql(
            &case.pool,
            "delete from support_automation_reproductions where submission_id=$1",
            &[&event],
        )
        .await?;
        assert_eq!(
            read(next.get("id"), &next_token).await?.0,
            StatusCode::NOT_FOUND
        );
        let reconciled = assignment().await?;
        assert_eq!(reconciled["labels"], assigned["labels"]);
        assert_eq!(reconciled["issue"], issue);
        assert_eq!(reconciled["assignee"], "autofix");
        assert_eq!(reconciled["status"], "open");
        assert_eq!(reconciled["messages"], 1);
        sql(
            &case.pool,
            "update support_automation_routes set enabled=false where id=$1",
            &[&case.route_id],
        )
        .await?;
        assert_eq!(
            claim(next.get("id"), &next_token).await?.0,
            StatusCode::NOT_FOUND
        );
        sql(
            &case.pool,
            "update support_automation_routes set enabled=true where id=$1",
            &[&case.route_id],
        )
        .await?;
        sql(
            &case.pool,
            "update agent_jobs set lease_expires_at=now()-interval '1 second' where run_id=$1",
            &[&next.get::<_, Uuid>("run_id")],
        )
        .await?;
        assert_eq!(
            claim(next.get("id"), &next_token).await?.0,
            StatusCode::UNAUTHORIZED
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn support_event_stays_pending_for_a_local_engine_job() -> anyhow::Result<()> {
    use crate::config::{ClaudeCodeLaneUsers, DeviceGrantUsers};

    with_fixture("support-local-engine", async |case| {
        // With no selection metadata dispatch uses the owner's @octo. A local
        // engine can take ordinary turns, but cannot claim a support event.
        let mut state = case.state.clone();
        state.config.claude_code_lane =
            ClaudeCodeLaneUsers(DeviceGrantUsers::Only(vec![case.owner_id]));
        sql(
            &case.pool,
            "with login as (
                 insert into claude_code_logins (id, user_id, label) values ($1,$2,'Claude Code')
             )
             insert into user_agents (user_id, provider, handle, display_name, avatar_seed)
             values ($2,$3,'octo','Octo','octo')
             on conflict (user_id, lower(handle)) where deleted_at is null
             do update set provider=excluded.provider, credential_id=null",
            &[
                &Uuid::new_v4(),
                &case.owner_id,
                &crate::claude_code_lane::PROVIDER,
            ],
        )
        .await?;
        case.report().await?;
        crate::automations::run_support_automation_tick(&state, Some(case.automation_id)).await?;
        assert_eq!(case.jobs().await?, 0);
        let pending: bool = sql_one(
            &case.pool,
            "select run_id is null and job_id is null and not superseded
             from support_automation_events where route_id=$1",
            &[&case.route_id],
        )
        .await?;
        assert!(pending);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn automation_connections_owner_status_and_exact_revocation() -> anyhow::Result<()> {
    with_fixture("support-connections", async |case| {
        case.set_status("paused").await?;
        let bind = async || -> anyhow::Result<Uuid> {
            sql_one(
                &case.pool,
                "insert into automation_connections
                  (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
                 values ($1,$2,$3,'github.repository.metadata.read',11,12,13,9007199254740993) returning id",
                &[&case.automation_id, &case.owner_id, &case.project_id],
            )
            .await
        };
        let request = async |method: &str, path: &str, user: &str| {
            automation_json_request(&case.app, method, path, user, Value::Null).await
        };
        let owner = &case.owner_token;
        let path = format!("/automations/{}/connections", case.automation_id);
        assert_eq!(request("GET", &path, owner).await?, (StatusCode::OK, json!([])));
        let id = bind().await?;
        let target = format!("{path}/{id}");
        let (status, items) = request("GET", &path, owner).await?;
        assert_eq!(status, StatusCode::OK);
        let granted = items[0]["grantedAt"].as_str().context("missing grant time")?;
        assert_eq!(items, json!([{
            "id": id, "action": "github.repository.metadata.read", "appId": "11",
            "installationId": "12", "accountId": "13", "repositoryId": "9007199254740993",
            "grantedAt": granted
        }]));

        // The operator also has project write access. Only the interactive
        // owner can inspect or revoke, including when scoped to that same user.
        let runtime = Uuid::new_v4().to_string();
        let scoped = mint_scoped_token(&case.state.config, ScopedTokenRequest {
            audience: runtime.clone(), subject: case.owner_id.to_string(),
            project_id: case.project_id.to_string(), origin_id: None, runtime_id: Some(runtime),
            protocol: None, scopes: vec!["support.event".into()],
            lease_id: Some(Uuid::new_v4().to_string()), run_id: Some(Uuid::new_v4().to_string()),
            prefer_runtime: None, ttl_seconds: Some(300),
        }).map_err(|error| controller_error("scoped connection fixture", error))?;
        for (method, url) in [("GET", &path), ("DELETE", &target)] {
            for user in [&case.operator_token, &case.reporter_token] {
                assert_eq!(request(method,url,user).await?.0, StatusCode::NOT_FOUND);
            }
            for token in ["service-role-token", scoped.token.as_str()] {
                assert_eq!(request(method,url,token).await?.0, StatusCode::UNAUTHORIZED);
            }
        }
        let other: Uuid = sql_one(
            &case.pool,
            "insert into automations(project_id,user_id,name,schedule_kind,interval_hours)
             values ($1,$2,'another task','hourly',1) returning id",
            &[&case.project_id, &case.owner_id],
        ).await?;
        let other_path = format!("/automations/{other}/connections");
        assert_eq!(request("GET",&other_path,owner).await?, (StatusCode::OK, json!([])));
        assert_eq!(request("DELETE",&format!("{other_path}/{id}"),owner).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(request("GET",&path,owner).await?.1, items);

        case.set_status("active").await?;
        let (status, revoked) = request("DELETE",&target,owner).await?;
        assert_eq!(status, StatusCode::OK);
        let when = revoked["revokedAt"].as_str().context("missing revocation time")?;
        assert_eq!(revoked, json!({"id":id,"revokedAt":when}));
        assert_eq!(request("GET",&path,owner).await?.1, json!([]));
        case.set_status("paused").await?;
        let replacement = bind().await?;
        assert_ne!(id, replacement);
        assert_eq!(request("DELETE",&target,owner).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(request("GET",&path,owner).await?.1[0]["id"], replacement.to_string());
        assert!(sql_one::<bool>(&case.pool,
            "select count(*)=2 and count(*) filter(where id=$2 and revoked_at is not null)=1
             from automation_connections where automation_id=$1", &[&case.automation_id,&id]).await?);

        sql(&case.pool,
            "insert into conversation_participants (conversation_id,user_id,role,added_by)
             values ($1,$2,'member',$3)",
            &[&case.conversation_id,&case.operator_id,&case.owner_id]).await?;
        assert_eq!(request("GET",&path,owner).await?.0, StatusCode::FORBIDDEN);
        assert_eq!(request("DELETE",&format!("{path}/{replacement}"),owner).await?.0, StatusCode::FORBIDDEN);
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    }).await
}

#[tokio::test]
async fn automation_connections_require_revocation_before_sharing_or_deleting() -> anyhow::Result<()>
{
    with_fixture("ordinary-connections", async |case| {
        // Remove the fixture's Support enrollment. Only a normal prompt automation remains.
        sql(&case.pool, "delete from support_automation_routes where id=$1", &[&case.route_id]).await?;
        case.set_status("paused").await?;
        let path = format!("/automations/{}", case.automation_id);
        let run_path = format!("{path}/run");
        let grant: Uuid = sql_one(
            &case.pool,
            "insert into automation_connections
                (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
             values ($1,$2,$3,'github.repository.metadata.read',11,12,13,14) returning id",
            &[&case.automation_id, &case.owner_id, &case.project_id],
        ).await?;

        // A live ordinary job for this owner may normally adjust their schedule.
        let (runtime, lease) = seed_registered_hosted_runtime(
            &case.pool, case.project_id, studio_standard_lease_metadata,
        ).await?;
        let run = Uuid::new_v4();
        sql(
            &case.pool,
            "insert into runs(id,project_id,conversation_id,run_type,status)
             values ($1,$2,$3,'prompt','in_progress')",
            &[&run, &case.project_id, &case.conversation_id],
        ).await?;
        sql(
            &case.pool,
            "insert into agent_jobs(project_id,run_id,conversation_id,status,payload,
                                    leased_by_runtime_id,leased_at,lease_expires_at)
             values ($1,$2,$3,'leased',$4,$5,now(),now()+interval '5 minutes')",
            &[&case.project_id, &run, &case.conversation_id, &PgJson(json!({"user_id":case.owner_id})), &runtime],
        ).await?;
        let token = mint_scoped_token(&case.state.config, ScopedTokenRequest {
            audience: runtime.to_string(), subject: case.owner_id.to_string(),
            project_id: case.project_id.to_string(), origin_id: None, runtime_id: Some(runtime.to_string()),
            protocol: None, scopes: vec!["prompt.execute".into(), crate::origins::JOB_TOKEN_SEPARATED_SCOPE.into()],
            lease_id: Some(lease.to_string()), run_id: Some(run.to_string()),
            prefer_runtime: None, ttl_seconds: Some(300),
        }).map_err(|error| controller_error("scoped job fixture", error))?.token;
        let call = async |method: &str, url: &str, actor: &str, body: Value| {
            automation_json_request(&case.app, method, url, actor, body).await
        };
        let resume = json!({"status":"active"});
        let share = json!({"resultVisibility":" Team "});
        let owner = &case.owner_token;
        for (method, url, body) in [
            ("PATCH", &path, resume.clone()), ("POST", &run_path, json!({})), ("DELETE", &path, Value::Null),
        ] {
            assert_eq!(call(method, url, &token, body.clone()).await?.0, StatusCode::FORBIDDEN);
            assert_eq!(call(method, url, "service-role-token", body).await?.0, StatusCode::UNAUTHORIZED);
        }
        assert_eq!(call("PATCH", &path, owner, share.clone()).await?.0, StatusCode::FORBIDDEN);
        assert_eq!(call("DELETE", &path, owner, Value::Null).await?.0, StatusCode::FORBIDDEN);
        let (status, current) = call("GET", &path, owner, Value::Null).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(current["status"], "paused");
        assert_eq!(current["resultVisibility"], "private");
        assert!(!current.to_string().contains(&grant.to_string()));

        let target = format!("{path}/connections/{grant}");
        assert_eq!(call("DELETE", &target, owner, Value::Null).await?.0, StatusCode::OK);
        assert_eq!(call("PATCH", &path, &token, resume).await?.0, StatusCode::OK);
        assert_eq!(call("PATCH", &path, owner, share).await?.0, StatusCode::OK);
        assert_eq!(call("DELETE", &path, owner, Value::Null).await?.0, StatusCode::OK);
        Ok(())
    }).await
}

#[tokio::test]
async fn automation_connections_offer_requires_exact_owner_consent() -> anyhow::Result<()> {
    with_fixture("connection-offer", async |case| {
        case.set_status("paused").await?;
        sql(&case.pool, "update support_automation_routes set enabled=false where id=$1", &[&case.route_id]).await?;
        let issue = async |expired: bool| -> anyhow::Result<Uuid> {
            sql_one(&case.pool,
                "insert into automation_connection_offers
                    (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id,
                     verified_at,expires_at)
                 values ($1,$2,$3,'github.repository.metadata.read',11,12,13,9007199254740993,
                    now()-case when $4 then interval '11 minutes' else interval '0' end,
                    now()+case when $4 then interval '-1 minute' else interval '10 minutes' end)
                 returning id",
                &[&case.automation_id, &case.owner_id, &case.project_id, &expired]).await
        };
        let base = format!("/automations/{}/connections",case.automation_id);
        let offers = format!("{base}/offers");
        let owner = &case.owner_token;
        let call = async |method: &str, path: &str, actor: &str| {
            automation_json_request(&case.app, method, path, actor, json!({})).await
        };
        let refused = async |url: &str, user: &str, status: StatusCode| -> anyhow::Result<()> {
            assert_eq!(call("GET",url,user).await?.0, status);
            assert_eq!(call("POST",&format!("{url}/accept"),user).await?.0, status);
            Ok(())
        };

        let expired = issue(true).await?;
        let withdrawn = issue(false).await?;
        sql(&case.pool, "update automation_connection_offers set revoked_at=now() where id=$1", &[&withdrawn]).await?;
        for id in [expired, withdrawn, Uuid::new_v4()] {
            refused(&format!("{base}/offers/{id}"), owner, StatusCode::NOT_FOUND).await?;
        }
        assert_eq!(call("GET",&offers,owner).await?, (StatusCode::OK,json!([])));

        let id = issue(false).await?;
        let url = format!("{base}/offers/{id}");
        let accept = format!("{url}/accept");
        let other: Uuid = sql_one(&case.pool,
            "insert into automations(project_id,user_id,name,schedule_kind,interval_hours,status)
             values ($1,$2,'another task','hourly',1,'paused') returning id",
            &[&case.project_id,&case.owner_id]).await?;
        refused(&format!("/automations/{other}/connections/offers/{id}"),owner,StatusCode::NOT_FOUND).await?;
        assert_eq!(call("GET",&format!("/automations/{other}/connections/offers"),owner).await?,
            (StatusCode::OK,json!([])));
        for user in [&case.reporter_token, &case.operator_token] {
            assert_eq!(call("GET",&offers,user).await?.0, StatusCode::NOT_FOUND);
            refused(&url,user,StatusCode::NOT_FOUND).await?;
        }
        let runtime = Uuid::new_v4().to_string();
        let scoped = mint_scoped_token(&case.state.config, ScopedTokenRequest {
            audience: runtime.clone(), subject: case.owner_id.to_string(),
            project_id: case.project_id.to_string(), origin_id: None, runtime_id: Some(runtime),
            protocol: None, scopes: vec!["support.event".into()],
            lease_id: Some(Uuid::new_v4().to_string()), run_id: Some(Uuid::new_v4().to_string()),
            prefer_runtime: None, ttl_seconds: Some(300),
        }).map_err(|error| controller_error("scoped offer fixture", error))?;
        for user in ["service-role-token", scoped.token.as_str()] {
            assert_eq!(call("GET",&offers,user).await?.0, StatusCode::UNAUTHORIZED);
            refused(&url,user,StatusCode::UNAUTHORIZED).await?;
        }
        case.set_status("active").await?;
        assert_eq!(call("GET",&offers,owner).await?.0, StatusCode::NOT_FOUND);
        refused(&url,owner,StatusCode::NOT_FOUND).await?;
        case.set_status("paused").await?;
        let (status, preview) = call("GET",&url,owner).await?;
        assert_eq!(status,StatusCode::OK);
        let verified = preview["verifiedAt"].as_str().context("missing verification time")?;
        let expires = preview["expiresAt"].as_str().context("missing expiry")?;
        assert_eq!(preview, json!({
            "id":id, "action":"github.repository.metadata.read", "appId":"11",
            "installationId":"12", "accountId":"13", "repositoryId":"9007199254740993",
            "verifiedAt":verified, "expiresAt":expires
        }));
        assert_eq!(call("GET",&offers,owner).await?, (StatusCode::OK,json!([preview])));
        // Discovery cannot choose between valid offers, even if a concurrent
        // withdrawal has locked one. The owner can still name an exact ID.
        let older = issue(false).await?;
        assert_eq!(call("GET",&offers,owner).await?.0, StatusCode::NOT_FOUND);
        {
            let mut connection = case.pool.get().await?;
            let withdrawal = connection.transaction().await?;
            withdrawal.execute("update automation_connection_offers set revoked_at=now() where id=$1", &[&older]).await?;
            assert_eq!(call("GET",&offers,owner).await?.0, StatusCode::NOT_FOUND);
            withdrawal.rollback().await?;
        }
        assert_eq!(call("GET",&url,owner).await?, (StatusCode::OK,preview));
        for input in [json!({"repositoryId":"10"}), json!({"action":"github.pull_request.create"}), json!([]), Value::Null] {
            assert_eq!(automation_json_request(&case.app,"POST",&accept,owner,input).await?.0, StatusCode::BAD_REQUEST);
        }
        assert_eq!(call("GET",&base,owner).await?.1,json!([]));
        let (mut first, mut other) = tokio::try_join!(call("POST",&accept,owner),call("POST",&accept,owner))?;
        if first.0 != StatusCode::OK { std::mem::swap(&mut first,&mut other); }
        assert_eq!((first.0,other.0),(StatusCode::OK,StatusCode::NOT_FOUND));
        let bound: Uuid = serde_json::from_value(first.1["id"].clone())?;
        assert_eq!(call("GET",&offers,owner).await?, (StatusCode::OK,json!([])));
        let granted = first.1["grantedAt"].as_str().context("missing grant time")?;
        assert_eq!(call("GET",&base,owner).await?.1, json!([{
            "id":bound, "action":"github.repository.metadata.read", "appId":"11",
            "installationId":"12", "accountId":"13", "repositoryId":"9007199254740993",
            "grantedAt":granted
        }]));
        assert!(sql_one::<bool>(&case.pool,
            "select not r.enabled and a.status='paused' and o.connection_id=$2
             from support_automation_routes r join automations a on a.id=r.automation_id
             join automation_connection_offers o on o.automation_id=a.id where r.id=$1 and o.id=$3",
            &[&case.route_id,&bound,&id]).await?);
        assert_eq!(call("DELETE",&format!("{base}/{bound}"),owner).await?.0, StatusCode::OK);
        refused(&url,owner,StatusCode::NOT_FOUND).await?;
        refused(&format!("{base}/offers/{older}"),owner,StatusCode::NOT_FOUND).await?;
        assert_eq!(call("GET",&offers,owner).await?, (StatusCode::OK,json!([])));
        let outstanding = issue(false).await?;
        let outstanding_url = format!("{base}/offers/{outstanding}");
        assert_eq!(call("GET",&outstanding_url,owner).await?.0, StatusCode::OK);
        sql(&case.pool, "update support_automation_routes set retired_at=now() where id=$1", &[&case.route_id]).await?;
        refused(&outstanding_url,owner,StatusCode::NOT_FOUND).await?;
        assert_eq!(call("GET",&offers,owner).await?, (StatusCode::OK,json!([])));
        assert!(issue(false).await.is_err());
        assert_eq!(call("GET",&base,owner).await?.1,json!([]));
        assert_eq!(case.jobs().await?,0);
        Ok(())
    }).await
}

async fn accept_test_metadata_offer(
    case: &SupportAutomation,
    task: Uuid,
    repository: i64,
) -> anyhow::Result<Uuid> {
    let offer: Uuid = sql_one(
        &case.pool,
        "insert into automation_connection_offers
             (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
         select id,user_id,project_id,'github.repository.metadata.read',11,12,13,$3
           from automations where id=$1 and user_id=$2 returning id",
        &[&task, &case.owner_id, &repository],
    )
    .await?;
    let (status, receipt) = automation_json_request(
        &case.app,
        "POST",
        &format!("/automations/{task}/connections/offers/{offer}/accept"),
        &case.owner_token,
        json!({}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    Ok(serde_json::from_value(receipt["id"].clone())?)
}

#[tokio::test]
async fn automation_connections_proposal_permission_is_explicit_and_revocable() -> anyhow::Result<()>
{
    with_fixture("proposal-permission", async |case| {
        case.set_status("paused").await?;
        sql(
            &case.pool,
            "update support_automation_routes set enabled=false where id=$1",
            &[&case.route_id],
        )
        .await?;
        let owner = &case.owner_token;
        let base = format!("/automations/{}/connections", case.automation_id);
        let id = accept_test_metadata_offer(case, case.automation_id, 17).await?;
        let target = format!("{base}/{id}/proposal-permission");
        let body = json!({"action":"github.pull_request.propose"});
        let call = async |method: &str, path: &str, actor: &str| {
            automation_json_request(&case.app, method, path, actor, body.clone()).await
        };
        let metadata = call("GET", &base, owner).await?;
        assert_eq!(metadata.1[0]["action"], "github.repository.metadata.read");
        assert_eq!(
            call("GET", &target, owner).await?,
            (StatusCode::OK, json!({"state":"available"}))
        );
        for unexpected in [
            json!({}),
            json!({"action":"github.repository.metadata.read"}),
            json!({"action":"github.pull_request.propose","repositoryId":"18"}),
        ] {
            assert_eq!(
                automation_json_request(&case.app, "POST", &target, owner, unexpected)
                    .await?
                    .0,
                StatusCode::BAD_REQUEST
            );
        }
        let grant = async || call("POST", &target, owner).await;
        case.set_status("active").await?;
        assert_eq!(grant().await?.0, StatusCode::NOT_FOUND);
        case.set_status("paused").await?;
        sql(
            &case.pool,
            "update automations set locked_until=now()+interval '1 minute' where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert_eq!(grant().await?.0, StatusCode::NOT_FOUND);
        sql(
            &case.pool,
            "update automations set locked_until=null where id=$1",
            &[&case.automation_id],
        )
        .await?;

        let (mut first, mut other) = tokio::try_join!(grant(), grant())?;
        if first.0 != StatusCode::OK {
            std::mem::swap(&mut first, &mut other);
        }
        assert_eq!((first.0, other.0), (StatusCode::OK, StatusCode::NOT_FOUND));
        let permission: Uuid = serde_json::from_value(first.1["id"].clone())?;
        let granted = first.1["grantedAt"]
            .as_str()
            .context("missing proposal time")?;
        assert_eq!(
            first.1,
            json!({"state":"granted", "id":permission, "grantedAt":granted})
        );
        assert_eq!(call("GET", &target, owner).await?, first);
        let revoke = format!("{target}/{permission}");
        let runtime = Uuid::new_v4().to_string();
        let scoped = mint_scoped_token(
            &case.state.config,
            ScopedTokenRequest {
                audience: runtime.clone(),
                subject: case.owner_id.to_string(),
                project_id: case.project_id.to_string(),
                origin_id: None,
                runtime_id: Some(runtime),
                protocol: None,
                scopes: vec!["support.event".into()],
                lease_id: Some(Uuid::new_v4().to_string()),
                run_id: Some(Uuid::new_v4().to_string()),
                prefer_runtime: None,
                ttl_seconds: Some(300),
            },
        )
        .map_err(|error| controller_error("scoped proposal fixture", error))?;
        for (method, path) in [("GET", &target), ("POST", &target), ("DELETE", &revoke)] {
            for user in [&case.reporter_token, &case.operator_token] {
                assert_eq!(call(method, path, user).await?.0, StatusCode::NOT_FOUND);
            }
            for token in ["service-role-token", scoped.token.as_str()] {
                assert_eq!(call(method, path, token).await?.0, StatusCode::UNAUTHORIZED);
            }
        }
        case.set_status("active").await?;
        assert_eq!(
            call("DELETE", &format!("{target}/{id}"), owner).await?.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(call("GET", &target, owner).await?, first);
        let revoked = (StatusCode::OK, json!({"state":"revoked"}));
        assert_eq!(call("DELETE", &revoke, owner).await?, revoked);
        assert_eq!(
            call("DELETE", &revoke, owner).await?.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(call("GET", &target, owner).await?, revoked);
        case.set_status("paused").await?;
        assert_eq!(grant().await?.0, StatusCode::NOT_FOUND);
        assert_eq!(call("GET", &base, owner).await?, metadata);
        sql(
            &case.pool,
            "insert into conversation_participants (conversation_id,user_id,role,added_by)
             values ($1,$2,'member',$3)",
            &[&case.conversation_id, &case.operator_id, &case.owner_id],
        )
        .await?;
        assert_eq!(call("GET", &target, owner).await?.0, StatusCode::FORBIDDEN);
        assert_eq!(grant().await?.0, StatusCode::FORBIDDEN);
        assert_eq!(
            call("DELETE", &revoke, owner).await?.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn automation_connections_proposal_permission_stays_on_its_original_binding(
) -> anyhow::Result<()> {
    with_fixture("proposal-scope", async |case| {
        case.set_status("paused").await?;
        let project = Uuid::new_v4();
        sql(
            &case.pool,
            "insert into projects(id, org_id, name, owner_user_id, project_type, status)
             values ($1,$2,'another space',$3,'customer','active')",
            &[&project, &case.org_id, &case.owner_id],
        )
        .await?;
        let task: Uuid = sql_one(
            &case.pool,
            "insert into automations(project_id,user_id,name,schedule_kind,interval_hours,status)
             values ($1,$2,'another task','hourly',1,'paused') returning id",
            &[&project, &case.owner_id],
        )
        .await?;
        let base = format!("/automations/{task}/connections");
        let call = async |method: &str, path: &str| {
            automation_json_request(
                &case.app,
                method,
                path,
                &case.owner_token,
                json!({"action":"github.pull_request.propose"}),
            )
            .await
        };
        // A legacy metadata row has no receipt from the offer acceptance path.
        let legacy: Uuid = sql_one(
            &case.pool,
            "insert into automation_connections
               (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
             values ($1,$2,$3,'github.repository.metadata.read',11,12,13,18) returning id",
            &[&task, &case.owner_id, &project],
        )
        .await?;
        let unverified = format!("{base}/{legacy}/proposal-permission");
        assert_eq!(call("GET", &unverified).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(call("POST", &unverified).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(
            call("DELETE", &format!("{base}/{legacy}")).await?.0,
            StatusCode::OK
        );
        let id = accept_test_metadata_offer(case, task, 18).await?;
        let target = format!("{base}/{id}/proposal-permission");
        let wrong = format!(
            "/automations/{}/connections/{id}/proposal-permission",
            case.automation_id
        );
        assert_eq!(call("POST", &wrong).await?.0, StatusCode::NOT_FOUND);
        let (status, receipt) = call("POST", &target).await?;
        assert_eq!(status, StatusCode::OK);
        let permission: Uuid = serde_json::from_value(receipt["id"].clone())?;
        assert_eq!(
            call("DELETE", &format!("{base}/{id}")).await?.0,
            StatusCode::OK
        );
        let next = accept_test_metadata_offer(case, task, 19).await?;
        let current = format!("{base}/{next}/proposal-permission");
        assert_eq!(call("GET", &target).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(call("POST", &target).await?.0, StatusCode::NOT_FOUND);
        assert_eq!(
            call("GET", &current).await?,
            (StatusCode::OK, json!({"state":"available"}))
        );
        assert_eq!(call("POST", &current).await?.0, StatusCode::OK);
        assert_eq!(
            call("DELETE", &format!("{current}/{permission}")).await?.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(call("GET", &current).await?.1["state"], "granted");
        assert_eq!(case.jobs().await?, 0);
        cleanup_origin_project(&case.pool, &project).await?;
        Ok(())
    })
    .await
}

#[tokio::test]
async fn automation_connections_verified_offer_is_owner_bound_and_single_use() -> anyhow::Result<()>
{
    use crate::automations::offer::{issue, Selection};
    with_fixture("verified-offer", async |case| {
        with_fixture("different-owner", async |other| {
            let input = |project: Uuid| -> Selection {
                serde_json::from_value(json!({
                    "requestId":Uuid::new_v4(), "ownerId":case.owner_id,
                    "projectId":project, "automationId":case.automation_id,
                    "github":{"organization":"example","repository":"demo","appId":11,
                    "installationId":12,"accountId":13,"repositoryId":9007199254740993_i64}
                }))
                .unwrap()
            };
            let never = async |_: &crate::automation_github::GithubTarget| -> Result<(), ()> {
                panic!("unexpected provider request")
            };
            let verified = async |g: &crate::automation_github::GithubTarget| {
                assert_eq!(g.repository_id, 9007199254740993_i64);
                Ok(())
            };
            let selection = input(case.project_id);
            assert!(issue(&case.pool, &selection, never).await.is_err());
            case.set_status("paused").await?;
            sql(
                &case.pool,
                "update support_automation_routes set enabled=false where id=$1",
                &[&case.route_id],
            )
            .await?;
            assert!(issue(&case.pool, &input(other.project_id), never)
                .await
                .is_err());
            assert!(issue(&case.pool, &selection, async |_| Err(()))
                .await
                .is_err());
            // Different requests must serialize on the automation, even
            // when the primary key would allow both offers.
            let peer = input(case.project_id);
            let (one, two) = tokio::join!(
                issue(&case.pool, &selection, verified),
                issue(&case.pool, &peer, verified)
            );
            assert_ne!(one.is_ok(), two.is_ok(), "one verified offer must commit");
            let id = one.or(two).unwrap();
            let selection = if id == selection.request_id {
                selection
            } else {
                peer
            };
            assert_eq!(id, selection.request_id);
            assert!(issue(&case.pool, &selection, never).await.is_err());
            let base = format!("/automations/{}/connections", case.automation_id);
            let url = format!("{base}/offers/{id}");
            let call = async |method: &str, path: &str, token: &str| {
                automation_json_request(&case.app, method, path, token, json!({})).await
            };
            let owner = &case.owner_token;
            assert_eq!(
                call("GET", &url, &other.owner_token).await?.0,
                StatusCode::NOT_FOUND
            );
            assert_eq!(call("GET", &base, owner).await?.1, json!([]));
            let (status, preview) = call("GET", &url, owner).await?;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(preview["repositoryId"], "9007199254740993");
            assert_eq!(preview["action"], "github.repository.metadata.read");
            let accept = format!("{url}/accept");
            let (status, receipt) = call("POST", &accept, owner).await?;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(call("POST", &accept, owner).await?.0, StatusCode::NOT_FOUND);
            assert!(issue(&case.pool, &input(case.project_id), never)
                .await
                .is_err());
            let binding = receipt["id"].as_str().context("missing binding")?;
            assert_eq!(
                call("DELETE", &format!("{base}/{binding}"), owner).await?.0,
                StatusCode::OK
            );
            assert!(issue(&case.pool, &selection, never).await.is_err());
            assert_eq!(call("GET", &base, owner).await?.1, json!([]));
            assert_eq!(case.jobs().await?, 0);
            assert_eq!(other.jobs().await?, 0);
            Ok(())
        })
        .await
    })
    .await
}

#[tokio::test]
async fn automation_connections_verified_offer_rechecks_during_github_request() -> anyhow::Result<()>
{
    use crate::automations::offer::{issue, Selection};
    with_fixture("connection-recheck", async |case| {
        case.set_status("paused").await?;
        sql(
            &case.pool,
            "update support_automation_routes set enabled=false where id=$1",
            &[&case.route_id],
        )
        .await?;
        let selection: Selection = serde_json::from_value(json!({
            "requestId":Uuid::new_v4(), "ownerId":case.owner_id,
            "projectId":case.project_id, "automationId":case.automation_id,
            "github":{"organization":"example","repository":"demo","appId":11,
            "installationId":12,"accountId":13,"repositoryId":14}
        }))?;
        // A separate offer can be issued and withdrawn between our reads.
        // Its revocation wins even though the destination is unchanged.
        let mut concurrent = selection.clone();
        concurrent.request_id = Uuid::new_v4();
        assert!(issue(&case.pool, &selection, async |_| {
            let other = issue(&case.pool, &concurrent, async |_| Ok(())).await.unwrap();
            sql(&case.pool, "update automation_connection_offers set revoked_at=clock_timestamp() where id=$1", &[&other]).await.unwrap();
            Ok(())
        }).await.is_err());
        // Simulate a state transition while the provider is being read.
        // This would deadlock if the controller kept an automation lock.
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            issue(&case.pool, &selection, async |_| {
                case.set_status("active").await.unwrap();
                case.set_status("paused").await.unwrap();
                Ok(())
            }),
        )
        .await?;
        assert!(result.is_err());
        assert!(issue(&case.pool, &selection, async |_| {
            sql(
                &case.pool,
                "update support_automation_routes set retired_at=now() where id=$1",
                &[&case.route_id],
            )
            .await
            .unwrap();
            Ok(())
        })
        .await
        .is_err());
        assert!(issue(&case.pool, &selection, async |_| {
            panic!("retired destination must not contact GitHub")
        })
        .await
        .is_err());
        assert_eq!(
            sql_one::<i64>(
                &case.pool,
                "select count(*) from automation_connection_offers where automation_id=$1 and revoked_at is null",
                &[&case.automation_id]
            )
            .await?,
            0
        );
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}

async fn assignment_current(case: &SupportAutomation, value: &Value) -> anyhow::Result<bool> {
    use crate::automations::assignment::{check_completed_assignment, Assignment};
    let input: Assignment = serde_json::from_value(value.clone())?;
    Ok(check_completed_assignment(&case.pool, &input).await)
}

async fn isolate_destination(case: &SupportAutomation) -> anyhow::Result<()> {
    sql(
        &case.pool,
        "delete from project_memberships where project_id=$1 and user_id=$2",
        &[&case.project_id, &case.operator_id],
    )
    .await?;
    sql(
        &case.pool,
        "delete from org_memberships where org_id=$1 and user_id=$2",
        &[&case.org_id, &case.operator_id],
    )
    .await?;
    Ok(())
}

// Dispatch, lease, claim and complete through the controller. Only the workspace
// save is synthetic. Its lease is distinct from the runtime's generation lease.
async fn finish_support_assignment(
    case: &SupportAutomation,
    recurring: bool,
) -> anyhow::Result<Value> {
    isolate_destination(case).await?;
    case.set_all_sources(true).await?;
    let credential = case.pin_for_shared_steps().await?;
    if recurring {
        sql(
            &case.pool,
            "update automations set metadata=jsonb_build_object('supportSubscription',
                jsonb_build_object('schemaVersion',2,'credentialId',$2::uuid,'reporterId',$3::uuid,
                'routeId',$4::uuid,'requireSharedSteps',true,
                'enrolledAtMicros',(extract(epoch from clock_timestamp())*1000000)::bigint))
             where id=$1",
            &[
                &case.automation_id,
                &credential,
                &case.reporter_id,
                &case.route_id,
            ],
        )
        .await?;
    }
    let report = case.report_with_shared_steps().await?;
    finish_enrolled_report(case, credential, report).await
}

async fn finish_enrolled_report(
    case: &SupportAutomation,
    credential: Uuid,
    report: Uuid,
) -> anyhow::Result<Value> {
    use sha2::{Digest, Sha256};

    let enrollment: Value = sql_one(
        &case.pool,
        "select metadata->'supportSubscription' from automations where id=$1",
        &[&case.automation_id],
    )
    .await?;
    sql(
        &case.pool,
        "update bug_reports set labels='[\"triage\",\"other\"]'::jsonb where id=$1",
        &[&report],
    )
    .await?;
    tokio::try_join!(case.tick(), case.tick())?;
    let worker = lease_subscription_job(case, credential).await?;
    let job = &worker.lease["jobs"][0];
    let token = job["controller_token"]
        .as_str()
        .context("missing event token")?;
    let claim = format!("/support/automation-events/{}/claim", worker.event);
    let (status, receipt) =
        automation_json_request(&case.app, "POST", &claim, token, json!({})).await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["claimed"], true);
    let claimed: chrono::DateTime<chrono::Utc> = sql_one(
        &case.pool,
        "select claimed_version from support_automation_events where id=$1",
        &[&worker.event],
    )
    .await?;
    let checkpoint = hex::encode(Sha256::digest(serde_json::to_vec(&json!([
        worker.event,
        "submitted",
        "investigate",
        receipt["activityAt"],
        SHARED_STEPS
    ]))?));

    let origin: Uuid = sql_one(
        &case.pool,
        "insert into workspace_origins(project_id,mode,endpoint)
         values ($1,'hosted','https://origin.invalid') returning id",
        &[&case.project_id],
    )
    .await?;
    let lease: Uuid = sql_one(&case.pool,
        "insert into workspace_leases(project_id,user_id,runtime_id,status,expires_at,released_at,metadata)
         values ($1,$2,$3,'released',now()+interval '1 minute',now(),$4) returning id",
        &[&case.project_id, &case.owner_id, &worker.runtime,
          &json!({"source":"runtime-agent","runtimeId":worker.runtime,"jobId":worker.job,"runId":job["run_id"]})]).await?;
    sql(&case.pool,
        "insert into origin_access_grants(jti,project_id,origin_id,user_id,lease_id,scopes,token_type,issued_at,expires_at)
         select gen_random_uuid(),project_id,$2,user_id,id,array['fs.write'],'http',acquired_at,expires_at
         from workspace_leases where id=$1",&[&lease,&origin]).await?;
    let input = json!({
        "eventId":worker.event, "reportId":report, "routeId":case.route_id,
        "reporterId":case.reporter_id, "ownerId":case.owner_id, "automationId":case.automation_id,
        "credentialId":credential, "runtimeId":worker.runtime,
        "binding":{"projectId":case.project_id, "conversationId":case.conversation_id,
                   "runId":job["run_id"], "jobId":worker.job, "leaseId":lease, "originId":origin},
        "activityAt":receipt["activityAt"], "claimedVersion":claimed, "checkpoint":checkpoint,
        "enrollment":enrollment, "privateBase":"a".repeat(40), "savedRevision":"b".repeat(40),
        "proposalPath":"changes/proposal.json"
    });
    assert!(
        !assignment_current(case, &input).await?,
        "job is still leased"
    );
    let save = json!({"kind":"origin/apply","metadata":{
        "originId":origin, "leaseId":lease, "paths":[input["proposalPath"]],
        "gitSyncStatus":"synced", "gitSyncAttempted":true, "gitSyncError":null,
        "recoveryRef":null, "conflictedPaths":[], "rejectedPaths":[],
        "gitBaseRev":input["privateBase"], "gitRev":input["savedRevision"]
    }});
    let (status, body) = automation_json_request(
        &case.app,
        "POST",
        "/agent/complete",
        &worker.machine,
        json!({"job_id":worker.job,"outcome":"succeeded","artifacts":[save]}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(assignment_current(case, &input).await?);
    // Observing a finished case cannot revive the old worker's lease.
    assert_eq!(
        automation_json_request(&case.app, "POST", &claim, token, json!({}))
            .await?
            .0,
        StatusCode::UNAUTHORIZED
    );
    Ok(input)
}

#[tokio::test]
async fn completed_assignment_fails_closed_during_withdrawal_and_after_a_reply(
) -> anyhow::Result<()> {
    with_fixture("support-assignment", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let report: Uuid = serde_json::from_value(input["reportId"].clone())?;
        let credential: Uuid = serde_json::from_value(input["credentialId"].clone())?;
        for (statement, id) in [
            (
                "update bug_reports set customer_last_message_at=now() where id=$1",
                report,
            ),
            (
                "update user_credentials set revoked_at=now() where id=$1",
                credential,
            ),
            (
                "update support_automation_routes set enabled=false where id=$1",
                case.route_id,
            ),
        ] {
            let mut connection = case.pool.get().await?;
            let edit = connection.transaction().await?;
            assert_eq!(edit.execute(statement, &[&id]).await?, 1);
            let current = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                assignment_current(case, &input),
            )
            .await??;
            assert!(!current, "{statement}");
            assert!(!single_current(case, &single_submission(&input)).await?);
            edit.rollback().await?;
        }
        assert!(assignment_current(case, &input).await?);
        assert_eq!(
            case.follow_up(report, Uuid::new_v4()).await?.0,
            StatusCode::CREATED
        );
        assert!(!assignment_current(case, &input).await?);
        assert!(!single_current(case, &single_submission(&input)).await?);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_assignment_requires_the_exact_private_subscription_and_save(
) -> anyhow::Result<()> {
    with_fixture("support-assignment-recurring", async |case| {
        let input = finish_support_assignment(case, true).await?;
        use sha2::{Digest, Sha256};
        let mut one = single_submission(&input);
        one["oneSubmissionSha256"] = json!(hex::encode(Sha256::digest(SHARED_STEPS)));
        assert!(!single_current(case, &one).await?);
        let job: Uuid = serde_json::from_value(input["binding"]["jobId"].clone())?;
        let credential: Uuid = serde_json::from_value(input["credentialId"].clone())?;
        for field in [
            "projectId",
            "conversationId",
            "runId",
            "jobId",
            "leaseId",
            "originId",
        ] {
            let mut crossed = input.clone();
            crossed["binding"][field] = json!(Uuid::new_v4());
            assert!(!assignment_current(case, &crossed).await?, "{field}");
        }
        for (field, wrong) in [
            ("checkpoint", json!("c".repeat(64))),
            ("claimedVersion", json!("2020-01-01T00:00:00Z")),
            ("savedRevision", json!("d".repeat(40))),
            ("proposalPath", json!("changes/different.json")),
        ] {
            let mut changed = input.clone();
            changed[field] = wrong;
            assert!(!assignment_current(case, &changed).await?, "{field}");
        }
        let lease: Uuid = serde_json::from_value(input["binding"]["leaseId"].clone())?;
        let acquired: chrono::DateTime<chrono::Utc> = sql_one(
            &case.pool,"select acquired_at from workspace_leases where id=$1",&[&lease]).await?;
        // Commit each change to distinguish evidence failures from a busy lock.
        sql(&case.pool,"update workspace_leases set acquired_at=acquired_at-interval '1 day' where id=$1",&[&lease]).await?;
        assert!(!assignment_current(case,&input).await?);
        sql(&case.pool,"update workspace_leases set acquired_at=$2, expires_at=released_at-interval '1 second' where id=$1",&[&lease,&acquired]).await?;
        assert!(!assignment_current(case,&input).await?);
        sql(&case.pool,"update workspace_leases set expires_at=released_at+interval '1 minute' where id=$1",&[&lease]).await?;
        assert!(assignment_current(case,&input).await?);
        sql(&case.pool,"update origin_access_grants set scopes=array['fs.read'] where lease_id=$1",&[&lease]).await?;
        assert!(!assignment_current(case,&input).await?);
        sql(&case.pool,"update origin_access_grants set scopes=array['fs.write'] where lease_id=$1",&[&lease]).await?;
        assert!(assignment_current(case,&input).await?);
        let artifacts: Value = sql_one(
            &case.pool,
            "select artifacts from agent_jobs where id=$1",
            &[&job],
        )
        .await?;
        let mut wrong = artifacts.clone();
        wrong[0]["metadata"]["gitSyncStatus"] = json!("failed");
        for bad in [wrong, json!([artifacts[0], artifacts[0]])] {
            sql(
                &case.pool,
                "update agent_jobs set artifacts=$2 where id=$1",
                &[&job, &bad],
            )
            .await?;
            assert!(!assignment_current(case, &input).await?);
        }
        sql(
            &case.pool,
            "update agent_jobs set artifacts=$2 where id=$1",
            &[&job, &artifacts],
        )
        .await?;
        assert!(assignment_current(case, &input).await?);
        sql(
            &case.pool,
            "insert into org_memberships(org_id,user_id,role) values($1,$2,'builder')",
            &[&case.org_id, &case.operator_id],
        )
        .await?;
        assert!(!assignment_current(case, &input).await?);
        sql(
            &case.pool,
            "delete from org_memberships where org_id=$1 and user_id=$2",
            &[&case.org_id, &case.operator_id],
        )
        .await?;
        assert!(assignment_current(case, &input).await?);
        sql(
            &case.pool,
            "update runs set metadata=metadata || '{\"managedAiUsed\":true}'::jsonb
            where id=(select run_id from agent_jobs where id=$1)",
            &[&job],
        )
        .await?;
        assert!(!assignment_current(case, &input).await?);
        sql(
            &case.pool,
            "update runs set metadata=metadata || '{\"managedAiUsed\":false}'::jsonb
            where id=(select run_id from agent_jobs where id=$1)",
            &[&job],
        )
        .await?;
        assert!(assignment_current(case, &input).await?);
        sql(
            &case.pool,
            "update user_credentials set revoked_at=now() where id=$1",
            &[&credential],
        )
        .await?;
        assert!(!assignment_current(case, &input).await?);
        Ok(())
    })
    .await
}

// The handoff has the original approved selection and an independent
// controller run result, but no direct access to the claim or runtime.
fn single_submission(input: &Value) -> Value {
    let mut request = input.clone();
    let fields = request.as_object_mut().unwrap();
    fields.remove("eventId");
    fields.remove("claimedVersion");
    fields.remove("activityAt");
    fields.remove("runtimeId");
    let enrollment = fields.remove("enrollment").unwrap();
    fields.insert(
        "oneSubmissionSha256".into(),
        enrollment["oneSubmissionSha256"].clone(),
    );
    request
}

async fn single_current(case: &SupportAutomation, request: &Value) -> anyhow::Result<bool> {
    use crate::automations::assignment::{check_single_submission, SingleSubmission};
    let selection: SingleSubmission = serde_json::from_value(request.clone())?;
    Ok(check_single_submission(&case.pool, &selection).await)
}

async fn pause_state(case: &SupportAutomation) -> anyhow::Result<Value> {
    sql_one(
        &case.pool,
        "select jsonb_build_array(to_jsonb(a)-'status'-'updated_at',to_jsonb(r))
           from automations a join support_automation_routes r on r.automation_id=a.id
          where a.id=$1 and r.id=$2",
        &[&case.automation_id, &case.route_id],
    )
    .await
}

#[tokio::test]
async fn completed_assignment_pause_commits_once_and_respects_resume() -> anyhow::Result<()> {
    use crate::automations::assignment::{check_paused_submission, SingleSubmission};
    with_fixture("support-pause", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = single_submission(&input);
        let selection: SingleSubmission = serde_json::from_value(request.clone())?;
        let before = pause_state(case).await?;
        // The real dispatch, lease, claim and completion leave this revision intact.
        let fresh: bool = sql_one(
            &case.pool,
            "select updated_at=last_run_at and locked_until is null and next_run_at is null
               from automations where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(fresh);
        assert!(single_current(case, &request).await?);
        let (first, second) = tokio::join!(
            pause_single_submission(&case.pool, &selection),
            pause_single_submission(&case.pool, &selection)
        );
        assert_ne!(first, second, "exactly one pause must commit");
        assert!(check_paused_submission(&case.pool, &selection).await);
        assert!(!pause_single_submission(&case.pool, &selection).await);
        assert!(!single_current(case, &request).await?);
        assert!(pause_state(case).await? == before);
        assert_eq!(case.jobs().await?, 1);

        case.set_status("active").await?;
        let edited: bool = sql_one(
            &case.pool,
            "select updated_at > last_run_at from automations where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(edited);
        assert!(single_current(case, &request).await?);
        assert!(!pause_single_submission(&case.pool, &selection).await);
        assert!(single_current(case, &request).await?);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_assignment_pause_rejects_mismatch_withdrawal_and_reply() -> anyhow::Result<()> {
    with_fixture("support-pause-guards", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = single_submission(&input);
        let selection = serde_json::from_value(request.clone())?;
        let report: Uuid = serde_json::from_value(input["reportId"].clone())?;
        for key in [
            "automationId",
            "routeId",
            "ownerId",
            "reportId",
            "credentialId",
        ] {
            let mut other = request.clone();
            other[key] = json!(Uuid::new_v4());
            assert!(!pause_single_submission(&case.pool, &serde_json::from_value(other)?).await);
        }
        let mut other = request.clone();
        other["oneSubmissionSha256"] = json!("9".repeat(64));
        assert!(!pause_single_submission(&case.pool, &serde_json::from_value(other)?).await);
        let mut connection = case.pool.get().await?;
        let edit = connection.transaction().await?;
        assert_eq!(
            edit.execute(
                "update support_automation_routes set enabled=false where id=$1",
                &[&case.route_id],
            )
            .await?,
            1
        );
        assert!(!pause_single_submission(&case.pool, &selection).await);
        edit.rollback().await?;
        assert!(single_current(case, &request).await?);
        assert_eq!(
            case.follow_up(report, Uuid::new_v4()).await?.0,
            StatusCode::CREATED
        );
        assert!(!pause_single_submission(&case.pool, &selection).await);
        let active: bool = sql_one(
            &case.pool,
            "select status='active' from automations where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(active);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_assignment_pause_preserves_a_scheduler_lock() -> anyhow::Result<()> {
    with_fixture("support-pause-lock", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = single_submission(&input);
        let selection = serde_json::from_value(request.clone())?;
        // Keep the revision equal so this specifically tests the lock guard.
        sql(
            &case.pool,
            "update automations set locked_until=now()+interval '1 minute',last_run_at=now()
              where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(single_current(case, &request).await?);
        let before = pause_state(case).await?;
        assert!(!pause_single_submission(&case.pool, &selection).await);
        assert!(single_current(case, &request).await?);
        assert!(pause_state(case).await? == before);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn completed_assignment_pause_rejects_recurring_enrollment() -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    with_fixture("support-pause-recurring", async |case| {
        let input = finish_support_assignment(case, true).await?;
        let mut request = single_submission(&input);
        request["oneSubmissionSha256"] = json!(hex::encode(Sha256::digest(SHARED_STEPS)));
        let selection = serde_json::from_value(request)?;
        assert!(!pause_single_submission(&case.pool, &selection).await);
        assert!(assignment_current(case, &input).await?);
        Ok(())
    })
    .await
}

fn save_lookup(input: &Value) -> Value {
    let mut request = single_submission(input);
    let binding = request["binding"].as_object_mut().unwrap();
    binding.remove("leaseId");
    binding.remove("originId");
    request
}

async fn save_pair(
    case: &SupportAutomation,
    request: &Value,
) -> anyhow::Result<Option<(Uuid, Uuid)>> {
    use crate::automations::assignment::resolve_save;
    Ok(resolve_save(&case.pool, serde_json::from_value(request.clone())?).await)
}

#[tokio::test]
async fn completed_assignment_save_resolves_the_writer_only_after_validating_the_case(
) -> anyhow::Result<()> {
    with_fixture("support-save", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = save_lookup(&input);
        let expected = Some((
            serde_json::from_value(input["binding"]["leaseId"].clone())?,
            serde_json::from_value(input["binding"]["originId"].clone())?,
        ));
        let before = pause_state(case).await?;
        assert_eq!(save_pair(case, &request).await?, expected);
        assert_eq!(before, pause_state(case).await?);
        assert!(single_current(case, &single_submission(&input)).await?);
        for field in ["leaseId", "originId", "runtimeId"] {
            let mut other = request.clone();
            other["binding"][field] = json!(Uuid::new_v4());
            assert!(save_pair(case, &other).await.is_err());
        }
        for field in [
            "reportId",
            "ownerId",
            "credentialId",
            "routeId",
            "reporterId",
            "automationId",
        ] {
            let mut other = request.clone();
            other[field] = json!(Uuid::new_v4());
            assert_eq!(save_pair(case, &other).await?, None, "{field}");
        }
        for field in ["projectId", "conversationId", "runId", "jobId"] {
            let mut other = request.clone();
            other["binding"][field] = json!(Uuid::new_v4());
            assert_eq!(save_pair(case, &other).await?, None, "{field}");
        }
        for (field, n) in [
            ("privateBase", 40),
            ("savedRevision", 40),
            ("checkpoint", 64),
            ("oneSubmissionSha256", 64),
        ] {
            let mut other = request.clone();
            other[field] = json!("c".repeat(n));
            assert_eq!(save_pair(case, &other).await?, None, "{field}");
        }
        let selection = serde_json::from_value(single_submission(&input))?;
        assert!(pause_single_submission(&case.pool, &selection).await);
        assert_eq!(save_pair(case, &request).await?, expected);
        assert!(!single_current(case, &single_submission(&input)).await?);
        let report = serde_json::from_value(input["reportId"].clone())?;
        assert_eq!(
            case.follow_up(report, Uuid::new_v4()).await?.0,
            StatusCode::CREATED
        );
        assert_eq!(save_pair(case, &request).await?, None);
        Ok(())
    })
    .await
}

#[tokio::test]
async fn desktop_refresh_finishes_before_the_only_support_save() -> anyhow::Result<()> {
    with_fixture("support-desktop-refresh", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = save_lookup(&input);
        let lease: Uuid = serde_json::from_value(input["binding"]["leaseId"].clone())?;
        let event: Uuid = serde_json::from_value(input["eventId"].clone())?;
        let expected = save_pair(case, &request).await?.context("missing save")?;
        assert_eq!(expected.0, lease);

        // Desktop can sync parked changes with a write grant before the worker
        // claims its event. This lease has the same job, runtime, run and origin.
        let refresh: Uuid = sql_one(&case.pool,
            "insert into workspace_leases(project_id,user_id,runtime_id,status,acquired_at,expires_at,released_at,metadata)
             select w.project_id,w.user_id,w.runtime_id,w.status,j.leased_at,w.expires_at,e.claimed_at-interval '1 microsecond',w.metadata
               from workspace_leases w, support_automation_events e join agent_jobs j on j.id=e.job_id
              where w.id=$1 and e.id=$2 and j.leased_at<e.claimed_at returning id",
            &[&lease,&event]).await?;
        sql(&case.pool,
            "insert into origin_access_grants(jti,project_id,origin_id,user_id,lease_id,scopes,token_type,issued_at,expires_at)
             select gen_random_uuid(),project_id,$2,user_id,id,array['fs.write'],'http',acquired_at,expires_at
               from workspace_leases where id=$1",&[&refresh,&expected.1]).await?;
        assert_eq!(save_pair(case, &request).await?, Some(expected));
        assert!(single_current(case, &single_submission(&input)).await?);

        // A lease still live at claim is ambiguous, including at the boundary.
        sql(&case.pool,
            "update workspace_leases set released_at=(select claimed_at from support_automation_events where id=$2)
             where id=$1",&[&refresh,&event]).await?;
        assert_eq!(save_pair(case, &request).await?, None);
        assert!(!single_current(case, &single_submission(&input)).await?);
        sql(&case.pool,
            "update workspace_leases set released_at=(select claimed_at + interval '1 microsecond' from support_automation_events where id=$2)
             where id=$1",&[&refresh,&event]).await?;
        assert_eq!(save_pair(case, &request).await?, None);
        assert!(!single_current(case, &single_submission(&input)).await?);

        // Neither the resolver nor the direct verifier can accept an early
        // lease as the proposal, even if it matches the supplied artifact.
        sql(&case.pool,"delete from origin_access_grants where lease_id=$1",&[&refresh]).await?;
        sql(&case.pool,
            "update workspace_leases set acquired_at=(select j.leased_at from agent_jobs j
             join support_automation_events e on e.job_id=j.id where e.id=$2) where id=$1",
            &[&lease,&event]).await?;
        assert_eq!(save_pair(case, &request).await?, None);
        assert!(!single_current(case, &single_submission(&input)).await?);
        Ok(())
    }).await
}

#[tokio::test]
async fn completed_assignment_save_requires_one_released_writer_even_if_the_artifact_names_one(
) -> anyhow::Result<()> {
    with_fixture("support-save-ambiguity", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = save_lookup(&input);
        let lease: Uuid = serde_json::from_value(input["binding"]["leaseId"].clone())?;
        let grant = "insert into origin_access_grants(jti,project_id,origin_id,user_id,lease_id,scopes,token_type,issued_at,expires_at)
            select gen_random_uuid(),project_id,origin_id,user_id,$2,scopes,token_type,issued_at,expires_at
            from origin_access_grants where lease_id=$1 limit 1";
        // Renewing access for one writer does not create another possible save.
        sql(&case.pool,grant,&[&lease,&lease]).await?;
        assert!(save_pair(case,&request).await?.is_some());
        let other: Uuid = sql_one(&case.pool,
            "insert into workspace_leases(project_id,user_id,runtime_id,status,acquired_at,expires_at,released_at,metadata)
             select project_id,user_id,runtime_id,status,acquired_at,expires_at,released_at,metadata
             from workspace_leases where id=$1 returning id",&[&lease]).await?;
        // A release alone cannot establish that the controller allowed a write.
        assert!(save_pair(case,&request).await?.is_some());
        sql(&case.pool,grant,&[&lease,&other]).await?;
        assert_eq!(save_pair(case,&request).await?, None);
        assert!(!single_current(case, &single_submission(&input)).await?);
        let selection = serde_json::from_value(single_submission(&input))?;
        assert!(!pause_single_submission(&case.pool, &selection).await);
        sql(&case.pool,"update workspace_leases set acquired_at=acquired_at-interval '1 day' where id=$1",&[&other]).await?;
        assert!(save_pair(case,&request).await?.is_some());
        sql(&case.pool,"update origin_access_grants set scopes=array['fs.read'] where lease_id=$1",&[&lease]).await?;
        assert_eq!(save_pair(case,&request).await?, None);
        Ok(())
    }).await
}

#[tokio::test]
async fn completed_assignment_uses_the_stored_claim_for_one_submission() -> anyhow::Result<()> {
    with_fixture("support-one-submission", async |case| {
        let input = finish_support_assignment(case, false).await?;
        let request = single_submission(&input);
        assert!(single_current(case, &request).await?);
        for key in [
            "reportId",
            "routeId",
            "reporterId",
            "ownerId",
            "automationId",
            "credentialId",
        ] {
            let mut other = request.clone();
            other[key] = json!(Uuid::new_v4());
            assert!(!single_current(case, &other).await?, "{key}");
        }
        for key in [
            "projectId",
            "conversationId",
            "runId",
            "jobId",
            "originId",
            "leaseId",
        ] {
            let mut other = request.clone();
            other["binding"][key] = json!(Uuid::new_v4());
            assert!(!single_current(case, &other).await?, "{key}");
        }
        for (key, wrong) in [
            ("oneSubmissionSha256", "9".repeat(64)),
            ("checkpoint", "8".repeat(64)),
            ("privateBase", "7".repeat(40)),
            ("savedRevision", "6".repeat(40)),
            ("proposalPath", "another.json".to_string()),
        ] {
            let mut other = request.clone();
            other[key] = json!(wrong);
            assert!(!single_current(case, &other).await?, "{key}");
        }
        for field in [
            "claimedVersion",
            "activityAt",
            "runtimeId",
            "eventId",
            "enrollment",
        ] {
            let mut injected = request.clone();
            injected[field] = input[field].clone();
            assert!(single_current(case, &injected).await.is_err(), "{field}");
        }
        let event: Uuid = serde_json::from_value(input["eventId"].clone())?;
        let mut connection = case.pool.get().await?;
        let edit = connection.transaction().await?;
        edit.query_one(
            "select id from support_automation_events where id=$1 for update",
            &[&event],
        )
        .await?;
        assert!(!single_current(case, &request).await?);
        edit.rollback().await?;
        assert!(single_current(case, &request).await?);
        sql(
            &case.pool,
            "update automations set status='paused' where id=$1",
            &[&case.automation_id],
        )
        .await?;
        assert!(!single_current(case, &request).await?);
        Ok(())
    })
    .await
}

fn merge_input(assignment: &Value) -> Value {
    json!({"submission":single_submission(assignment),"repository":"example/widgets",
           "number":42,"head":"e".repeat(40),"mergeCommit":"f".repeat(40)})
}

async fn merge_observation(
    case: &SupportAutomation,
    input: &Value,
    record: bool,
) -> anyhow::Result<Option<String>> {
    use crate::automations::assignment::delivery::{check_delivery, record_merge, MergedChange};
    let change: MergedChange = serde_json::from_value(input.clone())?;
    if record {
        record_merge(&case.pool, &change).await
    } else {
        check_delivery(&case.pool, &change).await
    }
}

#[tokio::test]
async fn completed_assignment_waits_for_delivery_once_and_stops_on_reply() -> anyhow::Result<()> {
    with_fixture("support-delivery", verify_pending_delivery).await
}

async fn verify_pending_delivery(case: &SupportAutomation) -> anyhow::Result<()> {
    let assignment = finish_support_assignment(case, false).await?;
    let report: Uuid = serde_json::from_value(assignment["reportId"].clone())?;
    let merge = merge_input(&assignment);
    use crate::automations::assignment::{check_paused_submission, SingleSubmission};
    let request: SingleSubmission = serde_json::from_value(merge["submission"].clone())?;
    assert!(!check_paused_submission(&case.pool, &request).await);
    assert!(merge_observation(case, &merge, true).await?.is_none());
    assert!(merge_observation(case, &merge, false).await?.is_none());
    case.set_status("paused").await?;
    assert!(check_paused_submission(&case.pool, &request).await);
    assert!(!single_current(case, &merge["submission"]).await?);
    for (key, value) in [
        ("repository", json!("example/../bad")),
        ("number", json!(0)),
        ("number", json!(9_007_199_254_740_992_u64)),
        ("head", json!("0".repeat(40))),
        ("head", json!("F".repeat(40))),
        ("mergeCommit", merge["head"].clone()),
    ] {
        let mut malformed = merge.clone();
        malformed[key] = value;
        assert!(
            merge_observation(case, &malformed, true).await?.is_none(),
            "{key}"
        );
    }
    let mut bad = merge.clone();
    bad["submission"]["checkpoint"] = json!("0".repeat(64));
    assert!(merge_observation(case, &bad, true).await?.is_none());
    let mut conn = case.pool.get().await?;
    let reply = conn.transaction().await?;
    reply
        .query_one(
            "select id from bug_reports where id=$1 for update",
            &[&report],
        )
        .await?;
    assert!(merge_observation(case, &merge, true).await?.is_none());
    assert!(!check_paused_submission(&case.pool, &request).await);
    reply.rollback().await?;
    drop(conn);
    // SKIP LOCKED denies the competing writer. A concurrent commit can also
    // force the serializable transaction to abort. Never retry either write.
    let (one, two) = tokio::join!(
        merge_observation(case, &merge, true),
        merge_observation(case, &merge, true)
    );
    let result = |observation: anyhow::Result<Option<String>>| match observation {
        Err(e)
            if e.downcast_ref::<tokio_postgres::Error>()
                .and_then(|e| e.code())
                == Some(&tokio_postgres::error::SqlState::T_R_SERIALIZATION_FAILURE) =>
        {
            Ok(None)
        }
        other => other,
    };
    let (one, two) = (result(one)?, result(two)?);
    assert_ne!(one.is_some(), two.is_some());
    let version = one.or(two).expect("one link");
    assert!(!check_paused_submission(&case.pool, &request).await);
    assert_eq!(version.len(), 27);
    let same = merge_observation(case, &merge, false).await?;
    assert_eq!(same.as_ref(), Some(&version));
    let linked: bool = sql_one(&case.pool,
            "select b.status='open' and b.assignee is null and b.updated_at=d.linked_version
                and b.github_issue_url='https://github.com/example/widgets/pull/42'
                and b.labels->>0='triage' and b.labels->>1='other' and b.labels ? 'autofix:pending-release' and b.labels ? 'autofix:pr'
                and b.labels ? ('autofix:head:'||repeat('e',40)) and not (b.labels ? 'autofix:claimed')
                and (select count(*)=1 from agent_jobs where project_id=$2)
                and (select count(*)=1 from runs where project_id=$2)
                and (select count(*)=1 from support_automation_events where report_id=$1)
             from bug_reports b join support_automation_events e on e.report_id=b.id
             join support_automation_deliveries d on d.submission_id=e.id where b.id=$1",
            &[&report, &case.project_id]).await?;
    assert!(linked);
    let progress = async |stage: &str| -> anyhow::Result<()> {
        let (response, body) = automation_json_request(
            &case.app,
            "GET",
            &format!("/support/reports/{report}"),
            &case.reporter_token,
            Value::Null,
        )
        .await?;
        assert_eq!(response, StatusCode::OK);
        assert_eq!(body["automationProgress"], json!({"stage":stage}));
        assert!(body.get("githubIssueUrl").is_none() && body.get("labels").is_none());
        Ok(())
    };
    progress("awaitingRelease").await?;
    let restricted: bool = sql_one(&case.pool, "select relrowsecurity and not exists(
             select from pg_roles where rolname in ('anon','authenticated','service_role')
             and has_table_privilege(rolname,'public.support_automation_deliveries','SELECT,INSERT,UPDATE,DELETE'))
             from pg_class where oid='public.support_automation_deliveries'::regclass",&[]).await?;
    assert!(restricted);
    assert!(merge_observation(case, &merge, true).await?.is_none());
    for (key, value) in [
        ("head", json!("1".repeat(40))),
        ("mergeCommit", json!("2".repeat(40))),
        ("number", json!(43)),
        ("repository", json!("elsewhere/widgets")),
    ] {
        let mut other = merge.clone();
        other[key] = value;
        assert!(
            merge_observation(case, &other, false).await?.is_none(),
            "{key}"
        );
        assert!(
            merge_observation(case, &other, true).await?.is_none(),
            "{key}"
        );
    }
    // A delivery can outlive the controller's short-lived grant history.
    sql(
        &case.pool,
        "delete from origin_access_grants where project_id=$1",
        &[&case.project_id],
    )
    .await?;
    assert_eq!(merge_observation(case, &merge, false).await?, same);
    sql(
        &case.pool,
        "update support_automation_routes set enabled=false where id=$1",
        &[&case.route_id],
    )
    .await?;
    assert!(merge_observation(case, &merge, false).await?.is_none());
    sql(
        &case.pool,
        "update support_automation_routes set enabled=true where id=$1",
        &[&case.route_id],
    )
    .await?;
    assert_eq!(merge_observation(case, &merge, false).await?, same);
    assert_eq!(
        case.follow_up(report, Uuid::new_v4()).await?.0,
        StatusCode::CREATED
    );
    progress("received").await?;
    assert!(!check_paused_submission(&case.pool, &request).await);
    assert_eq!(case.jobs().await?, 1);
    let actionable: bool = sql_one(
        &case.pool,
        "select count(*)=1 from support_automation_events e join bug_reports b on b.id=e.report_id
             where b.id=$1 and b.status='open' and e.kind='follow_up' and e.run_id is null
               and e.activity_at=b.customer_last_message_at",
        &[&report],
    )
    .await?;
    assert!(actionable);
    assert!(merge_observation(case, &merge, false).await?.is_none());
    assert!(merge_observation(case, &merge, true).await?.is_none());
    Ok(())
}

#[tokio::test]
async fn completed_assignment_preserves_the_claim_on_a_failed_link() -> anyhow::Result<()> {
    with_fixture("support-link-rollback", verify_failed_link).await
}

async fn verify_failed_link(case: &SupportAutomation) -> anyhow::Result<()> {
    let assignment = finish_support_assignment(case, false).await?;
    let event: Uuid = serde_json::from_value(assignment["eventId"].clone())?;
    let merge = merge_input(&assignment);
    case.set_status("paused").await?;
    sql(
        &case.pool,
        "insert into support_automation_deliveries(submission_id,proof,linked_version)
             values($1,decode(repeat('00',32),'hex'),now())",
        &[&event],
    )
    .await?;
    assert!(merge_observation(case, &merge, true).await?.is_none());
    let intact: bool = sql_one(&case.pool,
            "select b.assignee='autofix' and b.github_issue_url is null and b.updated_at=e.claimed_version
                    and b.labels ? 'autofix:claimed' from bug_reports b join support_automation_events e
                    on b.id=e.report_id where e.id=$1",&[&event]).await?;
    assert!(intact);
    sql(
        &case.pool,
        "delete from support_automation_deliveries where submission_id=$1",
        &[&event],
    )
    .await?;
    sql(
        &case.pool,
        "delete from origin_access_grants where project_id=$1",
        &[&case.project_id],
    )
    .await?;
    assert!(merge_observation(case, &merge, true).await?.is_none());
    Ok(())
}

#[path = "support_destination_tests.rs"]
mod destination;
#[path = "support_proposal_tests.rs"]
mod proposal;

#[cfg(unix)]
#[tokio::test]
async fn invitation_is_private_optional_and_never_arms_the_route() -> anyhow::Result<()> {
    use crate::bug_reports::InvitationSocket;
    with_fixture("support-invitation", async |case| {
        let root = tempfile::tempdir()?;
        let path = root.path().join("bridge.sock");
        let app = case
            .app
            .clone()
            .layer(axum::Extension(InvitationSocket(path.clone().into())));
        let source = case.source_space().await?;
        let availability = async |app: &axum::Router,
                                  id: Uuid,
                                  token: &str,
                                  project: Option<Uuid>|
               -> anyhow::Result<Value> {
            let mut url = format!("/support/automation-availability?expectedUserId={id}");
            if let Some(project) = project {
                url.push_str(&format!("&projectId={project}"));
            }
            let (status, body) =
                automation_json_request(app, "GET", &url, token, Value::Null).await?;
            assert_eq!(status, StatusCode::OK);
            Ok(body)
        };
        let reporter = async |project| {
            availability(&app, case.reporter_id, &case.reporter_token, project).await
        };
        let unavailable = json!({"available": false});
        let invited = json!({"available": false, "invitationAvailable": true});
        case.set_status("paused").await?;
        sql(
            &case.pool,
            "update support_automation_routes set enabled=false where id=$1",
            &[&case.route_id],
        )
        .await?;
        let credential = case.pin_for_shared_steps().await?;
        assert_eq!(reporter(None).await?, unavailable);
        std::fs::write(&path, b"inert")?;
        assert_eq!(reporter(None).await?, unavailable);
        std::fs::remove_file(&path)?;
        let _socket = std::os::unix::net::UnixListener::bind(&path)?;
        assert_eq!(
            availability(&case.app, case.reporter_id, &case.reporter_token, None).await?,
            unavailable
        );
        assert_eq!(reporter(None).await?, invited);
        assert_eq!(reporter(Some(source)).await?, unavailable);
        case.set_all_sources(true).await?;
        assert_eq!(reporter(Some(source)).await?, invited);
        assert_eq!(reporter(Some(case.project_id)).await?, unavailable);
        assert_eq!(
            availability(&app, case.owner_id, &case.owner_token, None).await?,
            unavailable
        );
        assert_eq!(
            availability(&app, case.operator_id, &case.operator_token, None).await?,
            unavailable
        );
        sql(
            &case.pool,
            "insert into conversation_participants (conversation_id,user_id,role,added_by)
             values ($1,$2,'member',$3)",
            &[&case.conversation_id, &case.operator_id, &case.owner_id],
        )
        .await?;
        assert_eq!(reporter(None).await?, unavailable);
        sql(
            &case.pool,
            "delete from conversation_participants where conversation_id=$1 and user_id=$2",
            &[&case.conversation_id, &case.operator_id],
        )
        .await?;
        let original: Value = sql_one(
            &case.pool,
            "select metadata from automations where id=$1",
            &[&case.automation_id],
        )
        .await?;
        for (key, wrong) in [
            ("reporterId", json!(case.owner_id)),
            ("schemaVersion", json!(2)),
            ("other", json!(true)),
            ("oneSubmissionSha256", json!("bad")),
            ("oneSubmissionSha256", json!("A".repeat(64))),
            ("credentialId", json!(Uuid::new_v4())),
        ] {
            let mut changed = original.clone();
            changed["supportSubscription"][key] = wrong;
            sql(
                &case.pool,
                "update automations set metadata=$2 where id=$1",
                &[&case.automation_id, &changed],
            )
            .await?;
            assert_eq!(reporter(None).await?, unavailable, "{key}");
        }
        sql(
            &case.pool,
            "update automations set metadata=$2 where id=$1",
            &[&case.automation_id, &original],
        )
        .await?;
        case.set_status("active").await?;
        assert_eq!(reporter(None).await?, unavailable);
        case.set_status("paused").await?;
        assert_eq!(reporter(None).await?, invited);
        sql(
            &case.pool,
            "update user_credentials set revoked_at=now() where id=$1",
            &[&credential],
        )
        .await?;
        assert_eq!(reporter(None).await?, unavailable);
        sql(
            &case.pool,
            "update support_automation_routes set enabled=true where id=$1",
            &[&case.route_id],
        )
        .await?;
        assert_eq!(reporter(None).await?, json!({"available": true}));
        assert_eq!(case.event_count().await?, 0);
        assert_eq!(case.jobs().await?, 0);
        Ok(())
    })
    .await
}
