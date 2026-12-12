//! Exercise the settings and authenticated dispatch routes against a migrated DB.
//! A personal API key, a ChatGPT backup, and the same job across token renewal.
use super::*;
use crate::persistent::{GRANT, MODEL};

const PROXY: &str = "persistent-test-only";
const PATH: &str = "/internal/persistent-model-request/claim";

fn granted(token: &JsonValue) -> bool {
    use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_audience(&["proxy", "proxy-persistent"]);
    validation.set_issuer(&["runtime-controller"]);
    let claims = decode::<JsonValue>(
        token.as_str().expect("proxy token"),
        &DecodingKey::from_secret(PROXY.as_bytes()),
        &validation,
    )
    .expect("valid proxy token")
    .claims;
    claims["aud"] == "proxy-persistent"
}

#[tokio::test]
async fn persistent_only_on_explicit_primary_with_one_limit_across_renewals() -> anyhow::Result<()>
{
    with_lane(
        "persistent-agent",
        |config, _| {
            config.credential_keys =
                Some(crate::config::CredentialEncryptionKey::for_test("persistent").into());
            config.proxy_base_url = Some("http://proxy.test".into());
            config.proxy_signing_secret = Some(PROXY.into());
            config.proxy_credential_lease_token = Some("claim-test".into());
        },
        exercise_persistent,
    )
    .await
}

async fn exercise_persistent(lane: Lane) -> anyhow::Result<()> {
    let space = lane.space();
    let runtime = space.runtime;
    let primary = connection_of(&lane, space.owner, "OpenAI").await?;
    let backup = connection_of(&lane, space.owner, "ChatGPT").await?;
    sql(
        lane.pool(),
        "update user_credentials set kind='codex_auth_json' where id=$1",
        &[&backup],
    )
    .await?;
    let other = connection_of(&lane, space.owner, "DeepSeek").await?;
    sql(
        lane.pool(),
        "update user_credentials set metadata='{\"provider\":\"deepseek\"}' where id=$1",
        &[&other],
    )
    .await?;
    let owner = lane.owner();
    let create = |body| {
        lane.harness
            .call("POST", "/me/agents", Some(&owner), Some(body))
    };
    for (id, model) in [
        (None, MODEL),
        (Some(primary), "gpt-6.1-sol"),
        (Some(other), MODEL),
    ] {
        let (status, _) = create(json!({"handle":"coder","credentialId":id,"model":model,"reasoningEffort":"persistent"})).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (status, profile) = create(json!({
        "handle":"coder", "credentialId":primary, "model":MODEL,
        "reasoningEffort":"persistent", "backupAis":[{"credentialId":backup}],
    }))
    .await?;
    assert_eq!(status, StatusCode::OK, "{profile}");
    let id = Uuid::parse_str(profile["id"].as_str().unwrap())?;
    assert_eq!(listed(&lane, id).await?["reasoningEffort"], "persistent");
    let (job, record) = sent(&lane, "coder").await?;
    let lease = lane.lease_one(runtime, job).await?;
    assert!(granted(&lease["proxy"]["token"]));
    let (status, secrets) = lane
        .agent_call(runtime, "/agent/secrets", json!({"jobId":job}))
        .await?;
    assert_eq!(status, StatusCode::OK);
    let env = &secrets["env"];
    assert_eq!(env[GRANT], "1");
    assert_eq!(env["CODEX_MODEL"], MODEL);
    assert_eq!(env["CODEX_AGENT_REASONING_EFFORT"], "persistent");

    let request = json!({"projectId":space.project_id,"runtimeId":runtime,"jobId":job,
            "credentialId":primary,"runId":record.run_id,"leaseAttempt":1});
    let claim = |body| {
        lane.harness
            .call("POST", PATH, Some("claim-test"), Some(body))
    };
    assert_eq!(
        lane.harness
            .call("POST", PATH, Some(&owner), Some(request.clone()))
            .await?
            .0,
        StatusCode::UNAUTHORIZED
    );
    for key in [
        "projectId",
        "runtimeId",
        "credentialId",
        "jobId",
        "runId",
        "leaseAttempt",
    ] {
        let mut other = request.clone();
        other[key] = if key == "leaseAttempt" {
            json!(2)
        } else {
            json!(Uuid::new_v4())
        };
        assert_eq!(claim(other).await?.1["granted"], false, "{key}");
    }
    sql(
        lane.pool(),
        "update agent_jobs set lease_expires_at = now() - interval '1 minute' where id=$1",
        &[&job],
    )
    .await?;
    assert_eq!(claim(request.clone()).await?.1["refused"], "ended");
    sql(
        lane.pool(),
        "update agent_jobs set lease_expires_at = now() + interval '2 minutes' where id=$1",
        &[&job],
    )
    .await?;
    assert_eq!(claim(request.clone()).await?.1["granted"], true);
    let (status, renewed) = lane
        .agent_call(
            runtime,
            format!("/agent/jobs/{job}/proxy-token"),
            json!({"lease_attempt":1}),
        )
        .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(granted(&renewed["token"]));
    for _ in 1..49 {
        assert_eq!(claim(request.clone()).await?.1["granted"], true);
    }
    let (a, b) = tokio::try_join!(claim(request.clone()), claim(request.clone()))?;
    assert_eq!(
        [a.1, b.1].iter().filter(|v| v["granted"] == true).count(),
        1
    );
    assert_eq!(claim(request.clone()).await?.1["refused"], "used");
    lane.end_job(job).await?;
    assert_eq!(claim(request).await?.1["refused"], "ended");

    // A backup of the same provider must not inherit the grant.
    limit(&lane, SignIn::Credential(primary), Some(30)).await?;
    let (job, record) = sent(&lane, "coder").await?;
    assert_eq!(record.credential_id, Some(backup));
    let lease = lane.lease_one(runtime, job).await?;
    assert!(!granted(&lease["proxy"]["token"]));
    let (status, secrets) = lane
        .agent_call(runtime, "/agent/secrets", json!({"jobId":job}))
        .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(secrets["env"].get(GRANT).is_none());
    assert!(secrets["env"].get("CODEX_AGENT_REASONING_EFFORT").is_none());
    lane.end_job(job).await?;

    let (status, profile) = save(&lane, id, json!({"credentialId":backup})).await?;
    assert_eq!(status, StatusCode::OK, "{profile}");
    assert!(profile["reasoningEffort"].is_null());
    let (status, profile) = save(&lane, id, json!({"reasoningEffort":"persistent"})).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["reasoningEffort"], "persistent");
    let (status, profile) = save(&lane, id, json!({"model":"gpt-6-luna"})).await?;
    assert_eq!(status, StatusCode::OK);
    assert!(profile["reasoningEffort"].is_null());
    Ok(())
}

#[tokio::test]
async fn persistent_cannot_use_cached_chatgpt_credentials_after_revocation() -> anyhow::Result<()> {
    with_lane(
        "persistent-revoked",
        |config, _| {
            config.credential_keys =
                Some(crate::config::CredentialEncryptionKey::for_test("persistent").into());
            config.proxy_base_url = Some("http://proxy.test".into());
            config.proxy_signing_secret = Some(PROXY.into());
            config.proxy_credential_lease_token = Some("claim-test".into());
        },
        |lane| async move {
            let space = lane.space();
            let credential = connection_of(&lane, space.owner, "ChatGPT").await?;
            sql(
                lane.pool(),
                "update user_credentials set kind='codex_auth_json' where id=$1",
                &[&credential],
            )
            .await?;
            let (status, profile) = lane
                .harness
                .call(
                    "POST",
                    "/me/agents",
                    Some(&lane.owner()),
                    Some(json!({
                        "handle":"coder", "credentialId":credential, "model":MODEL,
                        "reasoningEffort":"persistent"
                    })),
                )
                .await?;
            assert_eq!(status, StatusCode::OK, "{profile}");
            let id = Uuid::parse_str(profile["id"].as_str().unwrap())?;
            let (job, record) = sent(&lane, "coder").await?;
            let lease = lane.lease_one(space.runtime, job).await?;
            assert!(granted(&lease["proxy"]["token"]));
            let claim =
                || {
                    lane.harness.call("POST", PATH, Some("claim-test"),
                Some(json!({"projectId":space.project_id,"runtimeId":space.runtime,"jobId":job,
                "credentialId":credential,"runId":record.run_id,"leaseAttempt":1})))
                };
            assert_eq!(claim().await?.1["granted"], true);
            let retired = crate::credentials::retire_user_credential(
                &*lane.pool().get().await?,
                &space.owner,
                &credential,
            )
            .await
            .map_err(|(status, error)| anyhow::anyhow!("revoke: {status} {}", error.message))?;
            assert!(retired);
            assert_eq!(claim().await?.1["refused"], "ended");
            assert!(listed(&lane, id).await?["reasoningEffort"].is_null());
            Ok(())
        },
    )
    .await
}
