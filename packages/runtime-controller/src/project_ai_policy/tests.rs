use super::*;
use crate::{
    auth::issue_controller_token,
    config::PgPool,
    tests::{
        assert_controller_only, build_app_config, build_test_state, call_router, eventually,
        spawn_aborting, sql, test_origin_private_key, test_origin_public_key,
        with_empty_keyed_tables,
    },
    tokens::{mint_scoped_token, ScopedTokenRequest},
    AppConfig,
};
use serde_json::{json, Value};

const TABLES: &[&str] = &[
    "projects",
    "project_memberships",
    "org_memberships",
    "project_ai_policies",
    "agent_jobs",
];

fn config() -> AppConfig {
    build_app_config(
        test_origin_private_key(),
        test_origin_public_key(),
        "ai-policy",
    )
}

fn session(config: &AppConfig, user_id: Uuid) -> String {
    let token = issue_controller_token(config, &user_id).unwrap().token;
    format!("Bearer {token}")
}

async fn request(
    app: &Router,
    project_id: Uuid,
    session: Option<&str>,
    update: Option<bool>,
) -> anyhow::Result<(StatusCode, Value)> {
    call_router(
        app,
        session,
        if update.is_some() { "PUT" } else { "GET" },
        format!("/projects/{project_id}/ai-policy"),
        update.map(|allow| json!({"allowManagedAi": allow})),
    )
    .await
}

async fn spaces(pool: &PgPool, org: Uuid, owner: Uuid) -> anyhow::Result<[Uuid; 2]> {
    let [project, other] = [(); 2].map(|_| Uuid::new_v4());
    sql(
        pool,
        "insert into projects(id, org_id, owner_user_id, status)
         values ($1, $2, $3, 'active'), ($4, $2, $3, 'active')",
        &[&project, &org, &owner, &other],
    )
    .await?;
    Ok([project, other])
}

#[test]
fn update_accepts_only_an_explicit_boolean() {
    for body in [
        json!({}),
        json!({"allowManagedAi": null}),
        json!({"allowManagedAi": "false"}),
        json!({"allowManagedAi": 1}),
        json!({"allowManagedAi": false, "projectId": Uuid::new_v4()}),
        json!({"allowManagedAi": false, "canEdit": true}),
    ] {
        assert!(serde_json::from_value::<PolicyUpdate>(body).is_err());
    }
}

#[tokio::test]
async fn only_the_space_owner_can_change_the_policy_and_only_members_can_read_it(
) -> anyhow::Result<()> {
    with_empty_keyed_tables(TABLES, |pool| async move {
        assert_controller_only(&pool, &["project_ai_policies"]).await?;
        let rights: bool = pool
            .get()
            .await?
            .query_one(
                "select has_table_privilege('service_role', 'public.project_ai_policies', 'SELECT')
                    and has_table_privilege('service_role', 'public.project_ai_policies', 'INSERT')
                    and has_table_privilege('service_role', 'public.project_ai_policies', 'UPDATE')
                    and not has_table_privilege('service_role', 'public.project_ai_policies',
                                                'DELETE,TRUNCATE,REFERENCES,TRIGGER')",
                &[],
            )
            .await?
            .get(0);
        assert!(
            rights,
            "the controller can read and upsert the space policy"
        );
        let [org, owner, team_owner, admin, builder, viewer, outsider] =
            [(); 7].map(|_| Uuid::new_v4());
        let [project, other] = spaces(&pool, org, owner).await?;
        sql(
            &pool,
            "insert into org_memberships(org_id, user_id, role)
             values ($1, $2, 'owner'), ($1, $3, 'admin')",
            &[&org, &team_owner, &admin],
        )
        .await?;
        sql(
            &pool,
            "insert into project_memberships(project_id, user_id, role)
             values ($1, $2, 'builder'), ($1, $3, 'viewer')",
            &[&project, &builder, &viewer],
        )
        .await?;

        let mut config = config();
        // This endpoint reports the owner's choice, even on a deployment
        // where the controller itself will refuse managed turns.
        config.managed_ai_enabled = false;
        let app = router().with_state(build_test_state(pool.clone(), config.clone()));
        let owner_session = session(&config, owner);
        let token = mint_scoped_token(
            &config,
            ScopedTokenRequest {
                audience: "runtime".into(),
                subject: owner.to_string(),
                project_id: project.to_string(),
                scopes: vec!["fs.write".into()],
                origin_id: None,
                runtime_id: None,
                protocol: None,
                lease_id: None,
                run_id: None,
                prefer_runtime: None,
                ttl_seconds: None,
            },
        )
        .unwrap();
        let scoped = format!("Bearer {}", token.token);
        for action in [None, Some(false)] {
            for auth in [
                None,
                Some("Bearer service-role-token"),
                Some(scoped.as_str()),
            ] {
                assert_eq!(
                    request(&app, project, auth, action).await?.0,
                    StatusCode::UNAUTHORIZED
                );
            }
            assert_eq!(
                request(&app, project, Some(&session(&config, outsider)), action)
                    .await?
                    .0,
                StatusCode::FORBIDDEN
            );
        }

        let expected = |id, allow, edit| {
            (
                StatusCode::OK,
                json!({
                    "projectId": id, "allowManagedAi": allow, "canEdit": edit
                }),
            )
        };
        let auth = Some(owner_session.as_str());
        assert_eq!(
            request(&app, project, auth, None).await?,
            expected(project, true, true)
        );
        assert_eq!(
            request(&app, project, auth, Some(false)).await?,
            expected(project, false, true)
        );
        for member in [team_owner, admin, builder, viewer] {
            let bearer = session(&config, member);
            assert_eq!(
                request(&app, project, Some(&bearer), None).await?,
                expected(project, false, false)
            );
            assert_eq!(
                request(&app, project, Some(&bearer), Some(true)).await?.0,
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            request(&app, other, auth, None).await?,
            expected(other, true, true)
        );
        {
            let mut db = pool.get().await?;
            let tx = db.transaction().await?;
            require_managed_ai(&tx, &other).await.unwrap();
            let (status, Json(error)) = require_managed_ai(&tx, &project).await.unwrap_err();
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(error.code.as_deref(), Some("managed_ai_disabled_for_space"));
            assert!(error.message.contains("personal AI connection"));
        }
        assert_eq!(
            request(&app, project, auth, Some(true)).await?,
            expected(project, true, true)
        );
        assert_eq!(
            request(&app, project, auth, None).await?,
            expected(project, true, true)
        );

        sql(
            &pool,
            "update projects set status = 'deleted' where id = $1",
            &[&project],
        )
        .await?;
        for action in [None, Some(false)] {
            assert_eq!(
                request(&app, project, auth, action).await?.0,
                StatusCode::NOT_FOUND
            );
        }
        Ok(())
    })
    .await
}

#[tokio::test]
async fn first_disable_waits_for_lease_admission_and_refuses_only_live_managed_turns_in_that_space(
) -> anyhow::Result<()> {
    with_empty_keyed_tables(TABLES, |pool| async move {
        let owner = Uuid::new_v4();
        let [project, other] = spaces(&pool, Uuid::new_v4(), owner).await?;
        let config = config();
        let auth = session(&config, owner);
        let app = router().with_state(build_test_state(pool.clone(), config));

        // No policy row yet. A lease is admitted but has not committed when
        // the owner tries to disable Instafy AI.
        let mut db = pool.get().await?;
        let admission = db.transaction().await?;
        require_managed_ai(&admission, &project).await.unwrap();
        admission.execute(
            "insert into agent_jobs(project_id, status, lease_expires_at)
             values ($1, 'leased', now() + interval '1 minute')",
            &[&project],
        ).await?;
        let disable = spawn_aborting({
            let app = app.clone();
            let auth = auth.clone();
            async move { request(&app, project, Some(&auth), Some(false)).await }
        });
        eventually("the policy change to wait for the lease", || async {
            let waiting: bool = admission.query_one(
                "select exists (select 1 from pg_locks
                 where locktype = 'advisory' and not granted
                   and pg_backend_pid() = any(pg_blocking_pids(pid)))",
                &[],
            ).await?.get(0);
            Ok(waiting.then_some(()))
        }).await?;
        admission.commit().await?;
        let (status, error) = disable.await??;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(error["message"].as_str().unwrap().contains("stop"));
        assert_eq!(request(&app, project, Some(&auth), None).await?.1["allowManagedAi"], true);

        db.execute(
            "update agent_jobs set lease_expires_at = now() - interval '1 minute' where project_id = $1",
            &[&project],
        ).await?;
        db.execute(
            "insert into agent_jobs(project_id, status, lease_expires_at, intent, credential_id, engine, trigger_received_at)
             values ($1, 'queued', null, null, null, null, null),
                    ($1, 'leased', now() + interval '1 minute', 'terminal_command', null, null, null),
                    ($1, 'leased', now() + interval '1 minute', null, $3, null, null),
                    ($1, 'leased', now() + interval '1 minute', null, null, 'claude-code', now()),
                    ($2, 'leased', now() + interval '1 minute', null, null, null, null)",
            &[&project, &other, &Uuid::new_v4()],
        ).await?;
        let (status, saved) = request(&app, project, Some(&auth), Some(false)).await?;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["allowManagedAi"], false);
        Ok(())
    }).await
}

#[tokio::test]
async fn proxy_must_authorize_each_project_again_after_a_policy_change() -> anyhow::Result<()> {
    with_empty_keyed_tables(TABLES, |pool| async move {
        let owner = Uuid::new_v4();
        let [project, other] = spaces(&pool, Uuid::new_v4(), owner).await?;
        let mut config = config();
        config.managed_ai_enabled = false; // Independent of the proxy's static credential.
        let owner_session = session(&config, owner);
        let app = router().with_state(build_test_state(pool.clone(), config));
        let authorize = async |id: Uuid, auth: Option<&str>| {
            call_router(
                &app,
                auth,
                "POST",
                "/internal/managed-ai/authorize".into(),
                Some(json!({"projectId": id})),
            )
            .await
        };
        for auth in [
            None,
            Some("Bearer wrong"),
            Some(owner_session.as_str()),
            Some("Bearer internal"),
            Some("Bearer service-role-token"),
        ] {
            assert_eq!(authorize(project, auth).await?.0, StatusCode::UNAUTHORIZED);
        }
        let proxy = Some("Bearer credential-lease");
        let allowed = (StatusCode::NO_CONTENT, Value::Null);
        assert_eq!(
            authorize(Uuid::new_v4(), proxy).await?.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(authorize(project, proxy).await?, allowed);

        for allow in [false, true] {
            let (status, _) = request(&app, project, Some(&owner_session), Some(allow)).await?;
            assert_eq!(status, StatusCode::OK);
            let result = authorize(project, proxy).await?;
            if allow {
                assert_eq!(result, allowed);
            } else {
                assert_eq!(result.0, StatusCode::FORBIDDEN);
                assert_eq!(result.1["code"], "managed_ai_disabled_for_space");
            }
            assert_eq!(authorize(other, proxy).await?, allowed);
        }
        sql(
            &pool,
            "update projects set status = 'deleted' where id = $1",
            &[&project],
        )
        .await?;
        assert_eq!(authorize(project, proxy).await?.0, StatusCode::NOT_FOUND);
        Ok(())
    })
    .await
}
