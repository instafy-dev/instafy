//! Route tests use the same signed users, broker and real project membership
//! rows as the private preview tests. No location needs a real device.

use axum::body::Body;
use axum::http::{header, Request};
use tower::ServiceExt;

use super::tests::{run, Fixture};
use super::*;

struct Room<'a> {
    fixture: &'a Fixture,
    path: String,
    conversation: Uuid,
    generation: String,
}

impl<'a> Room<'a> {
    async fn new(fixture: &'a Fixture, preview: &str) -> anyhow::Result<Self> {
        let path = fixture.path(&format!("/{preview}/view"));
        let (status, view) = fixture
            .request(&fixture.tokens[0], "POST", &path, json!({}))
            .await?;
        assert_eq!(status, StatusCode::OK, "{view}");
        let generation = view["previewGeneration"].as_str().unwrap();
        assert_eq!(generation.len(), 64);
        assert!(generation.bytes().all(|b| b.is_ascii_hexdigit()));
        Ok(Self {
            fixture,
            path: fixture.path(&format!("/{preview}/shared-session")),
            conversation: fixture.conversation,
            generation: generation.to_string(),
        })
    }

    fn invite(&self, users: &[Uuid]) -> JsonValue {
        json!({
            "op": "invite",
            "conversationId": self.conversation,
            "previewGeneration": self.generation,
            "inviteeUserIds": users,
        })
    }

    async fn request(
        &self,
        user: usize,
        body: JsonValue,
        expected: StatusCode,
    ) -> anyhow::Result<JsonValue> {
        let method = if body.is_null() { "GET" } else { "POST" };
        let (status, data) = self
            .fixture
            .request(&self.fixture.tokens[user], method, &self.path, body)
            .await?;
        assert_eq!(status, expected, "{data}");
        Ok(data)
    }

    async fn ok(&self, user: usize, body: JsonValue) -> anyhow::Result<JsonValue> {
        self.request(user, body, StatusCode::OK).await
    }

    async fn one_checkout(&self, user: usize, body: JsonValue) -> anyhow::Result<JsonValue> {
        let pool = &self.fixture.state.pool;
        let before = crate::tests::pool_gets(pool);
        let reply = self.ok(user, body).await?;
        assert_eq!(crate::tests::pool_gets(pool) - before, 1);
        Ok(reply)
    }

    async fn list(&self, user: usize, conversation: Uuid) -> anyhow::Result<JsonValue> {
        let f = self.fixture;
        let path = format!(
            "/projects/{}/conversations/{conversation}/shared-sessions",
            f.project
        );
        let (status, data) = f
            .request(&f.tokens[user], "GET", &path, JsonValue::Null)
            .await?;
        assert_eq!(status, StatusCode::OK, "{data}");
        Ok(data["sessions"].clone())
    }
}

fn op(op: &str, session: &JsonValue) -> JsonValue {
    json!({"op":op,"sessionId":session})
}

fn pause(session: &JsonValue, share: &JsonValue) -> JsonValue {
    json!({"op":"pause","sessionId":session,"shareId":share})
}

fn fix(session: &JsonValue, share: &JsonValue) -> JsonValue {
    json!({"op":"fix","sessionId":session,"shareId":share,"latitude":47.3,"longitude":11.4,
        "accuracy":6.2,"heading":92.0,"activity":"ride"})
}

// Read just this fixture's queue. Dispatching a worker would also claim jobs
// belonging to unrelated tests in the same database.
async fn queued_alert(
    f: &Fixture,
    kind: &str,
    previous: Option<Uuid>,
    recipients: &[Uuid],
) -> anyhow::Result<(Uuid, LiveAlert)> {
    let row = f.state.pool.get().await?.query_one(
        "select e.*, array(select user_id from notification_recipients where event_id=e.id) as recipients
         from notification_events e where project_id=$1 and conversation_id=$2
         and event_name=$3 and id is distinct from $4",
        &[&f.project, &f.conversation, &kind, &previous],
    ).await?;
    assert_eq!(row.get::<_, JsonValue>("payload"), json!({}));
    assert_eq!(row.get::<_, Uuid>("resource_id"), f.conversation);
    let mut actual = row.get::<_, Vec<Uuid>>("recipients");
    let mut expected = recipients.to_vec();
    actual.sort_unstable();
    expected.sort_unstable();
    assert_eq!(actual, expected);
    Ok((
        row.get("id"),
        LiveAlert::from_row(&row).expect("opaque live alert key"),
    ))
}

#[tokio::test]
async fn live_alerts_target_invitees_and_batch_joins_for_the_organizer() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let db = f.state.pool.get().await?;
            for user in &f.users {
                db.execute(
                    "insert into native_push_tokens(user_id,platform,environment,token)
                     values ($1,'ios','sandbox',$2)",
                    &[user, &Uuid::new_v4().simple().to_string()],
                )
                .await?;
            }
            db.execute(
                "insert into notification_preferences(user_id,category,channel,enabled)
                 values ($1,'conversations','apns',false)",
                &[&f.users[2]],
            )
            .await?;
            let data = room.ok(0, room.invite(&f.users[1..3])).await?;
            let session = &data["session"]["sessionId"];
            let (invite_id, invite) =
                queued_alert(&f, "preview.invited", None, &f.users[1..3]).await?;
            let before = crate::tests::pool_gets(&f.state.pool);
            assert!(invite.authorized(&f.state, f.users[1]).await.unwrap());
            assert_eq!(crate::tests::pool_gets(&f.state.pool) - before, 1);
            assert!(!invite.authorized(&f.state, f.users[0]).await.unwrap());
            assert!(!invite.authorized(&f.state, f.users[3]).await.unwrap());

            let mut events = f.state.events.subscribe();
            room.ok(1, op("join", session)).await?;
            room.ok(2, op("join", session)).await?;
            let share = room.ok(1, op("share", session)).await?["shareId"].clone();
            room.ok(1, fix(session, &share)).await?;
            let (join_id, joined) = queued_alert(&f, "preview.joined", None, &f.users[..1]).await?;
            assert!(!invite.authorized(&f.state, f.users[1]).await.unwrap());
            assert!(joined.authorized(&f.state, f.users[0]).await.unwrap());
            assert!(!joined.authorized(&f.state, f.users[1]).await.unwrap());
            let mut notices = 0;
            while let Ok(event) = events.try_recv() {
                if event.data.get("notificationEventId").is_some() {
                    notices += 1;
                    assert_eq!(event.target_user_id, Some(f.users[0]));
                    assert_eq!(
                        event.data,
                        json!({
                            "previewId":preview, "conversationId":f.conversation,
                            "notificationEventId":join_id, "action":"join"
                        })
                    );
                }
            }
            assert_eq!(notices, 1);
            // Both invitees get the in-app notice. Only one enabled APNs.
            let jobs = db
                .query(
                    "select j.user_id, j.event_id, j.channel, j.status,
                        j.next_attempt_at >= e.occurred_at + interval '4 seconds' as deferred
                 from notification_delivery_jobs j join notification_events e on e.id=j.event_id
                 where e.project_id=$1",
                    &[&f.project],
                )
                .await?;
            assert_eq!(jobs.len(), 2);
            let center = crate::notification_platform::router().with_state(f.state.clone());
            for (user, event) in [(0, join_id), (1, invite_id)] {
                let job = jobs
                    .iter()
                    .find(|row| row.get::<_, Uuid>("event_id") == event)
                    .unwrap();
                assert_eq!(job.get::<_, Uuid>("user_id"), f.users[user]);
                assert_eq!(job.get::<_, &str>("channel"), "apns");
                assert_eq!(job.get::<_, &str>("status"), "pending");
                assert!(job.get::<_, bool>("deferred"));
                let (status, page) = f
                    .request_on(
                        &center,
                        &f.tokens[user],
                        "GET",
                        "/me/notifications",
                        JsonValue::Null,
                    )
                    .await?;
                assert_eq!(status, StatusCode::OK, "{page}");
                assert_eq!(page["items"], json!([]));
                assert_eq!(page["unreadCount"], 0);
                // Home's read-all watermark covers the queued event, but Home
                // never presented this alert. Only its own receipt can mute it.
                let (status, ack) = f
                    .request_on(
                        &center,
                        &f.tokens[user],
                        "POST",
                        "/me/notifications/read-all",
                        json!({"before": page["asOf"]}),
                    )
                    .await?;
                assert_eq!(status, StatusCode::OK, "{ack}");
                let receipt = db.query_one(
                    "select r.seen_at is null and r.read_at is null and notification_delivery_authorized(j.id)
                     from notification_recipients r join notification_delivery_jobs j using (event_id,user_id)
                     where r.event_id=$1 and r.user_id=$2",
                    &[&event, &f.users[user]],
                ).await?;
                assert!(receipt.get::<_, bool>(0));
            }
            // The first to join can leave without cancelling the other arrival.
            room.ok(1, op("leave", session)).await?;
            assert!(joined.authorized(&f.state, f.users[0]).await.unwrap());
            room.ok(0, op("end", session)).await?;
            assert!(!joined.authorized(&f.state, f.users[0]).await.unwrap());
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn live_alert_checks_organizer_access_again_after_provider_preparation() -> anyhow::Result<()>
{
    use crate::notifications::{
        revalidate_delivery_endpoint, DeliveryDisposition, PushNotificationPayload,
    };

    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let db = f.state.pool.get().await?;
            let user = f.users[0];
            let token = db.query_one(
                "insert into native_push_tokens(user_id,platform,environment,token)
                 values ($1,'ios','sandbox',$2) returning id, updated_at",
                &[&user, &Uuid::new_v4().simple().to_string()],
            ).await?;
            room.ok(1, room.invite(&[user])).await?;
            let (event_id, alert) = queued_alert(&f, "preview.invited", None, &[user]).await?;
            let lease = Uuid::new_v4();
            db.query_one(
                "update notification_delivery_jobs set status='leased', lease_token=$2,
                 lease_until=clock_timestamp()+interval '90 seconds' where event_id=$1 returning id",
                &[&event_id, &lease],
            ).await?;
            let payload = PushNotificationPayload {
                alert: Some(alert),
                browser_pause: None,
                event_id,
                account_id: user,
                title: "Instafy".into(),
                body: "You have a new notification.".into(),
                url: format!("/studio?projectId={}&conversationControllerId={}", f.project, f.conversation),
            };
            let recheck = || revalidate_delivery_endpoint(
                &f.state, "apns", token.get("id"), lease, &payload, token.get("updated_at"),
            );
            assert!(alert.authorized(&f.state, user).await.unwrap());
            assert_eq!(recheck().await, Ok(()));

            // The recipient retains full chat access and nobody polls the group
            // while the provider request is being prepared.
            db.execute(
                "update project_memberships set role='viewer' where project_id=$1 and user_id=$2",
                &[&f.project, &f.users[1]],
            ).await?;
            assert!(alert.current(&f.state, user));
            let rejected = recheck().await.unwrap_err();
            assert_eq!(rejected.disposition, DeliveryDisposition::Terminal);
            assert_eq!(rejected.code, "delivery_eligibility_changed");
            Ok(())
        })
    }).await
}

#[tokio::test]
async fn live_alerts_expire_and_a_reinvite_cannot_revive_a_declined_alert() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let data = room.ok(0, room.invite(&[f.users[1]])).await?;
            let session = &data["session"]["sessionId"];
            let (id, first) = queued_alert(&f, "preview.invited", None, &f.users[1..2]).await?;
            room.ok(1, op("decline", session)).await?;
            assert!(!first.authorized(&f.state, f.users[1]).await.unwrap());
            room.ok(
                0,
                json!({"op":"reinvite","sessionId":session,"inviteeUserIds":[f.users[1]]}),
            )
            .await?;
            let (_, next) = queued_alert(&f, "preview.invited", Some(id), &f.users[1..2]).await?;
            assert!(!first.authorized(&f.state, f.users[1]).await.unwrap());
            assert!(next.authorized(&f.state, f.users[1]).await.unwrap());
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(180)).await;
            tokio::time::resume();
            assert!(!next.current(&f.state, f.users[1]));
            assert_eq!(
                room.ok(1, JsonValue::Null).await?["session"]["sessionId"],
                *session
            );
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn shared_location_hint_is_scoped_to_one_open() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let mut body = f.open_body(&job, 4173);
            body["sharedLocation"] = json!(true);
            body["serve"] = json!({"argv": ["uw", "host", "."], "cwd": "sites/innsbruck"});
            let (status, created) = f.request(&job.token, "POST", &f.path(""), body).await?;
            assert_eq!(status, StatusCode::CREATED, "{created}");
            let id = created["previewId"].as_str().unwrap();
            let path = f.path(&format!("/{id}"));
            let metadata = f.grant_metadata(id).await?;
            assert_eq!(
                metadata[PREVIEW_TUNNEL_METADATA_KEY]["sharedLocation"],
                true
            );
            let (status, card) = f
                .request(&f.tokens[0], "GET", &path, JsonValue::Null)
                .await?;
            assert_eq!(status, StatusCode::OK, "{card}");
            assert_eq!(card["sharedLocation"], true);
            assert_eq!(card["pageFolder"], "sites/innsbruck");
            assert!(created.get("pageFolder").is_none());
            assert!(created.get("sharedLocation").is_none());
            assert_eq!(
                card["previewGeneration"],
                Room::new(&f, id).await?.generation
            );
            assert!(card.get("conversationId").is_none());
            let (status, list) = f
                .request(&f.tokens[0], "GET", &f.path(""), JsonValue::Null)
                .await?;
            assert_eq!(status, StatusCode::OK, "{list}");
            assert_eq!(list[0]["previewId"], id);
            assert!(list[0].get("pageFolder").is_none());
            assert!(list[0].get("sharedLocation").is_none());
            assert!(list[0].get("previewGeneration").is_none());

            // A plain reopen can reuse the card and tunnel but must drop the hint.
            assert_eq!(f.open(&job).await?, id);
            let metadata = f.grant_metadata(id).await?;
            assert!(metadata[PREVIEW_TUNNEL_METADATA_KEY]
                .get("sharedLocation")
                .is_none());
            let (status, card) = f
                .request(&f.tokens[0], "GET", &path, JsonValue::Null)
                .await?;
            assert_eq!(status, StatusCode::OK, "{card}");
            assert!(card.get("sharedLocation").is_none());
            assert!(card.get("previewGeneration").is_none());
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn session_writes_require_bounded_json_before_creating_a_group() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let invite = room.invite(&[f.users[1]]).to_string();
            let post = |media: &str, body: String| {
                f.app.clone().oneshot(
                    Request::post(&room.path)
                        .header(header::AUTHORIZATION, format!("Bearer {}", f.tokens[0]))
                        .header(header::CONTENT_TYPE, media)
                        .body(Body::from(body))
                        .unwrap(),
                )
            };
            let invalid = "Invalid session request";
            for (media, body, message) in [
                ("text/plain", invite.clone(), invalid),
                ("application/json", "{".to_owned(), invalid),
                (
                    "application/json",
                    format!("{invite:4097}"),
                    "Session request too large",
                ),
            ] {
                let response = post(media, body).await?;
                assert_eq!(response.status(), StatusCode::BAD_REQUEST);
                assert_eq!(
                    response.headers()[header::CACHE_CONTROL],
                    "private, no-store"
                );
                let bytes = axum::body::to_bytes(response.into_body(), 1024).await?;
                assert_eq!(
                    bytes.as_ref(),
                    json!({"message":message}).to_string().as_bytes()
                );
            }
            assert!(room.ok(0, JsonValue::Null).await?["session"].is_null());
            let response =
                post("application/json; charset=utf-8", format!("{invite:4096}")).await?;
            assert_eq!(response.status(), StatusCode::OK);
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn invitation_is_scoped_and_consent_is_per_user_and_generation() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let mut events = f.state.events.subscribe();

            for token in [&job.token, &f.machine_token(&job, f.users[0])?] {
                let (status, _) = f
                    .request(token, "POST", &room.path, room.invite(&[f.users[1]]))
                    .await?;
                assert_eq!(status, StatusCode::UNAUTHORIZED);
            }
            let response = f
                .app
                .clone()
                .oneshot(Request::builder().uri(&room.path).body(Body::empty())?)
                .await?;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert!(response.headers()[header::CACHE_CONTROL]
                .to_str()?
                .contains("no-store"));
            room.request(2, room.invite(&[f.users[1]]), StatusCode::FORBIDDEN)
                .await?;
            room.request(
                0,
                room.invite(&[f.users[1], f.users[3]]),
                StatusCode::FORBIDDEN,
            )
            .await?;
            room.request(0, room.invite(&[f.users[0]]), StatusCode::BAD_REQUEST)
                .await?;
            room.request(
                0,
                room.invite(&[f.users[1], f.users[1]]),
                StatusCode::BAD_REQUEST,
            )
            .await?;
            room.request(
                0,
                room.invite(&[Uuid::new_v4(); 9]),
                StatusCode::BAD_REQUEST,
            )
            .await?;
            assert!(events.try_recv().is_err());

            let data = room.ok(0, room.invite(&[f.users[2]])).await?;
            let session = &data["session"]["sessionId"];
            assert!(session.is_string());
            assert_eq!(data["session"]["previewGeneration"], room.generation);
            assert_eq!(data["session"]["previewTitle"], "Site preview");
            assert_eq!(data["session"]["conversationId"], json!(f.conversation));
            assert_eq!(data["session"]["members"][1]["status"], "invited");
            assert!(data["shareId"].is_null());
            for user in [0, 2] {
                let event = events.try_recv()?;
                assert_eq!(event.kind, "preview.session");
                assert_eq!(event.project_id, Some(f.project));
                assert_eq!(event.conversation_id, Some(f.conversation));
                assert_eq!(event.target_user_id, Some(f.users[user]));
                assert_eq!(
                    event.data,
                    json!({"previewId":preview,"conversationId":f.conversation})
                );
            }
            let (id, _) = queued_alert(&f, "preview.invited", None, &f.users[2..3]).await?;
            let notice = events.try_recv()?;
            assert_eq!(notice.kind, "preview.session");
            assert_eq!(notice.target_user_id, Some(f.users[2]));
            assert_eq!(
                notice.data,
                json!({
                    "previewId":preview, "conversationId":f.conversation,
                    "notificationEventId":id, "action":"invite"
                })
            );
            assert!(events.try_recv().is_err());
            assert_eq!(
                room.list(2, f.conversation).await?[0]["sessionId"],
                *session
            );
            assert_eq!(room.list(1, f.conversation).await?, json!([]));
            assert_eq!(
                room.list(0, f.conversation("public").await?).await?,
                json!([])
            );
            assert!(room.ok(1, JsonValue::Null).await?["session"].is_null());
            room.request(1, op("join", session), StatusCode::NOT_FOUND)
                .await?;
            room.request(3, JsonValue::Null, StatusCode::NOT_FOUND)
                .await?;
            room.request(2, op("share", session), StatusCode::CONFLICT)
                .await?;
            room.request(0, op("share", session), StatusCode::CONFLICT)
                .await?;
            room.request(2, op("join", &json!(Uuid::new_v4())), StatusCode::CONFLICT)
                .await?;
            room.ok(2, op("join", session)).await?;
            room.request(2, op("end", session), StatusCode::FORBIDDEN)
                .await?;
            while events.try_recv().is_ok() {}

            let share = room.ok(0, op("share", session)).await?["shareId"].clone();
            assert!(share.is_string());
            room.request(2, fix(session, &share), StatusCode::CONFLICT)
                .await?;
            let mut invalid = fix(session, &share);
            invalid["userId"] = json!(f.users[2]);
            room.request(0, invalid, StatusCode::BAD_REQUEST).await?;
            // Even the job-to-conversation lookup uses this request's checkout.
            let posted = room.one_checkout(0, fix(session, &share)).await?;
            assert_eq!(posted["peers"], json!([]));
            assert!(posted["shareId"].is_null());
            let received = room.one_checkout(2, JsonValue::Null).await?;
            assert_eq!(received["peers"][0]["userId"], json!(f.users[0]));
            assert_eq!(received["peers"][0]["latitude"], 47.3);
            assert_eq!(received["peers"][0]["activity"], "ride");
            assert!(received["peers"][0]["ageMs"].as_u64().unwrap() < 8000);
            assert!(!received.to_string().contains(share.as_str().unwrap()));
            assert!(!room
                .list(2, f.conversation)
                .await?
                .to_string()
                .contains("latitude"));
            assert!(!room
                .ok(1, JsonValue::Null)
                .await?
                .to_string()
                .contains("latitude"));
            assert!(events.try_recv().is_err());

            room.request(0, op("pause", session), StatusCode::BAD_REQUEST)
                .await?;
            room.ok(0, pause(session, &share)).await?;
            room.request(0, fix(session, &share), StatusCode::CONFLICT)
                .await?;
            assert_eq!(room.ok(2, JsonValue::Null).await?["peers"], json!([]));
            let next = room.ok(0, op("share", session)).await?["shareId"].clone();
            assert_ne!(next, share);
            room.request(0, pause(session, &share), StatusCode::CONFLICT)
                .await?;
            room.request(0, fix(session, &share), StatusCode::CONFLICT)
                .await?;
            room.ok(0, fix(session, &next)).await?;
            f.state
                .follow
                .shared_sessions()
                .sweep(tokio::time::Instant::now() + Duration::from_secs(8));
            assert_eq!(room.ok(2, JsonValue::Null).await?["peers"], json!([]));
            room.ok(0, fix(session, &next)).await?;
            room.ok(0, op("end", session)).await?;
            assert_eq!(room.list(2, f.conversation).await?, json!([]));
            room.request(0, fix(session, &next), StatusCode::CONFLICT)
                .await?;
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn queued_fixes_keep_their_age_and_late_uploads_do_not_rewind_the_group() -> anyhow::Result<()>
{
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let invitation = room.ok(0, room.invite(&[f.users[1]])).await?;
            let session = &invitation["session"]["sessionId"];
            room.ok(1, op("join", session)).await?;
            let grant = room.ok(0, op("share", session)).await?;
            assert!(grant["snapshotElapsedMs"].is_u64());
            let share = &grant["shareId"];
            let mut body = fix(session, share);
            for invalid in [json!(-1), json!(1.5)] {
                body["sampleAgeMs"] = invalid;
                room.request(0, body.clone(), StatusCode::BAD_REQUEST)
                    .await?;
            }
            body["sampleAgeMs"] = json!(8000);
            room.ok(0, body.clone()).await?;
            let empty = room.ok(1, JsonValue::Null).await?;
            assert_eq!(empty["peers"], json!([]));
            assert!(empty.get("expiredPeerIds").is_none());

            body["sampleAgeMs"] = json!(900);
            let posted = room.ok(0, body.clone()).await?;
            body["sampleAgeMs"] = json!(6500);
            body["latitude"] = json!(46.0);
            room.ok(0, body).await?;
            let received = room.ok(1, JsonValue::Null).await?;
            let peer = &received["peers"][0];
            assert_eq!(peer["latitude"], 47.3);
            assert!(peer.get("sampleAgeMs").is_none());
            let elapsed = posted["snapshotElapsedMs"].as_u64().unwrap()
                + received["snapshotElapsedMs"].as_u64().unwrap();
            assert!(peer["ageMs"].as_u64().unwrap() >= 900 + elapsed);

            // A legacy sender can still post, and the same grant remains active.
            let mut legacy = fix(session, share);
            legacy["latitude"] = json!(48.0);
            room.ok(0, legacy).await?;
            assert_eq!(
                room.ok(1, JsonValue::Null).await?["peers"][0]["latitude"],
                48.0
            );
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn expired_peer_ids_are_joined_only_and_clear_on_resume_or_pause() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let invitation = room.ok(0, room.invite(&f.users[1..3])).await?;
            let session = &invitation["session"]["sessionId"];
            room.ok(1, op("join", session)).await?;
            let share = room.ok(1, op("share", session)).await?["shareId"].clone();
            let expire = || {
                f.state
                    .follow
                    .shared_sessions()
                    .sweep(tokio::time::Instant::now() + Duration::from_secs(8));
            };

            // Sharing permission alone does not mean that a fix was ever sent.
            expire();
            let waiting = room.ok(0, JsonValue::Null).await?;
            assert!(waiting.get("expiredPeerIds").is_none());
            room.ok(1, fix(session, &share)).await?;
            expire();
            let expired = room.ok(0, JsonValue::Null).await?;
            assert_eq!(expired["peers"], json!([]));
            assert_eq!(expired["expiredPeerIds"], json!([f.users[1]]));
            assert_eq!(expired["session"]["members"][1]["sharing"], false);
            assert!(!expired.to_string().contains("latitude"));
            assert!(!expired.to_string().contains(share.as_str().unwrap()));
            for other in [1, 2] {
                let snapshot = room.ok(other, JsonValue::Null).await?;
                assert!(snapshot.get("expiredPeerIds").is_none());
            }
            let list = room.list(0, f.conversation).await?;
            assert!(!list.to_string().contains("expiredPeerIds"));

            room.ok(1, fix(session, &share)).await?;
            let resumed = room.ok(0, JsonValue::Null).await?;
            assert_eq!(resumed["peers"][0]["userId"], json!(f.users[1]));
            assert!(resumed.get("expiredPeerIds").is_none());
            expire();
            room.ok(1, pause(session, &share)).await?;
            let paused = room.ok(0, JsonValue::Null).await?;
            assert_eq!(paused["peers"], json!([]));
            assert!(paused.get("expiredPeerIds").is_none());
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn reinvites_never_expand_audience_and_leaving_resets_sharing() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let data = room.ok(0, room.invite(&[f.users[1]])).await?;
            let session = &data["session"]["sessionId"];
            let reinvite = |id| json!({"op":"reinvite","sessionId":session,"inviteeUserIds":[id]});
            room.ok(1, op("decline", session)).await?;
            room.request(1, op("join", session), StatusCode::CONFLICT)
                .await?;
            room.request(0, reinvite(f.users[2]), StatusCode::CONFLICT)
                .await?;
            room.ok(0, reinvite(f.users[1])).await?;
            room.ok(1, op("join", session)).await?;
            room.request(0, reinvite(f.users[1]), StatusCode::CONFLICT)
                .await?;
            let share = room.ok(1, op("share", session)).await?["shareId"].clone();
            room.ok(1, fix(session, &share)).await?;
            let host = room.ok(0, op("share", session)).await?["shareId"].clone();
            room.ok(0, fix(session, &host)).await?;
            assert_eq!(room.ok(1, op("leave", session)).await?["peers"], json!([]));
            assert_eq!(room.ok(0, JsonValue::Null).await?["peers"], json!([]));
            room.ok(0, reinvite(f.users[1])).await?;
            room.ok(1, op("join", session)).await?;
            room.request(1, fix(session, &share), StatusCode::CONFLICT)
                .await?;
            room.request(0, fix(session, &host), StatusCode::CONFLICT)
                .await?;
            f.state
                .follow
                .shared_sessions()
                .sweep(tokio::time::Instant::now() + Duration::from_secs(4 * 3600));
            assert!(room.ok(0, JsonValue::Null).await?["session"].is_null());
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn each_poll_rechecks_both_sides_of_project_and_conversation_access() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let private = f.conversation("private").await?;
            let (status, data) = f
                .open_for(&f.tokens[0], &job, private, 4173, "Private preview")
                .await?;
            assert_eq!(status, StatusCode::CREATED, "{data}");
            let mut room = Room::new(&f, data["previewId"].as_str().unwrap()).await?;
            room.conversation = private;
            room.request(0, room.invite(&[f.users[1]]), StatusCode::FORBIDDEN)
                .await?;
            let db = f.state.pool.get().await?;
            for user in &f.users[1..3] {
                db.execute(
                    "insert into conversation_participants (conversation_id,user_id,role,added_by)
                 values ($1,$2,'member',$3)",
                    &[&private, user, &f.users[0]],
                )
                .await?;
            }
            let data = room.ok(0, room.invite(&f.users[1..3])).await?;
            let session = &data["session"]["sessionId"];
            assert_eq!(
                room.list(1, private).await?[0]["members"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            for user in [1, 2] {
                room.ok(user, op("join", session)).await?;
                let share = room.ok(user, op("share", session)).await?["shareId"].clone();
                room.ok(user, fix(session, &share)).await?;
            }
            assert_eq!(
                room.ok(0, JsonValue::Null).await?["peers"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            db.execute(
                "delete from conversation_participants where conversation_id=$1 and user_id=$2",
                &[&private, &f.users[1]],
            )
            .await?;
            let after = room.one_checkout(0, JsonValue::Null).await?;
            assert_eq!(after["peers"].as_array().unwrap().len(), 1);
            assert_eq!(after["peers"][0]["userId"], json!(f.users[2]));
            room.request(1, JsonValue::Null, StatusCode::NOT_FOUND)
                .await?;
            db.execute(
                "delete from project_memberships where project_id=$1 and user_id=$2",
                &[&f.project, &f.users[2]],
            )
            .await?;
            room.request(2, JsonValue::Null, StatusCode::NOT_FOUND)
                .await?;
            assert_eq!(room.ok(0, JsonValue::Null).await?["peers"], json!([]));
            db.execute(
                "insert into project_memberships(project_id,user_id,role) values ($1,$2,'viewer')",
                &[&f.project, &f.users[2]],
            )
            .await?;
            assert_eq!(room.list(2, private).await?, json!([]));
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn replacement_or_expired_lease_does_not_inherit_the_group() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let first = room.ok(0, room.invite(&[f.users[1]])).await?;
            let session = &first["session"]["sessionId"];
            let (_, invite) = queued_alert(&f, "preview.invited", None, &f.users[1..2]).await?;
            // Same broker id, runtime, lease, job, port, title and path.
            let before = f.grant_metadata(&preview).await?;
            assert_eq!(f.open(&job).await?, preview);
            assert!(!invite.authorized(&f.state, f.users[1]).await.unwrap());
            let after = f.grant_metadata(&preview).await?;
            assert_ne!(
                before[PREVIEW_TUNNEL_METADATA_KEY]["generationId"],
                after[PREVIEW_TUNNEL_METADATA_KEY]["generationId"]
            );
            assert!(room.ok(1, JsonValue::Null).await?["session"].is_null());
            room.request(0, room.invite(&[f.users[1]]), StatusCode::CONFLICT)
                .await?;
            let room = Room::new(&f, &preview).await?;
            let mut wrong_conversation = room.invite(&[f.users[1]]);
            wrong_conversation["conversationId"] = json!(f.conversation("public").await?);
            room.request(0, wrong_conversation, StatusCode::CONFLICT)
                .await?;
            assert!(room.ok(1, JsonValue::Null).await?["session"].is_null());
            room.ok(0, room.invite(&[f.users[1]])).await?;
            room.request(1, op("join", session), StatusCode::CONFLICT)
                .await?;
            let db = f.state.pool.get().await?;
            db.execute(
                "update runtime_leases set status='released',released_at=now() where id=$1",
                &[&job.lease_id],
            )
            .await?;
            room.request(1, JsonValue::Null, StatusCode::NOT_FOUND)
                .await?;
            assert_eq!(room.list(0, f.conversation).await?, json!([]));
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn invalid_fixes_are_refused_and_throttling_allows_pause() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let first = room.ok(0, room.invite(&[f.users[1]])).await?;
            let session = &first["session"]["sessionId"];
            room.ok(1, op("join", session)).await?;
            let share = room.ok(0, op("share", session)).await?["shareId"].clone();
            for (key, value) in [
                ("latitude", json!(-91)),
                ("longitude", json!(181)),
                ("accuracy", json!(101)),
                ("heading", json!(360)),
                ("activity", json!("<img>")),
            ] {
                let mut body = fix(session, &share);
                body[key] = value;
                room.request(0, body, StatusCode::BAD_REQUEST).await?;
            }
            room.ok(0, fix(session, &share)).await?;
            for _ in 0..14 {
                let mut body = fix(session, &share);
                body["accuracy"] = json!(-1);
                room.request(0, body, StatusCode::BAD_REQUEST).await?;
            }
            room.request(0, fix(session, &share), StatusCode::TOO_MANY_REQUESTS)
                .await?;
            room.ok(0, pause(session, &share)).await?;
            assert_eq!(room.ok(1, JsonValue::Null).await?["peers"], json!([]));
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn organizer_losing_write_or_preview_visibility_ends_the_session() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            room.ok(1, room.invite(&[f.users[0]])).await?;
            let (_, invite) = queued_alert(&f, "preview.invited", None, &f.users[..1]).await?;
            assert!(invite.authorized(&f.state, f.users[0]).await.unwrap());
            let db = f.state.pool.get().await?;
            db.execute(
                "update project_memberships set role='viewer' where project_id=$1 and user_id=$2",
                &[&f.project, &f.users[1]],
            )
            .await?;
            assert!(!invite.authorized(&f.state, f.users[0]).await.unwrap());
            assert!(room.ok(0, JsonValue::Null).await?["session"].is_null());
            room.ok(0, room.invite(&[f.users[1]])).await?;
            let private = json!({
                "_instafySelfHostedAccess": {"mode": "private", "ownerUserId": f.users[1]},
            });
            db.execute(
                "update runtimes set capabilities=$1 where id=$2",
                &[&private, &job.runtime_id],
            )
            .await?;
            room.request(0, JsonValue::Null, StatusCode::NOT_FOUND)
                .await?;
            assert_eq!(room.list(1, f.conversation).await?, json!([]));
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn reconnecting_cannot_restore_a_paused_or_revoked_share() -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let url = format!("http://{}{}", listener.local_addr()?, room.path);
            let app = f.app.clone();
            let _server = crate::tests::spawn_aborting(async move {
                axum::serve(listener, app)
                    .await
                    .expect("serve preview routes");
            });
            // Every request opens a new connection. Only signed user identity
            // and explicit, still-current grants can cross a reconnect.
            let client = reqwest::Client::builder()
                .no_proxy()
                .pool_max_idle_per_host(0)
                .timeout(Duration::from_secs(10))
                .build()?;
            let request = async |user: usize, body: JsonValue, status: u16| {
                let request = if body.is_null() {
                    client.get(&url)
                } else {
                    client.post(&url).json(&body)
                };
                let response = request.bearer_auth(&f.tokens[user]).send().await?;
                assert_eq!(response.status().as_u16(), status);
                assert_eq!(response.headers()["cache-control"], "private, no-store");
                response.json::<JsonValue>().await
            };
            let invite = request(0, room.invite(&[f.users[1]]), 200).await?;
            let session = &invite["session"]["sessionId"];
            let joined = request(1, op("join", session), 200).await?;
            assert!(joined["shareId"].is_null());
            assert_eq!(joined["peers"], json!([]));
            let grant = request(1, op("share", session), 200).await?;
            let share = &grant["shareId"];
            request(1, fix(session, share), 200).await?;
            let live = request(0, JsonValue::Null, 200).await?;
            assert_eq!(live["peers"][0]["userId"], json!(f.users[1]));
            request(1, pause(session, share), 200).await?;
            request(1, fix(session, share), 409).await?;
            assert_eq!(request(0, JsonValue::Null, 200).await?["peers"], json!([]));

            let grant = request(1, op("share", session), 200).await?;
            let share = &grant["shareId"];
            request(1, fix(session, share), 200).await?;
            let db = f.state.pool.get().await?;
            let policy =
                json!({"_instafySelfHostedAccess": {"mode": "private", "ownerUserId": f.users[0]}});
            db.execute(
                "update runtimes set capabilities=$1 where id=$2",
                &[&policy, &job.runtime_id],
            )
            .await?;
            assert_eq!(request(0, JsonValue::Null, 200).await?["peers"], json!([]));
            request(1, fix(session, share), 404).await?;
            db.execute(
                "update runtimes set capabilities='{}' where id=$1",
                &[&job.runtime_id],
            )
            .await?;
            request(1, fix(session, share), 404).await?;
            assert!(request(1, JsonValue::Null, 200).await?["session"].is_null());
            Ok(())
        })
    })
    .await
}

#[tokio::test]
async fn session_discovery_alerts_and_tab_shares_require_the_owning_controller(
) -> anyhow::Result<()> {
    run(|f| {
        Box::pin(async move {
            // Same database, signing keys, event hub and broker, separate controllers.
            let mut other = f.state.clone();
            other.follow = FollowHub::new(other.events.clone(), None);
            let peer = router().with_state(other.clone());
            let job = f.job(None).await?;
            let preview = f.open(&job).await?;
            let room = Room::new(&f, &preview).await?;
            room.ok(0, room.invite(&[f.users[1]])).await?;
            let (_, alert) = queued_alert(&f, "preview.invited", None, &f.users[1..2]).await?;
            assert!(alert.authorized(&f.state, f.users[1]).await.unwrap());
            assert!(!alert.authorized(&other, f.users[1]).await.unwrap());
            let (status, data) = f
                .request_on(&peer, &f.tokens[1], "GET", &room.path, JsonValue::Null)
                .await?;
            assert_eq!(status, StatusCode::OK);
            assert!(data["session"].is_null());
            assert!(room.ok(1, JsonValue::Null).await?["session"].is_object());

            let tabs = crate::browser_shares::router().with_state(f.state.clone());
            let other_tabs = crate::browser_shares::router().with_state(other);
            let path = format!("/projects/{}/browser-shares", f.project);
            let selected =
                json!({"audience":"selected","mode":"view","viewerUserIds":[f.users[1]]});
            let (status, tab) = f
                .request_on(&tabs, &f.tokens[0], "POST", &path, selected)
                .await?;
            assert_eq!(status, StatusCode::OK);
            let viewers = format!("{path}/{}/viewers", tab["id"].as_str().unwrap());
            for (router, expected) in [
                (&other_tabs, StatusCode::NOT_FOUND),
                (&tabs, StatusCode::OK),
            ] {
                let (status, _) = f
                    .request_on(router, &f.tokens[0], "GET", &viewers, JsonValue::Null)
                    .await?;
                assert_eq!(status, expected);
            }
            Ok(())
        })
    })
    .await
}
