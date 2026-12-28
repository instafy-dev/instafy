//! Interactive owners can consent to verified offers and retire connections. A binding
//! identifies a grant, never evidence of a current provider session.
use super::*;
use crate::auth::require_user_session;
use axum::routing::delete;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/automations/:automation_id/connections", get(list))
        .route("/automations/:automation_id/connections/offers", get(offers))
        .route(
            "/automations/:automation_id/connections/offers/:offer_id",
            get(preview),
        )
        .route(
            "/automations/:automation_id/connections/offers/:offer_id/accept",
            post(accept),
        )
        .route(
            "/automations/:automation_id/connections/:connection_id",
            delete(revoke),
        )
        .route(
            "/automations/:automation_id/connections/:connection_id/proposal-permission",
            get(proposal_permission).post(grant_proposal),
        )
        .route(
            "/automations/:automation_id/connections/:connection_id/proposal-permission/:permission_id",
            delete(revoke_proposal),
        )
}

// Called after the automation's FOR UPDATE lock. Enrollment takes a
// conflicting share lock, so it cannot race this check. Use the original
// session here, never a job's projected owner identity.
pub(super) async fn guard_change(
    tx: &tokio_postgres::Transaction<'_>,
    task: Uuid,
    context: &RequestContext,
    sharing_or_deleting: bool,
) -> Result<(), (StatusCode, Json<ApiError>)> {
    let interactive = require_user_session(context).is_ok();
    if interactive && !sharing_or_deleting {
        return Ok(());
    }

    // Before the additive migration no grants can exist. Only an absent
    // table permits the older behavior. Every query error fails closed.
    let storage = |_| internal_error("failed to check automation policy");
    let available: bool = tx
        .query_one(
            "select to_regclass('public.automation_connections') is not null",
            &[],
        )
        .await
        .map_err(storage)?
        .get(0);
    if available
        && tx
            .query_one(
                "select exists(select from public.automation_connections
                            where automation_id=$1 and revoked_at is null)",
                &[&task],
            )
            .await
            .map_err(storage)?
            .get::<_, bool>(0)
    {
        return Err(crate::forbidden(if interactive {
            "Revoke connections before sharing or deleting this automation."
        } else {
            "This automation is owner-managed."
        }));
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Installation {
    action: String,
    app_id: String,
    installation_id: String,
    account_id: String,
    repository_id: String,
}

impl Installation {
    fn from_row(row: &tokio_postgres::Row) -> Self {
        Self {
            action: row.get("action"),
            app_id: row.get("app_id"),
            installation_id: row.get("installation_id"),
            account_id: row.get("account_id"),
            repository_id: row.get("repository_id"),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    id: Uuid,
    #[serde(flatten)]
    installation: Installation,
    granted_at: DateTime<Utc>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Offer {
    id: Uuid,
    #[serde(flatten)]
    installation: Installation,
    verified_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

#[derive(Clone, Copy)]
enum Operation {
    List,
    Offers,
    Revoke(Uuid),
    Preview(Uuid),
    Accept(Uuid),
    Proposal(Uuid, ProposalAction),
}

#[derive(Clone, Copy)]
enum ProposalAction {
    Read,
    Grant,
    Revoke(Uuid),
}

#[derive(Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
enum ProposalConsent {
    #[serde(rename = "github.pull_request.propose")]
    Propose {},
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum ProposalPermission {
    Available,
    Granted {
        id: Uuid,
        #[serde(rename = "grantedAt")]
        granted_at: DateTime<Utc>,
    },
    Revoked,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Receipt {
    Connections(Vec<Binding>),
    Proposal(ProposalPermission),
    Offers(Vec<Offer>),
    Offer(Offer),
    Accepted {
        id: Uuid,
        #[serde(rename = "grantedAt")]
        granted_at: DateTime<Utc>,
    },
    Revoked {
        id: Uuid,
        #[serde(rename = "revokedAt")]
        revoked_at: DateTime<Utc>,
    },
}

type Response = Result<Json<Receipt>, (StatusCode, Json<ApiError>)>;

async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(task): AxumPath<Uuid>,
) -> Response {
    manage(&state, &headers, task, Operation::List).await
}

async fn offers(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(task): AxumPath<Uuid>,
) -> Response {
    manage(&state, &headers, task, Operation::Offers).await
}

async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
) -> Response {
    manage(&state, &headers, task, Operation::Revoke(id)).await
}

async fn preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
) -> Response {
    manage(&state, &headers, task, Operation::Preview(id)).await
}

async fn accept(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
    Json(body): Json<JsonValue>,
) -> Response {
    if body != json!({}) {
        return Err(bad_request(
            "connection consent requires an empty JSON object",
        ));
    }
    manage(&state, &headers, task, Operation::Accept(id)).await
}

async fn proposal_permission(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
) -> Response {
    manage(
        &state,
        &headers,
        task,
        Operation::Proposal(id, ProposalAction::Read),
    )
    .await
}

async fn grant_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
    body: Result<Json<ProposalConsent>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Json(ProposalConsent::Propose {}) =
        body.map_err(|_| bad_request("explicit proposal consent required"))?;
    manage(
        &state,
        &headers,
        task,
        Operation::Proposal(id, ProposalAction::Grant),
    )
    .await
}

async fn revoke_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id, permission)): AxumPath<(Uuid, Uuid, Uuid)>,
) -> Response {
    manage(
        &state,
        &headers,
        task,
        Operation::Proposal(id, ProposalAction::Revoke(permission)),
    )
    .await
}

async fn manage(
    state: &AppState,
    headers: &HeaderMap,
    task: Uuid,
    operation: Operation,
) -> Response {
    let context = authenticate_request(&state.config, headers).await?;
    let owner = require_user_session(&context)?;
    let unavailable = || not_found("automation connection unavailable");
    let storage = |_| internal_error("failed to access automation connections");
    let mut client = state
        .pool
        .get()
        .await
        .map_err(|_| internal_error("connection storage unavailable"))?;
    let tx = client.transaction().await.map_err(storage)?;
    // Serialize acceptance with other offers, revocations and owner edits.
    // Read the latest grants only after acquiring the automation lock.
    let owner_lock = if matches!(
        operation,
        Operation::Accept(_) | Operation::Proposal(_, ProposalAction::Grant)
    ) {
        "for update of a for share of p"
    } else {
        "for share of a,p"
    };
    let automation = tx
        .query_opt(
            &format!("select a.project_id, a.conversation_id, a.status, a.metadata ? 'supportSubscription' as pinned,
                  a.locked_until is null as unlocked
           from automations a join projects p on p.id=a.project_id and p.owner_user_id=a.user_id
          where a.id=$1 and a.user_id=$2 and a.mode='prompt' and a.result_visibility='private'
            and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
          {owner_lock}"),
            &[&task, &owner],
        )
        .await
        .map_err(storage)?
        .ok_or_else(unavailable)?;
    let space: Uuid = automation.get("project_id");
    let project = load_project_record(&tx, &space).await?;
    ensure_project_write_access(&tx, &project, &context, None).await?;
    if automation.get::<_, bool>("pinned") || support::is_bound(&tx, task).await? {
        let thread = automation
            .get::<_, Option<Uuid>>("conversation_id")
            .ok_or_else(unavailable)?;
        support::require_private_thread(&tx, space, owner, thread).await?;
    }

    // Discovery must see every eligible candidate. Skipping a locked row
    // could make a second, ambiguous offer appear to be the only one.
    let lookup = match operation {
        Operation::Offers => Some((None, "for share of o nowait")),
        Operation::Preview(id) => Some((Some(id), "for share of o skip locked")),
        Operation::Accept(id) => Some((Some(id), "for update of o skip locked")),
        _ => None,
    };
    let receipt = if let Some((id, lock)) = lookup {
        if automation.get::<_, &str>("status") != "paused" {
            return Err(unavailable());
        }
        // A newer grant (even one since revoked) supersedes every older offer.
        // Lock the immutable offer through consent and the final expiry check.
        let rows = tx
            .query(
                &format!(
                    "select id,action,app_id::text,installation_id::text,account_id::text,
                             repository_id::text,verified_at,expires_at
                        from automation_connection_offers o
                       where ($1::uuid is null or id=$1) and automation_id=$2 and owner_id=$3 and project_id=$4
                         and o.connection_id is null and o.revoked_at is null
                         and o.verified_at<=clock_timestamp() and o.expires_at>clock_timestamp()
                         and not exists (select from support_automation_routes r
                              where r.automation_id=o.automation_id and r.retired_at is not null)
                         and not exists (select from automation_connections c
                              where c.automation_id=o.automation_id and c.action=o.action
                                and (c.revoked_at is null or c.revoked_at>=o.verified_at))
                       limit 2 {lock}"
                ),
                &[&id, &task, &owner, &space],
            )
            .await
            .map_err(|error| {
                if error.code() == Some(&tokio_postgres::error::SqlState::LOCK_NOT_AVAILABLE) {
                    unavailable()
                } else {
                    storage(error)
                }
            })?;
        if rows.len() > 1 || (id.is_some() && rows.is_empty()) {
            return Err(unavailable());
        }
        if let Operation::Accept(id) = operation {
            // Derive every field from the locked grant offer. A competing
            // enrollment, expiration or missing receipt rolls back the insert.
            let binding = tx.query_opt(
                "insert into automation_connections
                  (automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id)
                 select automation_id,owner_id,project_id,action,app_id,installation_id,account_id,repository_id
                   from automation_connection_offers where id=$1 and expires_at>clock_timestamp()
                 on conflict do nothing returning id,granted_at",
                &[&id],
            ).await.map_err(storage)?.ok_or_else(unavailable)?;
            let bound: Uuid = binding.get("id");
            if tx.execute(
                "update automation_connection_offers set connection_id=$2
                  where id=$1 and connection_id is null and revoked_at is null and expires_at>clock_timestamp()",
                &[&id,&bound],
            ).await.map_err(storage)? != 1 {
                return Err(unavailable());
            }
            Receipt::Accepted {
                id: bound,
                granted_at: binding.get("granted_at"),
            }
        } else {
            let mut offers = rows.iter().map(|row| Offer {
                id: row.get("id"),
                installation: Installation::from_row(row),
                verified_at: row.get("verified_at"),
                expires_at: row.get("expires_at"),
            });
            if id.is_some() {
                Receipt::Offer(offers.next().ok_or_else(unavailable)?)
            } else {
                Receipt::Offers(offers.collect())
            }
        }
    } else if let Operation::Proposal(id, action) = operation {
        if matches!(action, ProposalAction::Grant)
            && (automation.get::<_, &str>("status") != "paused"
                || !automation.get::<_, bool>("unlocked"))
        {
            return Err(unavailable());
        }
        Receipt::Proposal(manage_proposal(&tx, task, owner, space, id, action).await?)
    } else if let Operation::Revoke(id) = operation {
        // Never resolve a stale request to a replacement on the same task.
        let row = tx
            .query_opt(
                "update automation_connections set revoked_at=clock_timestamp()
              where automation_id=$1 and owner_id=$2 and project_id=$3 and id=$4
                and revoked_at is null returning revoked_at",
                &[&task, &owner, &space, &id],
            )
            .await
            .map_err(storage)?
            .ok_or_else(unavailable)?;
        Receipt::Revoked {
            id,
            revoked_at: row.get("revoked_at"),
        }
    } else {
        let rows = tx
            .query(
                "select id, action, app_id::text, installation_id::text, account_id::text,
                    repository_id::text, granted_at
               from automation_connections
              where automation_id=$1 and owner_id=$2 and project_id=$3 and revoked_at is null
              order by action,id",
                &[&task, &owner, &space],
            )
            .await
            .map_err(storage)?;
        Receipt::Connections(
            rows.into_iter()
                .map(|row| Binding {
                    id: row.get("id"),
                    installation: Installation::from_row(&row),
                    granted_at: row.get("granted_at"),
                })
                .collect(),
        )
    };
    tx.commit().await.map_err(storage)?;
    Ok(Json(receipt))
}

// A proposal permission is separate owner consent attached to the original
// accepted offer. Never infer it from repository metadata or reassign a grant
// to a new connection. Publication still needs current provider and case proof.
async fn manage_proposal(
    tx: &tokio_postgres::Transaction<'_>,
    task: Uuid,
    owner: Uuid,
    space: Uuid,
    connection: Uuid,
    action: ProposalAction,
) -> Result<ProposalPermission, (StatusCode, Json<ApiError>)> {
    let unavailable = || not_found("automation proposal permission unavailable");
    let storage = |_| internal_error("failed to access proposal permission");
    let row = tx.query_opt(
        "select to_regclass('public.automation_proposal_permissions') is not null as supported,
                exists (select from support_automation_routes r
                         where r.automation_id=c.automation_id and r.retired_at is not null) as retired
           from automation_connections c
           join automation_connection_offers o on o.connection_id=c.id
          where c.id=$1 and c.automation_id=$2 and c.owner_id=$3 and c.project_id=$4
            and c.revoked_at is null and c.action='github.repository.metadata.read'
            and o.revoked_at is null
          for share of c,o skip locked",
        &[&connection, &task, &owner, &space],
    ).await.map_err(storage)?.ok_or_else(unavailable)?;
    if !row.get::<_, bool>("supported")
        || (matches!(action, ProposalAction::Grant) && row.get::<_, bool>("retired"))
    {
        return Err(unavailable());
    }
    let row = match action {
        ProposalAction::Read => {
            let Some(row) = tx
                .query_opt(
                    "select id, granted_at, revoked_at is not null as revoked
                   from automation_proposal_permissions where connection_id=$1",
                    &[&connection],
                )
                .await
                .map_err(storage)?
            else {
                return Ok(ProposalPermission::Available);
            };
            if row.get::<_, bool>("revoked") {
                return Ok(ProposalPermission::Revoked);
            }
            row
        }
        ProposalAction::Grant => tx
            .query_opt(
                "insert into automation_proposal_permissions (connection_id) values ($1)
             on conflict (connection_id) do nothing returning id, granted_at",
                &[&connection],
            )
            .await
            .map_err(storage)?
            .ok_or_else(unavailable)?,
        ProposalAction::Revoke(permission) => {
            if tx
                .execute(
                    "update automation_proposal_permissions set revoked_at=clock_timestamp()
                  where connection_id=$1 and id=$2 and revoked_at is null",
                    &[&connection, &permission],
                )
                .await
                .map_err(storage)?
                != 1
            {
                return Err(unavailable());
            }
            return Ok(ProposalPermission::Revoked);
        }
    };
    Ok(ProposalPermission::Granted {
        id: row.get("id"),
        granted_at: row.get("granted_at"),
    })
}
