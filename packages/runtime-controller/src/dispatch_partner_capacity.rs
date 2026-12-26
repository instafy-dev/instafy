//! A split is optional. Only suggest it when both direct turns can start
//! independently. Dispatch still authorizes each target and the lease still
//! checks the runtime's signed identity.
use super::{
    internal_error, runtime, runtime_is_dispatch_ready, typed, ApiError, Json, StatusCode,
};
use serde_json::Value;
use tokio_postgres::Transaction;
use uuid::Uuid;

#[derive(Debug, PartialEq)]
pub(super) struct Pair {
    pub peer: Uuid,
    pub primary_origin: Uuid,
    pub peer_origin: Uuid,
}

// Maximum other jobs allowed alongside two writers, or None if disabled.
// Check this before spending a planning call and again during placement.
// The initial read reserves no capacity and may go stale while planning.
pub(super) async fn other_job_limit_for_pair(
    tx: &Transaction<'_>,
    project: Uuid,
) -> Result<Option<i64>, (StatusCode, Json<ApiError>)> {
    let settings = crate::multi_agent_settings::load(tx, &project).await?;
    if settings.max_agents_per_plan < 2 || settings.max_concurrent_agents < 2 {
        return Ok(None);
    }
    Ok(Some(i64::from(settings.max_concurrent_agents - 2)))
}

pub(super) async fn available(
    tx: &Transaction<'_>,
    project: Uuid,
    owner: Uuid,
    primary_runtime: Uuid,
    partner_login: Option<Uuid>,
    evidence: bool,
    discovery: bool,
    active_lead: Option<Uuid>,
) -> Result<Option<Pair>, (StatusCode, Json<ApiError>)> {
    // Share agent_capacity::select_runtime's placement fence. Dispatch can
    // already hold the conversation, so never wait for another placement or
    // a runtime being leased, stopped or registered.
    let placed = tx
        .query_typed_one(
            "select pg_try_advisory_xact_lock(hashtextextended($1, 0))",
            typed![&format!("agent-placement:{project}")],
        )
        .await
        .map_err(|e| internal_error(format!("failed to check runtime placement: {e}")))?;
    if !placed.get::<_, bool>(0) {
        return Ok(None);
    }

    let Some(other_job_limit) = other_job_limit_for_pair(tx, project).await? else {
        return Ok(None);
    };

    // The local-engine job stays unpinned. Use the lease's own predicate
    // with the resolved owner and exact login. If the primary could take it,
    // the two turns might serialize there, even when a peer is also ready.
    // Count queued work as well as running turns for this optional split.
    let rows = tx
        .query_typed(
            concat!(
                "select r.id, r.status, r.last_seen_at, r.capabilities, workspace.origin_id
                   from runtimes r
                   join projects p on p.id = r.project_id and p.status <> 'deleted'
                  join lateral (
                       select i.origin_id from origin_instances i
                         join workspace_origins o on o.id = i.origin_id and o.project_id = i.project_id
                        where i.project_id = r.project_id and i.runtime_id = r.id
                          and i.status = 'online' and o.metadata -> 'savesToSpaceGit' = 'true'::jsonb
                        order by i.updated_at desc limit 1
                   ) workspace on true
                  cross join (select jsonb_build_object('user_id', $2::uuid) as payload) aj
                   left join (
                       select l.id as lane_login_id from claude_code_logins l
                        where l.user_id = $2 and l.id = $4 and ",
                crate::sign_in_room::login_has_room!("l"),
                "
                   ) job_login on true
                  where r.project_id = $1 and r.provider = 'self-hosted'
                    and r.active_lease_id is null and r.status in ('ready', 'running')
                    and (not $6::boolean or r.capabilities -> 'evidenceChecks' = 'true'::jsonb)
                    and (not $8::boolean or r.id <> $3 or r.capabilities -> 'evidenceDiscovery' = 'true'::jsonb)
                    and r.capabilities #>> '{_instafySelfHostedAccess,mode}' = 'private'
                    and r.capabilities #>> '{_instafySelfHostedAccess,ownerUserId}' = $2::uuid::text
                    and not (r.capabilities ?| array['personalBrowser', 'personal_browser'])
                    and ($4::uuid is null or (r.id <> $3) = (",
                crate::claude_code_lane::lane_turn_runs_on!("r"),
                " is true))
                    and (select count(*) from agent_jobs j where j.project_id = $1
                          and j.status in ('queued', 'leased') and j.id is distinct from $7::uuid) <= $5
                    and not exists (
                        select 1 from agent_jobs j where j.project_id = $1
                           and j.id is distinct from $7::uuid
                           and ((j.status = 'leased' and j.leased_by_runtime_id = r.id)
                             or (j.status = 'queued' and (j.target_runtime_id = r.id
                                 or (j.target_runtime_id is null and j.payload ->> 'user_id' = $2::uuid::text
                                    and (j.engine is not null or j.credential_id is not null)))))
                    )
                  order by (r.id = $3) desc, r.last_seen_at desc nulls last, r.id
                  limit 2 for no key update of r skip locked"
            ),
            typed![
                &project,
                &owner,
                &primary_runtime,
                &partner_login,
                &other_job_limit,
                &evidence,
                &active_lead,
                &discovery,
            ],
        )
        .await
        .map_err(|e| internal_error(format!("failed to check partner capacity: {e}")))?;
    let [lead, peer] = rows.as_slice() else {
        return Ok(None);
    };
    if lead.get::<_, Uuid>("id") != primary_runtime
        || lead.get::<_, Uuid>("origin_id") == peer.get::<_, Uuid>("origin_id")
    {
        return Ok(None);
    }
    for row in &rows {
        let caps: Value = row.get("capabilities");
        if !runtime_is_dispatch_ready(row.get("status"), row.get("last_seen_at"), &caps)
            || !matches!(
                runtime::runtime_generation_from_capabilities(&caps),
                Ok(Some(_))
            )
        {
            return Ok(None);
        }
    }
    Ok(Some(Pair {
        peer: peer.get("id"),
        primary_origin: lead.get("origin_id"),
        peer_origin: peer.get("origin_id"),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_provider_space::with_space;
    use serde_json::json;

    #[tokio::test]
    async fn only_an_idle_registered_peer_can_take_the_exact_login() -> anyhow::Result<()> {
        with_space("partner-capacity", false, |h| async move {
            let s = &h.space;
            let mut connection = h.pool.get().await?;
            let tx = connection.transaction().await?;
            let check = async |login| {
                available(&tx, s.project_id, s.owner, s.runtime, login, false, false, None)
                    .await.map(|pair| pair.map(|pair| pair.peer))
            };
            assert_eq!(check(None).await.unwrap(), None, "no shared Git");
            for id in [s.runtime, s.other_machine] {
                tx.execute(crate::tests_provider_space::GIT_ORIGIN, &[&s.project_id, &id]).await?;
            }
            assert_eq!(check(None).await.unwrap(), None, "no token generation");
            tx.execute(
                "update runtimes set capabilities = capabilities ||
                    jsonb_build_object('_instafyRuntimeTokenGeneration', gen_random_uuid())
                  where project_id = $1",
                &[&s.project_id],
            )
            .await?;
            assert_eq!(check(None).await.unwrap(), Some(s.other_machine));
            let other_owner = available(&tx, s.project_id, s.member, s.runtime, None, false, false, None);
            assert_eq!(other_owner.await.unwrap(), None);
            tx.execute(
                "update runtimes set last_seen_at = now() - interval '2 minutes' where id = $1",
                &[&s.runtime],
            )
            .await?;
            assert_eq!(check(None).await.unwrap(), None, "stale primary");
            tx.execute(
                "update runtimes set last_seen_at = now() where id = $1",
                &[&s.runtime],
            )
            .await?;
            let login = Uuid::new_v4();
            tx.execute(
                "insert into claude_code_logins (id, user_id, label) values ($1, $2, 'Personal')",
                &[&login, &s.owner],
            )
            .await?;
            assert_eq!(check(Some(login)).await.unwrap(), None);
            let ready = json!({"claudeCode": {
                "version": 2, "ready": true, "logins": {(login.to_string()): {"ready": true}}
            }});
            let attest = "update runtimes set capabilities = capabilities || $2::jsonb where id = $1";
            tx.execute(attest, &[&s.other_machine, &ready]).await?;
            assert_eq!(check(Some(login)).await.unwrap(), Some(s.other_machine));
            assert_eq!(check(Some(Uuid::new_v4())).await.unwrap(), None);

            tx.execute(
                "update claude_code_logins set limit_resets_at = now() + interval '1 hour' where id = $1",
                &[&login],
            )
            .await?;
            assert_eq!(check(Some(login)).await.unwrap(), None);
            tx.execute("update claude_code_logins set limit_resets_at = null where id = $1", &[&login])
                .await?;
            tx.execute(attest, &[&s.runtime, &ready]).await?;
            assert_eq!(check(Some(login)).await.unwrap(), None, "primary could take both");
            assert_eq!(check(None).await.unwrap(), Some(s.other_machine));

            tx.execute(
                "insert into agent_jobs (id, project_id, status, payload, target_runtime_id)
                 values ($1, $2, 'queued', '{}', $3)",
                &[&Uuid::new_v4(), &s.project_id, &s.other_machine],
            )
            .await?;
            assert_eq!(check(None).await.unwrap(), None, "peer already claimed");
            tx.execute(
                "update agent_jobs set target_runtime_id = null where project_id = $1",
                &[&s.project_id],
            )
            .await?;
            assert_eq!(check(None).await.unwrap(), Some(s.other_machine));
            tx.execute(
                "insert into project_multi_agent_settings (project_id, max_concurrent_agents)
                 values ($1, 2)",
                &[&s.project_id],
            )
            .await?;
            assert_eq!(check(None).await.unwrap(), None, "only one free slot");
            tx.rollback().await?;
            Ok(())
        })
        .await
    }
}
