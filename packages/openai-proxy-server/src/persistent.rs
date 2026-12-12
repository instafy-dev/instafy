//! A signed job capability gates Persistent. The controller counts every model
//! send on that job, including ordinary helper calls and retries after a refusal.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::client::sends_tool_controls;
use crate::controller_integration::ControllerIntegration;
use crate::credential_lease::LeasedCredentials;
use crate::proxy_auth::ProxyClaims;

const PERSISTENT_MODEL: &str = "gpt-6.3-astra";
pub(crate) const PERSISTENT_EFFORT: &str = "disabled";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistentJob {
    project_id: Uuid,
    runtime_id: Uuid,
    job_id: Uuid,
    lease_attempt: i32,
    credential_id: Uuid,
    run_id: Uuid,
}

#[derive(Deserialize)]
pub(crate) struct PersistentDecision {
    granted: bool,
    refused: Option<String>,
}

#[derive(Clone)]
pub(crate) struct PersistentRequests {
    controller: ControllerIntegration,
    job: PersistentJob,
    disabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PersistentFailure {
    NotAllowed,
    LimitReached,
    Ended,
    Refused,
    Unavailable,
}

// The Studio recognises LimitReached and Unavailable by these words when Codex keeps
// only the message (packages/frontend/src/screens/studio/components/proxyError.ts).
impl fmt::Display for PersistentFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotAllowed => {
                "Persistent requires an authorized personal OpenAI Responses job on gpt-6.3-astra."
            }
            Self::LimitReached => {
                "This Persistent job reached its limit of 50 model requests. Start a new message to continue."
            }
            Self::Ended => "This Persistent job no longer has an active lease.",
            Self::Refused => {
                "The controller did not grant another model request for this Persistent job."
            }
            Self::Unavailable => {
                "The controller could not confirm the Persistent job's request allowance."
            }
        })
    }
}

impl std::error::Error for PersistentFailure {}

impl PersistentRequests {
    /// Recognize the wire value before normal effort parsing drops unknown strings.
    /// Neither a global override nor a Chat Completions field can opt into this mode.
    pub(crate) fn for_request(
        claims: Option<&ProxyClaims>,
        controller: Option<&ControllerIntegration>,
        payload: &Value,
        responses: bool,
    ) -> Result<Option<Self>, PersistentFailure> {
        let reserved = |value: &Value| {
            value.as_str().is_some_and(|text| {
                text.trim().eq_ignore_ascii_case(PERSISTENT_EFFORT)
                    || text.trim().eq_ignore_ascii_case("persistent")
            })
        };
        let effort = &payload["reasoning"]["effort"];
        let disabled = reserved(effort);
        if reserved(&payload["reasoning_effort"]) || (disabled && effort != PERSISTENT_EFFORT) {
            return Err(PersistentFailure::NotAllowed);
        }
        let Some(claims) = claims.filter(|claims| claims.is_persistent()) else {
            return if disabled {
                Err(PersistentFailure::NotAllowed)
            } else {
                Ok(None)
            };
        };
        if !responses {
            return Err(PersistentFailure::NotAllowed);
        }
        let id = |raw: Option<&str>| {
            raw.and_then(|value| Uuid::parse_str(value).ok())
                .filter(|id| !id.is_nil())
                .ok_or(PersistentFailure::NotAllowed)
        };
        Ok(Some(Self {
            controller: controller.ok_or(PersistentFailure::NotAllowed)?.clone(),
            job: PersistentJob {
                project_id: id(Some(&claims.project_id))?,
                runtime_id: id(claims.runtime_id.as_deref())?,
                job_id: id(claims.job_id.as_deref())?,
                lease_attempt: claims
                    .lease_attempt
                    .and_then(|attempt| i32::try_from(attempt).ok())
                    .filter(|attempt| *attempt > 0)
                    .ok_or(PersistentFailure::NotAllowed)?,
                credential_id: id(claims.credential_id.as_deref())?,
                run_id: id(claims.run_id.as_deref())?,
            },
            disabled,
        }))
    }

    /// Check the actual lease and resolved model on every client construction,
    /// including when the controller renews a rejected credential.
    pub(crate) fn validate(
        &self,
        lease: &LeasedCredentials,
        model: &str,
    ) -> Result<(), PersistentFailure> {
        if lease.pinned_model().is_some()
            || lease.openai_credential_id != Some(self.job.credential_id)
            || !lease
                .credentials
                .endpoint()
                .trim_end_matches('/')
                .ends_with("/responses")
            || !sends_tool_controls(&lease.credentials)
            || (self.disabled && model != PERSISTENT_MODEL)
        {
            return Err(PersistentFailure::NotAllowed);
        }
        Ok(())
    }

    pub(crate) fn effort(&self) -> Option<&'static str> {
        self.disabled.then_some(PERSISTENT_EFFORT)
    }

    pub(crate) async fn claim(&self) -> Result<(), PersistentFailure> {
        let decision = self
            .controller
            .claim_persistent_model_request(&self.job)
            .await
            .map_err(|_| PersistentFailure::Unavailable)?;
        match (decision.granted, decision.refused.as_deref()) {
            (true, None) => Ok(()),
            (false, Some("used")) => Err(PersistentFailure::LimitReached),
            (false, Some("ended")) => Err(PersistentFailure::Ended),
            (false, _) => Err(PersistentFailure::Refused),
            (true, Some(_)) => Err(PersistentFailure::Unavailable),
        }
    }
}
