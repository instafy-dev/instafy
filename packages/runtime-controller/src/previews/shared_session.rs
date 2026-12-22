//! A small, explicitly invited group inside one live preview. Only Studio
//! user sessions use these routes. The controller derives the audience and
//! checks it on every request. Positions stay on this node for at most 8 s,
//! independently of the metadata-only invalidations sent through /events.

pub(crate) mod alerts;

use std::collections::HashSet;
use std::sync::MutexGuard;

use axum::extract::rejection::JsonRejection;
use axum::http::{header, HeaderValue};
use axum::response::{IntoResponse, Response};
use tokio::time::Instant;

use super::*;
use crate::auth::require_user_session;
use crate::conversations::ensure_not_internal_conversation;
use crate::projects::ensure_project_read_access;
use crate::state::{ControllerEvent, EventHub};

const FIX_TTL: Duration = Duration::from_secs(8);
const MAX_HOURS: i64 = 4;
const MAX_INVITEES: usize = 8;
const MAX_SESSIONS: usize = 256;
const MAX_PER_ORGANIZER: usize = 4;
const MAX_PER_CONVERSATION: usize = 8;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    Invite {
        conversation_id: Uuid,
        preview_generation: String,
        invitee_user_ids: Vec<Uuid>,
    },
    Reinvite {
        session_id: Uuid,
        invitee_user_ids: Vec<Uuid>,
    },
    Join {
        session_id: Uuid,
    },
    Decline {
        session_id: Uuid,
    },
    Leave {
        session_id: Uuid,
    },
    End {
        session_id: Uuid,
    },
    Pause {
        session_id: Uuid,
        share_id: Uuid,
    },
    Share {
        session_id: Uuid,
    },
    Fix {
        session_id: Uuid,
        share_id: Uuid,
        #[serde(default)]
        sample_age_ms: u64,
        latitude: f64,
        longitude: f64,
        accuracy: f64,
        heading: Option<f64>,
        activity: String,
    },
}

impl Action {
    fn validate(&self, user: Uuid) -> ApiResult<()> {
        match self {
            Self::Invite {
                invitee_user_ids: ids,
                ..
            }
            | Self::Reinvite {
                invitee_user_ids: ids,
                ..
            } => {
                if !(1..=MAX_INVITEES).contains(&ids.len())
                    || ids.contains(&user)
                    || ids.iter().collect::<HashSet<_>>().len() != ids.len()
                {
                    return Err(bad_request(
                        "Choose 1 to 8 different people other than yourself",
                    ));
                }
            }
            Self::Fix {
                latitude,
                longitude,
                accuracy,
                heading,
                activity,
                ..
            } => {
                if !(-90.0..=90.0).contains(latitude)
                    || !(-180.0..=180.0).contains(longitude)
                    || !(0.0..=100.0).contains(accuracy)
                    || heading.is_some_and(|h| !(0.0..360.0).contains(&h))
                    || !(1..=32).contains(&activity.len())
                    || !activity
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                {
                    return Err(bad_request("Invalid position or activity"));
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn session_id(&self) -> Option<Uuid> {
        match self {
            Self::Invite { .. } => None,
            Self::Reinvite { session_id, .. }
            | Self::Join { session_id }
            | Self::Decline { session_id }
            | Self::Leave { session_id }
            | Self::End { session_id }
            | Self::Pause { session_id, .. }
            | Self::Share { session_id }
            | Self::Fix { session_id, .. } => Some(*session_id),
        }
    }

    fn changes_membership(&self) -> bool {
        !matches!(
            self,
            Self::Share { .. } | Self::Pause { .. } | Self::Fix { .. }
        )
    }
}

fn stale() -> (StatusCode, Json<ApiError>) {
    (
        StatusCode::CONFLICT,
        Json(ApiError::new(
            "This session changed. Refresh and try again.",
        )),
    )
}

fn unavailable() -> (StatusCode, Json<ApiError>) {
    not_found("Shared session unavailable")
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    project: Uuid,
    preview: String,
    conversation: Uuid,
    title: String,
    // The generation includes the grant, runtime and lease IDs.
    generation: String,
    grant_expiry: DateTime<Utc>,
}

impl Scope {
    async fn load(
        db: &tokio_postgres::Client,
        state: &AppState,
        project: Uuid,
        preview: &str,
    ) -> ApiResult<(Self, LivePreviewRuntime)> {
        let grant = load_preview_grant_on(db, &project, parse_preview_id(preview)?).await?;
        if !grant.is_live()
            || !grant.is_private_preview()
            || grant.is_closed()
            || grant.is_superseded()
        {
            return Err(unavailable());
        }
        let runtime = grant.record.runtime_id.ok_or_else(unavailable)?;
        let runtime = ensure_preview_runtime_live(
            db,
            state,
            &project,
            &runtime,
            grant.record.runtime_lease_id,
        )
        .await
        .map_err(|error| {
            if error.0 == StatusCode::CONFLICT {
                unavailable()
            } else {
                error
            }
        })?;
        if runtime.lease_id != grant.record.runtime_lease_id {
            return Err(unavailable());
        }
        // Job previews bind the card through the controller's job, unlike
        // human and machine opens that record the conversation on the grant.
        let conversation = if let Some(job) = grant.job_marker("jobId") {
            db.query_typed_opt(
                "select conversation_id from agent_jobs where id = $1 and project_id = $2",
                typed![&job, &project],
            )
            .await
            .map_err(|e| internal_error(e.to_string()))?
            .and_then(|row| row.get::<_, Option<Uuid>>("conversation_id"))
        } else {
            grant
                .preview_str("conversationId")
                .and_then(|s| Uuid::parse_str(s).ok())
        }
        .ok_or_else(unavailable)?;
        let scope = Self {
            project,
            preview: grant.record.tunnel_id.clone(),
            conversation,
            title: grant.title(),
            generation: sessions::preview_generation(&grant),
            grant_expiry: grant.record.expires_at,
        };
        Ok((scope, runtime))
    }
}

// One transaction for the whole roster, with the same private-runtime gate
// as viewing the preview. Never rely on cached viewer capabilities. A denied
// member is removed, whereas a database failure fails the entire request.
async fn access_on(
    db: &mut tokio_postgres::Client,
    state: &AppState,
    project: Uuid,
    conversation: Uuid,
    runtime: Option<&LivePreviewRuntime>,
    users: &[Uuid],
) -> ApiResult<HashMap<Uuid, bool>> {
    let tx = db
        .transaction()
        .await
        .map_err(|e| internal_error(e.to_string()))?;
    // Pipeline independent reads on the same connection. Unwrap in the
    // original order so a missing project still takes precedence.
    let load_chain = async {
        let mut conversations = Vec::new();
        let mut current = Some(conversation);
        while let Some(id) = current {
            let record = load_conversation_record(&tx, &id).await?;
            if record.project_id != project || conversations.len() >= 64 {
                return Err(unavailable());
            }
            ensure_not_internal_conversation(&tx, &id).await?;
            current = record.parent_conversation_id;
            conversations.push(record);
        }
        Ok(conversations)
    };
    let (project_record, conversations) =
        tokio::join!(load_project_record(&tx, &project), load_chain);
    let project_record = project_record?;
    let conversations = conversations?;

    // Check members concurrently, keeping each one's policy checks in
    // sequence. No additional connections or cached permissions.
    let mut checks = Vec::with_capacity(users.len());
    for &user_id in users {
        if let Some(runtime) = runtime {
            if !crate::runtime::self_hosted_runtime_is_accessible_to_user(
                state,
                &runtime.provider,
                &runtime.capabilities,
                Some(user_id),
                false,
            ) {
                continue;
            }
        }
        let context = RequestContext {
            user_id: Some(user_id),
            is_service_role: false,
            scoped_claims: None,
        };
        let (tx, project_record, conversations) = (&tx, &project_record, &conversations);
        checks.push(async move {
            let role = ensure_project_read_access(tx, project_record, &context, None).await?;
            for conversation in conversations {
                ensure_conversation_access(tx, conversation, &context).await?;
            }
            Ok((user_id, role.can_write()))
        });
    }
    let mut allowed = HashMap::new();
    for check in futures_util::future::join_all(checks).await {
        match check {
            Ok((user_id, write)) => {
                allowed.insert(user_id, write);
            }
            Err((StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::UNAUTHORIZED, _)) => {}
            Err(error) => return Err(error),
        }
    }
    tx.commit()
        .await
        .map_err(|e| internal_error(e.to_string()))?;
    Ok(allowed)
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Invited,
    Joined,
    Declined,
    Left,
}

struct Member {
    user_id: Uuid,
    name: String,
    status: Status,
    share_id: Option<Uuid>,
    fix: Option<Fix>,
    // Distinguish an expired reading from a pause or a new grant that
    // hasn't produced a reading, without retaining location or time.
    fix_expired: bool,
    notice: Option<alerts::Notice>,
}

struct Fix {
    at: Instant,
    latitude: f64,
    longitude: f64,
    accuracy: f64,
    heading: Option<f64>,
    activity: String,
}

// Sender queue time can only shorten the lifetime. Count controller work
// from ingress, even for older senders that omit sampleAgeMs. Never let a
// late upload replace a newer sample or move the sweeper deadline earlier.
fn fresh_sample_at(
    received: Instant,
    now: Instant,
    sample_age_ms: u64,
    previous: Option<Instant>,
) -> Option<Instant> {
    let at = received.checked_sub(Duration::from_millis(sample_age_ms))?;
    (now.saturating_duration_since(at) < FIX_TTL && previous.is_none_or(|last| at > last))
        .then_some(at)
}

impl Member {
    fn pause(&mut self) {
        self.share_id = None;
        self.fix = None;
        self.fix_expired = false;
    }
}

struct Session {
    id: Uuid,
    scope: Scope,
    organizer: Uuid,
    created: DateTime<Utc>,
    expires: DateTime<Utc>,
    deadline: Instant,
    members: Vec<Member>,
}

impl Session {
    fn member(&self, user: Uuid) -> Option<&Member> {
        self.members.iter().find(|m| m.user_id == user)
    }

    fn has_group(&self) -> bool {
        self.members
            .iter()
            .filter(|m| m.status == Status::Joined)
            .count()
            >= 2
    }

    fn pause_if_alone(&mut self) {
        if !self.has_group() {
            self.members.iter_mut().for_each(Member::pause);
        }
    }

    fn prune(&mut self, now: Instant) -> Instant {
        let mut next = self.deadline;
        for member in &mut self.members {
            if let Some(fix) = &member.fix {
                let deadline = fix.at + FIX_TTL;
                if deadline <= now {
                    member.fix = None;
                    member.fix_expired = true;
                } else {
                    next = next.min(deadline);
                }
            }
        }
        next
    }

    fn update(
        &mut self,
        user: Uuid,
        action: Action,
        received: Instant,
        now: Instant,
    ) -> ApiResult<Option<Uuid>> {
        let group = self.has_group();
        let host = user == self.organizer;
        let member = self
            .members
            .iter_mut()
            .find(|m| m.user_id == user)
            .ok_or_else(unavailable)?;
        let joined = member.status == Status::Joined;
        match action {
            Action::Join { .. } if member.status == Status::Invited => {
                member.status = Status::Joined
            }
            Action::Decline { .. } if member.status == Status::Invited => {
                member.status = Status::Declined
            }
            Action::Leave { .. } if joined && !host => {
                member.pause();
                member.status = Status::Left;
                self.pause_if_alone();
            }
            Action::Reinvite {
                invitee_user_ids, ..
            } if host => {
                if !invitee_user_ids.iter().all(|id| {
                    self.member(*id)
                        .is_some_and(|m| matches!(m.status, Status::Declined | Status::Left))
                }) {
                    return Err(stale());
                }
                for m in &mut self.members {
                    if invitee_user_ids.contains(&m.user_id) {
                        m.status = Status::Invited;
                    }
                }
            }
            // A delayed pagehide from another device cannot stop its
            // successor, just as a delayed fix cannot publish on its behalf.
            Action::Pause { share_id, .. } if joined && member.share_id == Some(share_id) => {
                member.pause()
            }
            Action::Share { .. } if joined && group => {
                member.pause();
                member.share_id = Some(Uuid::new_v4());
                return Ok(member.share_id);
            }
            Action::Fix {
                share_id,
                sample_age_ms,
                latitude,
                longitude,
                accuracy,
                heading,
                activity,
                ..
            } if joined && group && member.share_id == Some(share_id) => {
                let previous = member.fix.as_ref().map(|fix| fix.at);
                let Some(at) = fresh_sample_at(received, now, sample_age_ms, previous) else {
                    // The grant is still valid. Return the roster and peers
                    // without revoking sharing or publishing an old position.
                    return Ok(None);
                };
                member.fix_expired = false;
                member.fix = Some(Fix {
                    at,
                    latitude,
                    longitude,
                    accuracy,
                    heading,
                    activity,
                });
            }
            _ => return Err(stale()),
        }
        Ok(None)
    }

    fn summary(&self, user: Uuid) -> JsonValue {
        let joined = self
            .member(user)
            .is_some_and(|m| m.status == Status::Joined);
        let members: Vec<_> = self
            .members
            .iter()
            .filter(|m| joined || m.user_id == user || m.user_id == self.organizer)
            .map(|m| {
                json!({
                    "userId": m.user_id,
                    "name": m.name,
                    "status": m.status,
                    "sharing": joined && m.fix.is_some(),
                })
            })
            .collect();
        json!({
            "sessionId": self.id, "organizerUserId": self.organizer, "previewId": self.scope.preview,
            "previewGeneration": self.scope.generation,
            "previewTitle": self.scope.title, "conversationId": self.scope.conversation,
            "createdAt": self.created, "expiresAt": self.expires, "members": members
        })
    }

    fn peers(&self, user: Uuid, now: Instant) -> (Vec<JsonValue>, Vec<Uuid>) {
        let mut positions = Vec::new();
        let mut expired = Vec::new();
        if !self
            .member(user)
            .is_some_and(|m| m.status == Status::Joined)
        {
            return (positions, expired);
        }
        for m in &self.members {
            if m.user_id == user || m.status != Status::Joined {
                continue;
            }
            if let Some(fix) = &m.fix {
                positions.push(json!({
                    "userId": m.user_id, "latitude": fix.latitude, "longitude": fix.longitude,
                    "accuracy": fix.accuracy, "heading": fix.heading, "activity": fix.activity,
                    "ageMs": now.saturating_duration_since(fix.at).as_millis()
                }));
            } else if m.fix_expired {
                expired.push(m.user_id);
            }
        }
        (positions, expired)
    }

    fn invalidate(&self, events: &EventHub) {
        for m in &self.members {
            events.publish(session_event(
                self.scope.project,
                self.scope.conversation,
                &self.scope.preview,
                m.user_id,
            ));
        }
    }
}

// Membership changes and queued notifications share the same private audience.
fn session_event(project: Uuid, conversation: Uuid, preview: &str, user: Uuid) -> ControllerEvent {
    ControllerEvent {
        kind: "preview.session".into(),
        project_id: Some(project),
        conversation_id: Some(conversation),
        target_user_id: Some(user),
        data: json!({"previewId": preview, "conversationId": conversation}),
        session_id: None,
        run_id: None,
        job_id: None,
        channel: None,
        channels: Vec::new(),
        timestamp: Utc::now(),
    }
}

#[derive(Default)]
pub(super) struct SharedSessions(Mutex<HashMap<String, Session>>);

impl SharedSessions {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Session>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn close(&self, preview: &str) {
        self.lock().remove(preview);
    }

    pub(super) fn sweep(&self, now: Instant) -> Option<Instant> {
        let mut next = None;
        self.lock().retain(|_, room| {
            if room.deadline <= now {
                return false;
            }
            let at = room.prune(now);
            next = Some(next.map_or(at, |t: Instant| at.min(t)));
            true
        });
        next
    }

    fn discover(&self, project: Uuid, conversation: Uuid, user: Uuid) -> Vec<String> {
        let rooms = self.lock();
        let mut visible: Vec<_> = rooms
            .values()
            .filter(|s| {
                s.scope.project == project
                    && s.scope.conversation == conversation
                    && s.member(user).is_some()
            })
            .collect();
        visible.sort_by_key(|s| std::cmp::Reverse(s.created));
        visible
            .into_iter()
            .map(|s| s.scope.preview.clone())
            .collect()
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    // Through the instant used to compute peer age, excluding any later
    // alert work. Studio still counts all remaining response time.
    snapshot_elapsed_ms: u128,
    session: Option<JsonValue>,
    peers: Vec<JsonValue>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    expired_peer_ids: Vec<Uuid>,
    share_id: Option<Uuid>,
    #[serde(skip)]
    alert: Option<alerts::Pending>,
}

async fn session(
    state: &AppState,
    project: Uuid,
    preview: &str,
    user: Uuid,
    action: Option<Action>,
    list_in: Option<Uuid>,
    received: Instant,
) -> ApiResult<Snapshot> {
    let hub = state.follow.shared_sessions();
    // Never hold the relay mutex across I/O. Only IDs leave it for the
    // permission checks. Session IDs fence a racing end and replacement,
    // and a session's selected audience can only shrink.
    let mut users = vec![user];
    let expected = hub.lock().get(preview).map(|s| {
        if s.scope.project == project {
            users.extend(s.members.iter().map(|m| m.user_id).filter(|id| *id != user));
        }
        s.id
    });
    // Each checkout has a health-check round trip. Share the connection
    // only within this request, checking the grant, lease and roster anew.
    let mut db = preview_connection(&state.pool).await?;
    let (scope, runtime) = match Scope::load(&db, state, project, preview).await {
        Ok(scope) => scope,
        Err(error) => {
            drop(db);
            // A stopped runtime cannot later resume an old position stream.
            // A mismatched project or an in-flight replacement cannot cancel it.
            if error.0 == StatusCode::NOT_FOUND {
                let mut rooms = hub.lock();
                if rooms
                    .get(preview)
                    .is_some_and(|s| s.scope.project == project && Some(s.id) == expected)
                {
                    rooms.remove(preview);
                }
            }
            return Err(error);
        }
    };
    if list_in.is_some_and(|id| id != scope.conversation) {
        return Ok(Snapshot::default());
    }
    let inviting = if let Some(Action::Invite {
        conversation_id,
        preview_generation,
        invitee_user_ids,
    }) = &action
    {
        for &id in invitee_user_ids {
            if !users.contains(&id) {
                users.push(id);
            }
        }
        Some((conversation_id, preview_generation, invitee_user_ids))
    } else {
        None
    };
    let allowed = access_on(
        &mut db,
        state,
        project,
        scope.conversation,
        Some(&runtime),
        &users,
    )
    .await?;
    // Release before profile lookups, invitation revalidation or room mutation.
    drop(db);
    let mut candidates = Vec::new();
    if let Some((conversation_id, preview_generation, ids)) = inviting {
        if allowed.get(&user) != Some(&true) || ids.iter().any(|id| !allowed.contains_key(id)) {
            return Err(forbidden(
                "You and everyone invited must have access to this preview and conversation",
            ));
        }
        if *conversation_id != scope.conversation || *preview_generation != scope.generation {
            return Err(stale());
        }
        for &id in std::iter::once(&user).chain(ids) {
            let person = follow::load_person(&state.pool, &id).await;
            candidates.push(Member {
                user_id: id,
                name: person.name,
                status: if id == user {
                    Status::Joined
                } else {
                    Status::Invited
                },
                share_id: None,
                fix: None,
                fix_expired: false,
                notice: None,
            });
        }
        // The pane can be replaced while looking up up to nine profiles.
        let db = preview_connection(&state.pool).await?;
        if Scope::load(&db, state, project, preview).await?.0 != scope {
            return Err(stale());
        }
    }

    let mut rooms = hub.lock();
    let now = Instant::now();
    let snapshot = Snapshot {
        snapshot_elapsed_ms: now.saturating_duration_since(received).as_millis(),
        ..Snapshot::default()
    };
    if rooms.get(preview).map(|s| s.id) != expected {
        return Err(stale());
    }
    if rooms.get(preview).is_some_and(|s| {
        s.scope != scope || s.deadline <= now || allowed.get(&s.organizer) != Some(&true)
    }) {
        rooms.remove(preview);
    }
    if let Some(room) = rooms.get_mut(preview) {
        room.prune(now);
        room.members.retain(|m| allowed.contains_key(&m.user_id));
        room.pause_if_alone();
    }
    if !allowed.contains_key(&user) || scope.grant_expiry <= Utc::now() {
        return Err(unavailable());
    }
    let notify = action.as_ref().is_some_and(Action::changes_membership);
    let intent = alerts::Intent::from_action(action.as_ref(), user);
    let mut share_id = None;
    if inviting.is_some() {
        if rooms.contains_key(preview) {
            return Err(stale());
        }
        if rooms.len() >= MAX_SESSIONS
            || rooms.values().filter(|r| r.organizer == user).count() >= MAX_PER_ORGANIZER
            || rooms
                .values()
                .filter(|r| r.scope.conversation == scope.conversation)
                .count()
                >= MAX_PER_CONVERSATION
        {
            return Err(too_many_requests("Too many active shared sessions"));
        }
        let created = Utc::now();
        let expires = scope
            .grant_expiry
            .min(created + chrono::Duration::hours(MAX_HOURS));
        let deadline = now + (expires - created).to_std().map_err(|_| unavailable())?;
        rooms.insert(
            preview.into(),
            Session {
                id: Uuid::new_v4(),
                scope,
                organizer: user,
                created,
                expires,
                deadline,
                members: candidates,
            },
        );
        state.follow.kick();
    } else if let Some(action) = action {
        let room = rooms.get_mut(preview).ok_or_else(stale)?;
        if room.member(user).is_none() {
            return Err(unavailable());
        }
        if action.session_id() != Some(room.id) {
            return Err(stale());
        }
        if matches!(action, Action::End { .. }) {
            if room.organizer != user {
                return Err(forbidden("Only the organizer can end this session"));
            }
            room.invalidate(&state.events);
            rooms.remove(preview);
            return Ok(snapshot);
        }
        // Subsequent fixes push the deadline out. The existing wake will
        // recalculate it, so no need to wake every other room on every fix.
        let first_fix = matches!(action, Action::Fix { .. })
            && room.member(user).is_some_and(|m| m.fix.is_none());
        share_id = room.update(user, action, received, now)?;
        if first_fix && room.member(user).is_some_and(|m| m.fix.is_some()) {
            state.follow.kick();
        }
    }
    let Some(room) = rooms.get_mut(preview).filter(|r| r.member(user).is_some()) else {
        return Ok(snapshot);
    };
    if notify {
        room.invalidate(&state.events);
    }
    let (peers, expired_peer_ids) = if list_in.is_some() {
        Default::default()
    } else {
        room.peers(user, now)
    };
    Ok(Snapshot {
        alert: intent.and_then(|intent| intent.prepare(room, now)),
        session: Some(room.summary(user)),
        peers,
        expired_peer_ids,
        share_id,
        ..snapshot
    })
}

async fn caller(state: &AppState, headers: &HeaderMap, op: Option<&Action>) -> ApiResult<Uuid> {
    ensure_previews_available(state).await?;
    let user = require_user_session(&authenticate_request(&state.config, headers).await?)?;
    // A burst of fixes or invites must never take away the stop controls.
    let (lane, limit, seconds) = match op {
        Some(Action::Fix { .. }) => ("fix", 20, 5),
        Some(Action::Pause { .. } | Action::Leave { .. } | Action::End { .. }) => ("stop", 30, 10),
        Some(Action::Invite { .. } | Action::Reinvite { .. }) => ("invite", 12, 60),
        Some(_) => ("control", 30, 10),
        None => ("read", 30, 5),
    };
    state
        .rate_limiter
        .enforce(
            format!("preview-session:{lane}:{user}"),
            limit,
            Duration::from_secs(seconds),
        )
        .await
        .map_err(|_| too_many_requests("Slow down and try again"))?;
    Ok(user)
}

fn response<T: Serialize>(result: ApiResult<T>) -> Response {
    let mut response = result.map(Json).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

async fn handle(
    state: AppState,
    path: PreviewPath,
    headers: HeaderMap,
    action: Option<Action>,
) -> ApiResult<Snapshot> {
    let received = Instant::now();
    let user = caller(&state, &headers, action.as_ref()).await?;
    if let Some(op) = &action {
        op.validate(user)?;
    }
    let project = parse_required_uuid(&path.project_id, "projectId")?;
    let preview = parse_preview_id(&path.preview_id)?;
    let mut snapshot = session(&state, project, &preview, user, action, None, received).await?;
    if let Some(alert) = snapshot.alert.take() {
        // The membership change is already visible. A notification outage
        // must never roll it back or make the client replay a Join.
        if !matches!(
            tokio::time::timeout(Duration::from_secs(2), alert.enqueue(&state)).await,
            Ok(Ok(()))
        ) {
            warn!("Could not queue live preview notification");
        }
    }
    Ok(snapshot)
}

pub(super) async fn get(
    State(state): State<AppState>,
    Path(path): Path<PreviewPath>,
    headers: HeaderMap,
) -> Response {
    response(handle(state, path, headers, None).await)
}

pub(super) async fn post(
    State(state): State<AppState>,
    Path(path): Path<PreviewPath>,
    headers: HeaderMap,
    body: Result<Json<Action>, JsonRejection>,
) -> Response {
    let action = match body {
        Ok(Json(action)) => action,
        Err(error) => {
            let message = if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                "Session request too large"
            } else {
                "Invalid session request"
            };
            return response::<Snapshot>(Err(bad_request(message)));
        }
    };
    response(handle(state, path, headers, Some(action)).await)
}

pub(super) async fn list(
    State(state): State<AppState>,
    Path((project, conversation)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> Response {
    response(
        async {
            let user = caller(&state, &headers, None).await?;
            let mut db = preview_connection(&state.pool).await?;
            if !access_on(&mut db, &state, project, conversation, None, &[user])
                .await?
                .contains_key(&user)
            {
                return Err(unavailable());
            }
            drop(db);
            let previews = state
                .follow
                .shared_sessions()
                .discover(project, conversation, user);
            let mut sessions = Vec::new();
            for preview in previews {
                match session(
                    &state,
                    project,
                    &preview,
                    user,
                    None,
                    Some(conversation),
                    Instant::now(),
                )
                .await
                {
                    Ok(snapshot) => sessions.extend(snapshot.session),
                    Err((
                        StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::FORBIDDEN,
                        _,
                    )) => {}
                    Err(error) => return Err(error),
                }
            }
            Ok(json!({ "sessions": sessions }))
        }
        .await,
    )
}

#[cfg(test)]
mod timing_tests {
    use super::*;

    #[test]
    fn sample_lifetime_includes_queue_and_controller_time() {
        let received = Instant::now();
        let now = received + Duration::from_secs(6);
        assert_eq!(fresh_sample_at(received, now, 0, None), Some(received));
        assert_eq!(
            fresh_sample_at(received, now, 1999, None),
            Some(received - Duration::from_millis(1999))
        );
        assert_eq!(fresh_sample_at(received, now, 2000, None), None);
        assert_eq!(fresh_sample_at(received, received + FIX_TTL, 0, None), None);
        assert_eq!(fresh_sample_at(received, now, u64::MAX, None), None);
    }

    #[test]
    fn only_a_newer_sample_can_move_the_expiry_deadline() {
        let first = Instant::now();
        let second = first + Duration::from_secs(1);
        let now = second + Duration::from_secs(1);
        assert_eq!(fresh_sample_at(first, now, 0, Some(second)), None);
        assert_eq!(fresh_sample_at(second, now, 1001, Some(first)), None);
        assert_eq!(fresh_sample_at(second, now, 1000, Some(first)), None);
        assert_eq!(
            fresh_sample_at(second, now, 999, Some(first)),
            Some(first + Duration::from_millis(1))
        );
    }
}
