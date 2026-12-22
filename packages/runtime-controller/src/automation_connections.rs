//! Interactive owners can inspect and retire stored connections. A binding
//! identifies a grant, never evidence of a current provider session.
use super::*;
use crate::auth::require_user_session;
use axum::routing::delete;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/automations/:automation_id/connections", get(list))
        .route(
            "/automations/:automation_id/connections/:connection_id",
            delete(revoke),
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
struct Binding {
    id: Uuid,
    action: String,
    app_id: String,
    installation_id: String,
    account_id: String,
    repository_id: String,
    granted_at: DateTime<Utc>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Receipt {
    Connections(Vec<Binding>),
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
    manage(&state, &headers, task, None).await
}

async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((task, id)): AxumPath<(Uuid, Uuid)>,
) -> Response {
    manage(&state, &headers, task, Some(id)).await
}

async fn manage(
    state: &AppState,
    headers: &HeaderMap,
    task: Uuid,
    revoke_id: Option<Uuid>,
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
    // Keep ownership stable while checking membership and thread privacy.
    let automation = tx
        .query_opt(
            "select a.project_id, a.conversation_id, a.metadata ? 'supportSubscription' as pinned
           from automations a join projects p on p.id=a.project_id and p.owner_user_id=a.user_id
          where a.id=$1 and a.user_id=$2 and a.mode='prompt' and a.result_visibility='private'
            and p.status='active' and (p.expires_at is null or p.expires_at>clock_timestamp())
          for share of a,p",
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

    let receipt = if let Some(id) = revoke_id {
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
                    action: row.get("action"),
                    app_id: row.get("app_id"),
                    installation_id: row.get("installation_id"),
                    account_id: row.get("account_id"),
                    repository_id: row.get("repository_id"),
                    granted_at: row.get("granted_at"),
                })
                .collect(),
        )
    };
    tx.commit().await.map_err(storage)?;
    Ok(Json(receipt))
}
