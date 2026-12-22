//! Only an accepted membership change can enqueue a live alert. The durable
//! queue contains an opaque nonce and the conversation, never a stream ID,
//! participant name, site content or location. Its authority stays in memory.
use super::*;

const GRACE: Duration = Duration::from_secs(4);
const LIFETIME: Duration = Duration::from_secs(180);

#[derive(Clone, Copy)]
pub(super) struct Notice {
    id: Uuid,
    at: Instant,
}

pub(super) enum Intent {
    Invite(Vec<Uuid>),
    Join(Uuid),
}

impl Intent {
    pub(super) fn from_action(action: Option<&Action>, actor: Uuid) -> Option<Self> {
        match action? {
            Action::Invite {
                invitee_user_ids, ..
            }
            | Action::Reinvite {
                invitee_user_ids, ..
            } => Some(Self::Invite(invitee_user_ids.clone())),
            Action::Join { .. } => Some(Self::Join(actor)),
            _ => None,
        }
    }

    pub(super) fn prepare(self, room: &mut Session, now: Instant) -> Option<Pending> {
        let fresh = Notice {
            id: Uuid::new_v4(),
            at: now,
        };
        let (kind, recipients) = match self {
            Self::Invite(ids) => {
                for member in &mut room.members {
                    if ids.contains(&member.user_id) {
                        member.notice = Some(fresh);
                    }
                }
                ("preview.invited", ids)
            }
            Self::Join(actor) => {
                // All arrivals during the foreground acknowledgement window
                // share a single alert, even if the first arrival later leaves.
                let batch = room
                    .members
                    .iter()
                    .filter(|m| m.user_id != actor && m.status == Status::Joined)
                    .filter_map(|m| m.notice)
                    .find(|batch| now.duration_since(batch.at) < GRACE);
                room.members.iter_mut().find(|m| m.user_id == actor)?.notice =
                    Some(batch.unwrap_or(fresh));
                if batch.is_some() {
                    return None;
                }
                ("preview.joined", vec![room.organizer])
            }
        };
        Some(Pending {
            kind,
            recipients,
            id: fresh.id,
            project: room.scope.project,
            conversation: room.scope.conversation,
            preview: room.scope.preview.clone(),
        })
    }
}

pub(super) struct Pending {
    kind: &'static str,
    id: Uuid,
    project: Uuid,
    conversation: Uuid,
    preview: String,
    recipients: Vec<Uuid>,
}

impl Pending {
    pub(super) async fn enqueue(self, state: &AppState) -> anyhow::Result<()> {
        let mut db = state.pool.get().await?;
        let tx = db.transaction().await?;
        let key = format!("{}:{}", self.kind, self.id);
        let event: Option<Uuid> = tx
            .query_one(
                "select notification_emit($1, $2, $3, $2, $4, clock_timestamp(), $5)",
                &[
                    &self.kind,
                    &self.conversation,
                    &self.project,
                    &key,
                    &self.recipients,
                ],
            )
            .await?
            .get(0);
        let Some(event) = event else { return Ok(()) };
        tx.execute(
            "update notification_delivery_jobs set next_attempt_at = clock_timestamp() + $2 * interval '1 second'
             where event_id=$1 and status='pending'",
            &[&event, &GRACE.as_secs_f64()],
        ).await?;
        let recipients = tx
            .query(
                "select user_id from notification_recipients where event_id=$1",
                &[&event],
            )
            .await?;
        tx.commit().await?;
        for recipient in recipients {
            let mut notice = session_event(
                self.project,
                self.conversation,
                &self.preview,
                recipient.get(0),
            );
            notice.data["notificationEventId"] = json!(event);
            notice.data["action"] = json!(if self.kind == "preview.joined" {
                "join"
            } else {
                "invite"
            });
            state.events.publish(notice);
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
#[cfg_attr(test, derive(Default))]
pub(crate) struct LiveAlert {
    nonce: Uuid,
    joined: bool,
    project: Uuid,
    conversation: Uuid,
}

impl LiveAlert {
    pub(crate) fn from_row(row: &Row) -> Option<Self> {
        let name: &str = row.get("event_name");
        let key: &str = row.get("producer_key");
        let (kind, id) = key.split_once(':')?;
        if kind != name {
            return None;
        }
        Some(Self {
            nonce: id.parse().ok()?,
            joined: name == "preview.joined",
            project: row.get::<_, Option<Uuid>>("project_id")?,
            conversation: row.get::<_, Option<Uuid>>("conversation_id")?,
        })
    }

    // Only bounded IDs and the scope leave this lock. Leaving, declining,
    // re-inviting, opening a replacement preview and restarting all fence
    // old jobs, including retries already leased to the worker.
    fn audience(&self, state: &AppState, user: Uuid) -> Option<(Scope, Uuid, Vec<Uuid>)> {
        let rooms = state.follow.shared_sessions().lock();
        let now = Instant::now();
        for room in rooms.values() {
            if room.scope.project != self.project
                || room.scope.conversation != self.conversation
                || room.deadline <= now
                || room.expires <= Utc::now()
                || self.joined != (room.organizer == user)
            {
                continue;
            }
            let mut ids = vec![room.organizer];
            for member in &room.members {
                let active = if self.joined {
                    member.user_id != user && member.status == Status::Joined
                } else {
                    member.user_id == user && member.status == Status::Invited
                };
                if active
                    && member
                        .notice
                        .is_some_and(|n| n.id == self.nonce && now.duration_since(n.at) < LIFETIME)
                {
                    ids.push(member.user_id);
                }
            }
            if ids.len() > 1 {
                return Some((room.scope.clone(), room.organizer, ids));
            }
        }
        None
    }

    pub(crate) fn current(&self, state: &AppState, user: Uuid) -> bool {
        self.audience(state, user).is_some()
    }

    // A database outage must not become a permanent denial. The worker
    // retries within the notice lifetime and still fails closed throughout.
    pub(crate) async fn authorized(&self, state: &AppState, user: Uuid) -> Result<bool, ()> {
        let Some((scope, host, ids)) = self.audience(state, user) else {
            return Ok(false);
        };
        let check = async {
            let mut db = preview_connection(&state.pool).await?;
            let (current, runtime) = Scope::load(&db, state, self.project, &scope.preview).await?;
            if current != scope {
                return Ok(false);
            }
            let allowed = access_on(
                &mut db,
                state,
                self.project,
                self.conversation,
                Some(&runtime),
                &ids,
            )
            .await?;
            Ok(allowed.get(&host) == Some(&true)
                && allowed.contains_key(&user)
                && self.audience(state, user).is_some_and(|(_, _, current)| {
                    current
                        .iter()
                        .any(|id| *id != host && allowed.contains_key(id))
                }))
        };
        let result: ApiResult<bool> = check.await;
        match result {
            Ok(valid) => Ok(valid),
            Err((status, _)) if status.is_server_error() => Err(()),
            Err(_) => Ok(false),
        }
    }
}
