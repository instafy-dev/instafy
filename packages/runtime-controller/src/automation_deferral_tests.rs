use super::*;
use crate::{
    tests::{conversation_notification_rows, sql, sql_one},
    tests_provider_space::{with_space, Harness},
};

const DEFER: &str = "/automations/current/defer";

async fn schedule(h: &Harness) -> anyhow::Result<Uuid> {
    let path = format!("/projects/{}/automations", h.space.project_id);
    let owner = h.token(h.space.owner);
    let mut body = json!({"name":"Watch changes","promptText":"Report actionable changes.", "scheduleKind":"hourly",
        "intervalHours":2, "runtimeMode":"existing", "silentWhenNothingToReport":true,
        "maxSkippedRuns":2,"metadata":{"agentSelection":{"active":["helper"]}}});
    for invalid in [
        json!({"silentWhenNothingToReport":false}),
        json!({"maxSkippedRuns":8}),
        json!({"maxSkippedRuns":-1}),
        json!({"resultVisibility":"team"}),
        json!({"mode":"space_review"}),
    ] {
        let mut bad = body.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        assert_eq!(
            h.call("POST", &path, Some(&owner), Some(bad)).await?.0,
            StatusCode::BAD_REQUEST
        );
    }
    body["metadata"][MARKER] = json!(["forged"]);
    let (status, result) = h.call("POST", &path, Some(&owner), Some(body)).await?;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["maxSkippedRuns"], 2);
    assert!(result["metadata"].get(MARKER).is_none());
    Ok(result["id"].as_str().unwrap().parse()?)
}

async fn due(h: &Harness, id: Uuid) -> anyhow::Result<JsonValue> {
    sql(
        &h.pool,
        "update automations set next_run_at=now()-interval '1 minute' where id=$1",
        &[&id],
    )
    .await?;
    let claim = claim_due_automations(&h.state)
        .await?
        .into_iter()
        .find(|r| r.id == id)
        .unwrap();
    execute_automation_once(&h.state, &claim, Launch::Scheduled).await?;
    let err: Option<String> = sql_one(
        &h.pool,
        "select last_error from automations where id=$1",
        &[&id],
    )
    .await?;
    assert_eq!(err, None);
    let lease = h.lease(h.space.runtime).await?;
    assert_eq!(
        lease["payload"]["metadata"]["agent"]["id"],
        json!(h.space.owner_agent)
    );
    assert!(lease["payload"]["prompt_text"]
        .as_str()
        .unwrap()
        .contains("automations defer --skip"));
    assert!(lease["payload"].get("spaceAccessRequests").is_none());
    Ok(lease)
}

async fn next(h: &Harness, id: Uuid) -> anyhow::Result<DateTime<Utc>> {
    sql_one(
        &h.pool,
        "select next_run_at from automations where id=$1",
        &[&id],
    )
    .await
}

async fn exercise(h: Harness, home: bool) -> anyhow::Result<()> {
    let s = &h.space;
    if home {
        // Bind this isolated project's existing runtime to an owner-only personal space.
        sql(
            &h.pool,
            "delete from project_memberships where project_id=$1 and user_id<>$2",
            &[&s.project_id, &s.owner],
        )
        .await?;
        sql(
            &h.pool,
            "delete from org_memberships where org_id=$1 and user_id<>$2",
            &[&s.org_id, &s.owner],
        )
        .await?;
        sql(
            &h.pool,
            "insert into home_spaces(user_id,project_id,org_id) values($1,$2,$3)",
            &[&s.owner, &s.project_id, &s.org_id],
        )
        .await?;
    }
    let id = schedule(&h).await?;
    let owner = h.token(s.owner);
    let path = format!("/automations/{id}");
    assert_eq!(
        h.call("POST", DEFER, Some(&owner), Some(json!({"skip":1})))
            .await?
            .0,
        StatusCode::FORBIDDEN
    );
    let mut chat = JsonValue::Null;
    for variant in ["quiet", "finding", "edit", "retry", "failed"] {
        let lease = due(&h, id).await?;
        if chat.is_null() {
            chat = lease["conversation_id"].clone();
        }
        assert_eq!(lease["conversation_id"], chat);
        let thread: Uuid = serde_json::from_value(chat.clone())?;
        let before = conversation_notification_rows(&h.pool, &thread).await?;
        let token = lease["controller_token"].as_str().unwrap();
        let job = lease["id"].as_str().unwrap().parse()?;
        let initial = next(&h, id).await?;
        let desired = initial + ChronoDuration::hours(4);
        for n in [0, 3, -1] {
            let (code, b) = h
                .call("POST", DEFER, Some(token), Some(json!({"skip":n})))
                .await?;
            assert_eq!(code, StatusCode::BAD_REQUEST, "{b}");
        }
        let (code, _) = h
            .call(
                "PATCH",
                &path,
                Some(token),
                Some(json!({"status":"paused"})),
            )
            .await?;
        assert_eq!(code, StatusCode::FORBIDDEN);
        for _ in 0..2 {
            let (code, b) = h
                .call("POST", DEFER, Some(token), Some(json!({"skip":2})))
                .await?;
            assert_eq!(code, StatusCode::OK, "{b}");
            assert_eq!(b["nextRunAt"], json!(desired));
            assert_eq!(next(&h, id).await?, initial);
        }
        if variant == "edit" {
            let (code, b) = h
                .call(
                    "PATCH",
                    &path,
                    Some(&owner),
                    Some(json!({"promptText":"Watch the other source."})),
                )
                .await?;
            assert_eq!(code, StatusCode::OK, "{b}");
            assert_eq!(
                h.call("POST", DEFER, Some(token), Some(json!({"skip":1})))
                    .await?
                    .0,
                StatusCode::FORBIDDEN
            );
        }
        if variant == "retry" {
            sql(&h.pool, "update agent_jobs set status='queued', leased_at=null, lease_expires_at=null, leased_by_runtime_id=null where id=$1", &[&job]).await?;
            let retry = h.lease(s.runtime).await?;
            assert_eq!(lease["id"], retry["id"]);
            assert_eq!(
                h.call("POST", DEFER, Some(token), Some(json!({"skip":1})))
                    .await?
                    .0,
                StatusCode::UNAUTHORIZED
            );
        }
        let answer = match variant {
            "finding" => json!({"outcome":"succeeded","summary":"A change needs your decision."}),
            "failed" => json!({"outcome":"failed","error_message":"Check incomplete"}),
            _ => json!({"outcome":"succeeded","summary":"NO_RESPONSE"}),
        };
        h.complete(s.runtime, job, answer).await?;
        let receipts = conversation_notification_rows(&h.pool, &thread).await?;
        let new: Vec<_> = receipts
            .difference(&before)
            .map(|(_, event, user)| (event.as_str(), *user))
            .collect();
        if variant == "finding" {
            assert_eq!(new, [("automation.completed", s.owner)]);
        } else if variant != "failed" {
            assert!(new.is_empty(), "{variant}: {new:?}");
        }
        assert_eq!(
            next(&h, id).await?,
            if variant == "quiet" { desired } else { initial },
            "{variant}"
        );
        if variant == "quiet" {
            // Withdrawing permission restores the original upcoming slot.
            for limit in [0, 2] {
                let (code, response) = h
                    .call(
                        "PATCH",
                        &path,
                        Some(&owner),
                        Some(json!({"maxSkippedRuns":limit})),
                    )
                    .await?;
                assert_eq!(code, StatusCode::OK, "{response}");
                assert_eq!(next(&h, id).await?, initial);
            }
        }
        assert!(!h
            .call("POST", DEFER, Some(token), Some(json!({"skip":1})))
            .await?
            .0
            .is_success());
    }
    let (status, changed) = h
        .call(
            "PATCH",
            &path,
            Some(&owner),
            Some(json!({"silentWhenNothingToReport":false})),
        )
        .await?;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["maxSkippedRuns"], 0);
    Ok(())
}

#[tokio::test]
async fn ordinary_space_keeps_one_agent_and_checks_again_after_silence() -> anyhow::Result<()> {
    with_space("defer-ordinary", false, |h| exercise(h, false)).await
}

#[tokio::test]
async fn home_uses_identical_schedule_and_lease_rules() -> anyhow::Result<()> {
    with_space("defer-home", false, |h| exercise(h, true)).await
}

#[tokio::test]
async fn calendar_slots_observe_weekends_and_local_clock_changes() -> anyhow::Result<()> {
    with_space("defer-calendar", false, |h| async move {
        let id = schedule(&h).await?;
        let row = h
            .pool
            .get()
            .await?
            .query_one("select * from automations where id=$1", &[&id])
            .await?;
        let mut schedule = row_to_record(&row);
        schedule.schedule_kind = "weekly".into();
        schedule.timezone = "Europe/Vienna".into();
        schedule.by_day = vec!["mo".into(), "fr".into()];
        schedule.by_hour = Some(9);
        schedule.by_minute = Some(0);
        let friday = "2027-03-26T08:00:00Z".parse::<DateTime<Utc>>()?;
        assert_eq!(
            slots(&schedule, friday),
            [
                friday,
                "2027-03-29T07:00:00Z".parse()?,
                "2027-04-02T07:00:00Z".parse()?
            ]
        );
        Ok(())
    })
    .await
}

#[tokio::test]
async fn run_now_cannot_defer_or_edit_the_schedule() -> anyhow::Result<()> {
    with_space("defer-run-now", false, |h| async move {
        let id = schedule(&h).await?;
        let path = format!("/automations/{id}");
        let (code, result) = h
            .call(
                "POST",
                &format!("{path}/run"),
                Some(&h.token(h.space.owner)),
                None,
            )
            .await?;
        assert_eq!(code, StatusCode::OK, "{result}");
        let lease = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let job = h.lease(h.space.runtime).await?;
                if !job.is_null() {
                    return anyhow::Ok(job);
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await??;
        assert!(!lease["payload"]["prompt_text"]
            .as_str()
            .unwrap()
            .contains("automations defer"));
        let token = lease["controller_token"].as_str().unwrap();
        for (verb, url, body) in [
            ("POST", DEFER, json!({"skip":1})),
            ("PATCH", path.as_str(), json!({"intervalHours":1})),
        ] {
            let (code, result) = h.call(verb, url, Some(token), Some(body)).await?;
            assert_eq!(code, StatusCode::FORBIDDEN, "{result}");
        }
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires a built Instafy CLI and an isolated controller database"]
async fn built_cli_defers_only_its_leased_quiet_run() -> anyhow::Result<()> {
    let cli = std::env::var("INSTAFY_AUTOMATION_TEST_CLI")?;
    with_space("defer-cli", false, |h| async move {
        let id = schedule(&h).await?;
        let lease = due(&h, id).await?;
        let initial = next(&h, id).await?;
        let job = serde_json::from_value(lease["id"].clone())?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let app = h.app.clone();
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let runtime = h.space.runtime;
        let output = tokio::task::spawn_blocking(move || {
            std::process::Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("RUNTIME_ID", runtime.to_string())
                .env(
                    "INSTAFY_CONVERSATION_ID",
                    lease["conversation_id"].as_str().unwrap(),
                )
                .env("CONTROLLER_BASE_URL", url)
                .env(
                    "CONTROLLER_ACCESS_TOKEN",
                    lease["controller_token"].as_str().unwrap(),
                )
                .arg(cli)
                .args(["automations", "defer", "--skip", "1", "--json"])
                .output()
        })
        .await??;
        server.abort();
        assert!(output.status.success());
        let reply: JsonValue = serde_json::from_slice(&output.stdout)?;
        let later = initial + ChronoDuration::hours(2);
        assert_eq!(reply, json!({"skip":1,"nextRunAt":later}));
        assert_eq!(next(&h, id).await?, initial);
        h.complete(
            runtime,
            job,
            json!({"outcome":"succeeded","summary":"NO_RESPONSE"}),
        )
        .await?;
        assert_eq!(next(&h, id).await?, later);
        Ok(())
    })
    .await
}
