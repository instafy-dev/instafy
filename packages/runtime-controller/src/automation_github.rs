//! Server-only verification for repository metadata offers. The provisioner
//! supplies an independent selection. No caller-supplied URL, token or API
//! observation enters the controller's decision.
use chrono::{DateTime, Utc};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use reqwest::{redirect::Policy, Client, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GithubTarget {
    #[serde(deserialize_with = "positive_id")]
    pub(crate) app_id: i64,
    #[serde(deserialize_with = "positive_id")]
    pub(crate) installation_id: i64,
    #[serde(deserialize_with = "positive_id")]
    pub(crate) account_id: i64,
    #[serde(deserialize_with = "positive_id")]
    pub(crate) repository_id: i64,
    pub(crate) organization: String,
    pub(crate) repository: String,
}

fn positive_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let n = i64::deserialize(d)?;
    if n > 0 {
        Ok(n)
    } else {
        Err(serde::de::Error::custom("expected a positive identifier"))
    }
}

pub(crate) fn valid_repository(org: &str, repo: &str) -> bool {
    (1..=39).contains(&org.len())
        && !org.starts_with('-')
        && !org.ends_with('-')
        && org.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && (1..=100).contains(&repo.len())
        && !matches!(repo, "." | "..")
        && repo
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

impl GithubTarget {
    fn valid(&self) -> bool {
        let org = &self.organization;
        let repo = &self.repository;
        [
            self.app_id,
            self.installation_id,
            self.account_id,
            self.repository_id,
        ]
        .iter()
        .all(|n| *n > 0)
            && valid_repository(org, repo)
    }

    fn owner(&self, v: &Value) -> bool {
        v["id"].as_i64() == Some(self.account_id)
            && v["type"] == "Organization"
            && v["login"] == self.organization
    }

    fn installation(&self, v: &Value) -> bool {
        v["id"].as_i64() == Some(self.installation_id)
            && v["app_id"].as_i64() == Some(self.app_id)
            && v["target_id"].as_i64() == Some(self.account_id)
            && v["target_type"] == "Organization"
            && v["repository_selection"] == "selected"
            && v.get("suspended_at") == Some(&Value::Null)
            && self.owner(&v["account"])
            && metadata_only(v)
    }

    // GitHub's repository list entries may omit visibility. They must
    // still identify the exact active repository and never contradict
    // the explicit public visibility required from GET /repos.
    fn projected_repo(&self, v: &Value) -> bool {
        v["id"].as_i64() == Some(self.repository_id)
            && v.get("visibility")
                .is_none_or(|visibility| visibility == "public")
            && v["full_name"] == format!("{}/{}", self.organization, self.repository)
            && self.owner(&v["owner"])
            && ["private", "fork", "archived", "disabled"]
                .iter()
                .all(|k| v[*k] == false)
    }
}

fn metadata_only(v: &Value) -> bool {
    v["permissions"] == json!({"metadata":"read"}) && v["events"] == json!([])
}

// Never log or forward provider details. A selected installation fits in one
// page. A Link header or a partial response is insufficient evidence.
async fn read(request: RequestBuilder, expected: StatusCode) -> Result<Value, ()> {
    const MAX: usize = 128 * 1024;
    let mut response = request.send().await.map_err(|_| ())?;
    if response.status() != expected
        || response.headers().contains_key("link")
        || response.content_length().is_some_and(|n| n > MAX as u64)
    {
        return Err(());
    }
    let mut buffer = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if chunk.len() > MAX - buffer.len() {
            return Err(());
        }
        buffer.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buffer).map_err(|_| ())
}

pub(crate) async fn verify(target: &GithubTarget, signing_key: &[u8]) -> Result<(), ()> {
    let now = Utc::now().timestamp();
    let claims = json!({"iat":now-60,"exp":now+300,"iss":target.app_id.to_string()});
    let key = EncodingKey::from_rsa_pem(signing_key).map_err(|_| ())?;
    let jwt = encode(&Header::new(Algorithm::RS256), &claims, &key).map_err(|_| ())?;
    verify_authenticated(target, "https://api.github.com", &jwt).await
}

async fn verify_authenticated(target: &GithubTarget, origin: &str, jwt: &str) -> Result<(), ()> {
    if !target.valid() {
        return Err(());
    }
    // At most seven requests, each bounded through the complete response.
    let api = Client::builder()
        .user_agent("Instafy-automation-connection")
        .no_proxy()
        .https_only(!cfg!(test))
        .redirect(Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|_| ())?;
    let request = |req: RequestBuilder, auth: &str| {
        req.bearer_auth(auth)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2026-03-10")
    };
    let get = |url: &str, auth: &str| read(request(api.get(url), auth), StatusCode::OK);
    let repo = format!(
        "{origin}/repos/{}/{}",
        target.organization, target.repository
    );
    let installation = format!("{repo}/installation");
    let app = get(&format!("{origin}/app"), jwt).await?;
    if app["id"].as_i64() != Some(target.app_id)
        || !target.owner(&app["owner"])
        || !metadata_only(&app)
        || !target.installation(&get(&installation, jwt).await?)
    {
        return Err(());
    }

    // Mint a fresh token with the full installation scope. Filtering to the
    // target repository would let a broader installation pass the inventory.
    let mint = format!(
        "{origin}/app/installations/{}/access_tokens",
        target.installation_id
    );
    let grant = read(request(api.post(mint), jwt), StatusCode::CREATED).await?;
    let token = grant["token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(())?;
    let checked = async {
        let expires = DateTime::parse_from_rfc3339(grant["expires_at"].as_str().ok_or(())?)
            .map_err(|_| ())?;
        // The token response can omit these fields. The app and both
        // installation reads must independently prove the complete scope.
        if expires <= Utc::now()
            || grant
                .get("permissions")
                .is_some_and(|p| p != &json!({"metadata":"read"}))
            || grant
                .get("repository_selection")
                .is_some_and(|s| s != "selected")
        {
            return Err(());
        }
        if let Some(repos) = grant.get("repositories") {
            let [item] = repos.as_array().ok_or(())?.as_slice() else {
                return Err(());
            };
            if !target.projected_repo(item) {
                return Err(());
            }
        }
        let inventory = get(
            &format!("{origin}/installation/repositories?per_page=2"),
            token,
        )
        .await?;
        let [listed] = inventory["repositories"].as_array().ok_or(())?.as_slice() else {
            return Err(());
        };
        if inventory["total_count"].as_i64() != Some(1)
            || inventory
                .get("repository_selection")
                .is_some_and(|s| s != "selected")
            || !target.projected_repo(listed)
        {
            return Err(());
        }
        let current = get(&repo, token).await?;
        if current["visibility"] != "public"
            || !target.projected_repo(&current)
            || !target.installation(&get(&installation, jwt).await?)
        {
            return Err(());
        }
        Ok(())
    }
    .await;

    // Always revoke once we have a token, including on a failed check. An
    // uncertain revocation cannot yield an offer. Never retry a token issue.
    let revoke = request(api.delete(format!("{origin}/installation/token")), token)
        .send()
        .await
        .map_err(|_| ())?;
    if revoke.status() != StatusCode::NO_CONTENT {
        return Err(());
    }
    checked
}

#[cfg(test)]
#[path = "automation_github_tests.rs"]
mod tests;
