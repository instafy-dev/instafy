//! A manual retry of a turn's failed publish. The browser selects the source
//! message and paths. Only the leased origin's answer supplies a revision.

use std::collections::BTreeSet;

use axum::body::Bytes;
use runtime_contracts::AccessTokenClaims;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_postgres::types::Json;
use uuid::Uuid;

use crate::auth::RequestContext;
use crate::change_undone::change_paths;
use crate::conversations::{
    ensure_conversation_access, ensure_not_internal_conversation, load_conversation_record,
    map_conversation_message_row, publish_conversation_message_event, ConversationMessageRow,
};
use crate::projects::{load_project_record, user_may_write_project};
use crate::AppState;

#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetryRequest {
    chat_save_message_id: Uuid,
    paths: Vec<String>,
    message: String,
}

pub(super) struct ChatSave {
    claims: AccessTokenClaims,
    message_id: Uuid,
    paths: BTreeSet<String>,
}

fn published_range(report: &Value) -> Option<(&str, &str)> {
    if report["committed"] == false
        || report["conflict"] == true
        || !report["failure"].is_null()
        || ["conflictedPaths", "rejectedPaths"]
            .iter()
            .any(|key| !report[key].is_null() && !report[key].as_array().is_some_and(Vec::is_empty))
        || !(report["gitSyncStatus"] == "published"
            || (report["gitSyncStatus"].is_null() && report["committed"] == true))
    {
        return None;
    }
    let base = report["baseRev"].as_str()?;
    let head = report["rev"].as_str()?;
    let git_id = |s: &str| matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit());
    (git_id(base) && git_id(head) && base.len() == head.len() && !base.eq_ignore_ascii_case(head))
        .then_some((base, head))
}

fn excluded(path: &str) -> bool {
    path.split('/')
        .any(|p| matches!(p, "tmp" | "node_modules" | ".pnpm-store"))
}

impl ChatSave {
    pub(super) fn take_request(claims: &AccessTokenClaims, body: &mut Bytes) -> Option<Self> {
        let retry: RetryRequest = serde_json::from_slice(body).ok()?;
        // Keep the conversation identifier inside the controller.
        *body = Bytes::from(json!({"paths": retry.paths, "message": retry.message}).to_string());
        if claims.run_id.is_some()
            || claims.lease_id.is_none()
            || claims.runtime_id.is_none()
            || !(1..=1000).contains(&retry.paths.len())
        {
            return None;
        }
        if retry.paths.iter().any(|path| {
            path.trim() != path
                || path.contains('\\')
                || excluded(path)
                || path
                    .split('/')
                    .any(|p| matches!(p, "" | "." | ".." | ".git" | ".bind" | ".instafy"))
        }) {
            return None;
        }
        Some(Self {
            claims: claims.clone(),
            message_id: retry.chat_save_message_id,
            paths: retry.paths.into_iter().collect(),
        })
    }

    pub(super) async fn record(&self, state: &AppState, report: &Value) -> bool {
        let Some((base, head)) = published_range(report) else {
            return false;
        };
        match self.store(state, base, head).await {
            Ok(Some(message)) => {
                publish_conversation_message_event(&state.events, &message);
                true
            }
            Ok(None) => false,
            Err(_) => {
                tracing::warn!(message_id = %self.message_id, "could not record chat save");
                false
            }
        }
    }

    async fn store(
        &self,
        state: &AppState,
        base: &str,
        head: &str,
    ) -> anyhow::Result<Option<ConversationMessageRow>> {
        let user = Uuid::parse_str(&self.claims.sub)?;
        let project_id = Uuid::parse_str(&self.claims.project_id)?;
        let origin = Uuid::parse_str(&self.claims.aud)?;
        let grant = Uuid::parse_str(&self.claims.jti)?;
        let mut connection = state.pool.get().await?;
        let tx = connection.transaction().await?;
        // Only a grant minted for a person's own write can report this
        // observation. Never give a job, service or another member's token
        // a way to rewrite an assistant message.
        let row = tx
            .query_opt(
                "select m.conversation_id, m.metadata
                 from conversation_messages m
                 join agent_jobs j on j.project_id = m.project_id and j.run_id = m.run_id
                     and j.id::text = m.metadata->>'jobId'
                 join origin_access_grants g on g.project_id = m.project_id and g.jti = $3
                 where m.id = $1 and m.project_id = $2 and m.role = 'assistant'
                   and m.created_by is null and m.metadata->>'source' = 'agent'
                   and m.metadata #>> '{leaseMetrics,leasedByRuntimeId}' = $4
                   and not (m.metadata ? 'chatSaveRetry')
                   and g.origin_id = $5 and g.user_id = $6 and g.metadata->>'personalWrite' = 'true'
                   and j.payload->>'user_id' = g.user_id::text
                 for update of m",
                &[
                    &self.message_id,
                    &project_id,
                    &grant,
                    &self.claims.runtime_id,
                    &origin,
                    &user,
                ],
            )
            .await?;
        let Some(row) = row else { return Ok(None) };
        let metadata: Value = row.get("metadata");
        if !self.matches_failed_save(&metadata) {
            return Ok(None);
        }
        let context = RequestContext {
            user_id: Some(user),
            is_service_role: false,
            scoped_claims: Some(self.claims.clone()),
        };
        let chat = row.get("conversation_id");
        let Ok(conversation) = load_conversation_record(&tx, &chat).await else {
            return Ok(None);
        };
        let Ok(project) = load_project_record(&tx, &project_id).await else {
            return Ok(None);
        };
        if conversation.project_id != project_id
            || !matches!(user_may_write_project(&tx, &project, user).await, Ok(true))
            || ensure_conversation_access(&tx, &conversation, &context)
                .await
                .is_err()
            || ensure_not_internal_conversation(&tx, &chat).await.is_err()
        {
            return Ok(None);
        }
        let receipt = json!({
            "version": 1, "base": base, "head": head, "originId": origin, "paths": self.paths,
        });
        let changed = tx.query_one(
            "update conversation_messages set metadata = jsonb_set(metadata, '{chatSaveRetry}', $2)
             where id = $1 returning id, conversation_id, project_id, session_id, created_by,
                 prompt_id, run_id, role, content, metadata, created_at",
            &[&self.message_id, &Json(receipt)],
        ).await?;
        tx.commit().await?;
        Ok(Some(map_conversation_message_row(&changed)))
    }

    fn matches_failed_save(&self, metadata: &Value) -> bool {
        let mut files = change_paths(metadata);
        files.retain(|path| !excluded(path));
        if self.paths != files {
            return false;
        }
        let Some(artifact) = metadata["artifacts"].as_array().and_then(|items| {
            items.iter().rev().find(|item| {
                item["metadata"]["lane"].is_null()
                    && matches!(
                        item["kind"].as_str(),
                        Some("origin/apply" | "origin/apply-error")
                    )
            })
        }) else {
            return false;
        };
        let apply = &artifact["metadata"];
        if !apply["originId"].is_null() && apply["originId"] != self.claims.aud {
            return false;
        }
        artifact["kind"] == "origin/apply-error"
            || apply["gitSyncStatus"] == "failed"
            || (apply["gitSyncStatus"] == "skipped"
                && apply["gitSyncError"]
                    .as_str()
                    .is_some_and(|error| error.contains("path is excluded from space history:")))
    }
}
