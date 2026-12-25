//! The signed-in person's own profile: the name, the picture and the
//! introduction that their teammates see
//! (`GET /projects/:project_id/members/:user_id/profile`).
//!
//! - `GET /me/profile` reads it. The first read makes it, with the name and
//!   the picture that the person's sign-in came with.
//! - `PUT /me/profile` replaces it: all three fields, null for an empty one.
//!
//! Both serve the person's own session only (`require_user_session`), never
//! the service role or a scoped token, and reach only that person's row.

use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::header::CACHE_CONTROL;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Deserializer};
use tokio_postgres::error::SqlState;
use tokio_postgres::GenericClient;
use uuid::Uuid;

use crate::auth::{authenticate_request, require_user_session};
use crate::bug_reports::retry_after_seconds;
use crate::errors::{
    bad_request, database_unavailable, describe_db_error, internal_error, too_many_requests,
    unauthorized, ApiError,
};
use crate::projects::{human_profile_metadata_defaults, HumanProfileResponse};
use crate::state::AppState;

#[cfg(test)]
#[path = "my_profile_tests.rs"]
mod tests;

type Refusal = (StatusCode, Json<ApiError>);

/// Room for a photo: Studio keeps a person's picture in the profile itself, as
/// a data URL.
const MAX_PROFILE_BYTES: usize = 20 * 1024 * 1024;

/// Each press of Save profile sends one save, so a person editing by hand stays far below this.
const PROFILE_SAVES_PER_MINUTE: usize = 10;

/// What the table's `profiles_bio_length` check allows.
const MAX_BIO_CHARACTERS: usize = 500;

pub(crate) fn router() -> Router<AppState> {
    Router::new().route("/me/profile", get(get_my_profile).put(put_my_profile))
}

async fn get_my_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, Refusal> {
    let context = authenticate_request(&state.config, &headers).await?;
    let user_id = require_user_session(&context)?;
    let client = state
        .pool
        .get()
        .await
        .map_err(|error| database_unavailable("Your profile", error))?;
    let profile = match load_profile(&*client, user_id).await? {
        Some(profile) => profile,
        None => {
            make_first_profile(&*client, user_id).await?;
            load_profile(&*client, user_id)
                .await?
                .ok_or_else(|| internal_error("a new profile is not there"))?
        }
    };
    Ok(([(CACHE_CONTROL, "no-store")], Json(profile)))
}

async fn load_profile(
    client: &impl GenericClient,
    user_id: Uuid,
) -> Result<Option<HumanProfileResponse>, Refusal> {
    let row = client
        .query_opt(
            "select full_name, avatar_url, bio from profiles where user_id = $1",
            &[&user_id],
        )
        .await
        .map_err(|error| database_error("failed to load a person's profile", &error))?;
    Ok(row.map(|row| HumanProfileResponse {
        user_id,
        display_name: row.get("full_name"),
        avatar_url: row.get("avatar_url"),
        bio: row.get("bio"),
    }))
}

/// Makes the profile unless there is one by now: another tab may have saved it
/// since the caller looked, and what the person saved stays.
async fn make_first_profile(client: &impl GenericClient, user_id: Uuid) -> Result<(), Refusal> {
    let sign_in = client
        .query_opt(
            "select raw_user_meta_data from auth.users where id = $1",
            &[&user_id],
        )
        .await
        .map_err(|error| database_error("failed to load a person's sign-in", &error))?
        .ok_or_else(account_is_gone)?;
    // Data that can't be read are an error, not a person without a name: the
    // profile that is made here stays.
    let metadata: Option<serde_json::Value> = sign_in
        .try_get(0)
        .map_err(|error| database_error("failed to read a person's sign-in", &error))?;
    let (name, picture) = human_profile_metadata_defaults(&metadata.unwrap_or_default());
    client
        .execute(
            "insert into profiles (user_id, full_name, avatar_url) values ($1, $2, $3)
             on conflict (user_id) do nothing",
            &[&user_id, &name, &picture],
        )
        .await
        .map_err(not_saved)?;
    Ok(())
}

/// All of a profile. A field that is missing is refused, so that a caller that
/// does not know one cannot clear it by accident.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileInput {
    #[serde(deserialize_with = "text_or_null")]
    display_name: Option<String>,
    #[serde(deserialize_with = "text_or_null")]
    avatar_url: Option<String>,
    #[serde(deserialize_with = "text_or_null")]
    bio: Option<String>,
}

fn text_or_null<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(deserializer)
}

async fn put_my_profile(
    State(state): State<AppState>,
    request: Request,
) -> Result<StatusCode, Refusal> {
    // The person and their limit first, so that nobody without a sign-in makes
    // the server read a large body, and nobody with one makes it read many.
    let context = authenticate_request(&state.config, request.headers()).await?;
    let user_id = require_user_session(&context)?;
    if !state.config.dev_mode {
        state
            .rate_limiter
            .enforce(
                format!("profile:user:{user_id}"),
                PROFILE_SAVES_PER_MINUTE,
                Duration::from_secs(60),
            )
            .await
            .map_err(|limit| {
                too_many_requests(format!(
                    "Too many profile saves. Try again in {}s.",
                    retry_after_seconds(limit.retry_after)
                ))
            })?;
    }
    let body = to_bytes(request.into_body(), MAX_PROFILE_BYTES)
        .await
        .map_err(|_| {
            (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(ApiError::new("Your profile must be 20 MB or smaller.")),
            )
        })?;
    let profile: ProfileInput = serde_json::from_slice(&body)
        .map_err(|error| bad_request(format!("invalid profile: {error}")))?;
    if profile
        .bio
        .as_ref()
        .is_some_and(|bio| bio.chars().count() > MAX_BIO_CHARACTERS)
    {
        return Err(bad_request("About must be 500 characters or fewer."));
    }

    let client = state
        .pool
        .get()
        .await
        .map_err(|error| database_unavailable("Your profile", error))?;
    client
        .execute(
            "insert into profiles (user_id, full_name, avatar_url, bio) values ($1, $2, $3, $4)
             on conflict (user_id) do update
               set full_name = excluded.full_name, avatar_url = excluded.avatar_url,
                   bio = excluded.bio",
            &[
                &user_id,
                &profile.display_name,
                &profile.avatar_url,
                &profile.bio,
            ],
        )
        .await
        .map_err(not_saved)?;
    Ok(StatusCode::NO_CONTENT)
}

fn not_saved(error: tokio_postgres::Error) -> Refusal {
    match error.code() {
        Some(&SqlState::FOREIGN_KEY_VIOLATION) => account_is_gone(),
        // PostgreSQL keeps no zero byte in a text.
        Some(&SqlState::CHARACTER_NOT_IN_REPERTOIRE) => {
            bad_request("A profile can't hold a NUL character.")
        }
        _ => database_error("failed to save a person's profile", &error),
    }
}

/// A failure with the reason that a database error's own text leaves out.
fn database_error(context: &str, error: &tokio_postgres::Error) -> Refusal {
    internal_error(format!("{context}: {}", describe_db_error(error)))
}

/// A sign-in outlives its account until it expires.
fn account_is_gone() -> Refusal {
    unauthorized("user session required")
}
