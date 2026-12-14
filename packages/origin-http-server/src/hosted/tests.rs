//! Gateway tests against real git: a bare canonical repository per space
//! (reached through a `file://` base URL), the gateway's own mirror cache,
//! and a plain clone standing in for the runtimes that push to canonical.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use uuid::Uuid;

use super::cache::{
    evict_for_space, plan_eviction, Freshness, MirrorCache, MirrorStat, EVICT_IDLE_AFTER,
};
use crate::config::ServerConfig;
use crate::test_support::git_in;

/// A space whose canonical repository is a bare repository on disk.
pub(super) struct HostedScenario {
    _dir: tempfile::TempDir,
    /// The gateway's workspace root.
    pub root: PathBuf,
    /// The folder of canonical repositories (`<id>.git`).
    pub canonical: PathBuf,
    pub project: Uuid,
    /// A clone that pushes to canonical, as a runtime would.
    pub work: PathBuf,
    pub config: ServerConfig,
}

impl HostedScenario {
    /// A space whose canonical repository exists but has no `main` yet.
    pub(super) fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("root");
        let canonical = base.join("canonical");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&canonical).unwrap();
        let project = Uuid::new_v4();
        let remote = canonical.join(format!("{project}.git"));
        git_in(
            &base,
            &[
                "init",
                "--bare",
                "-q",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        let work = base.join("work");
        git_in(&base, &["init", "-q", "-b", "main", work.to_str().unwrap()]);
        git_in(&work, &["config", "user.name", "Runtime"]);
        git_in(&work, &["config", "user.email", "agent@instafy.dev"]);
        let config = ServerConfig {
            project_id: project,
            origin_id: Uuid::nil(),
            workspace_root: root.clone(),
            git_remote_url: None,
            git_remote_base_url: Some(format!("file://{}", canonical.display())),
            git_branch: "main".into(),
            git_remote_name: "origin".into(),
            git_author_name: "instafy-origin".into(),
            git_author_email: "gateway@instafy.dev".into(),
            bind_host: "127.0.0.1".into(),
            bind_port: 0,
            controller_base_url: "http://127.0.0.1:1/".parse().unwrap(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: "http://127.0.0.1:1/jwks".parse().unwrap(),
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(30),
            max_archive_bytes: 16 * 1024 * 1024,
            staging_base: None,
            multi_tenant: true,
            hosted_checkout: false,
        };
        Self {
            _dir: dir,
            root,
            canonical,
            project,
            work,
            config,
        }
    }

    /// The canonical repository of the space.
    pub(super) fn remote(&self) -> PathBuf {
        self.canonical.join(format!("{}.git", self.project))
    }

    /// Commit `files` (`None` deletes) in the runtime clone on top of
    /// canonical `main` and push it there; returns the commit.
    pub(super) fn push(&self, files: &[(&str, Option<&[u8]>)], message: &str) -> String {
        runtime_push(&self.work, &self.remote(), files, message)
    }

    /// A handle for pushing from outside the scenario (a push hook).
    pub(super) fn runtime(&self) -> (PathBuf, PathBuf) {
        (self.work.clone(), self.remote())
    }
}

/// Commit `files` (`None` deletes) in the runtime clone `work` on top of
/// `remote`'s `main` and push it there; returns the commit.
pub(super) fn runtime_push(
    work: &Path,
    remote: &Path,
    files: &[(&str, Option<&[u8]>)],
    message: &str,
) -> String {
    let remote = remote.to_str().unwrap();
    let heads = git_in(work, &["ls-remote", "--heads", remote, "main"]);
    if !heads.is_empty() {
        git_in(work, &["fetch", "-q", remote, "main"]);
        git_in(work, &["reset", "-q", "--hard", "FETCH_HEAD"]);
    }
    for (path, content) in files {
        let target = work.join(path);
        match content {
            Some(bytes) => {
                std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                std::fs::write(&target, bytes).unwrap();
                git_in(work, &["add", "-f", "--", path]);
            }
            None => {
                git_in(work, &["rm", "-q", "--", path]);
            }
        }
    }
    git_in(work, &["commit", "-q", "--allow-empty", "-m", message]);
    git_in(work, &["push", "-q", remote, "HEAD:refs/heads/main"]);
    git_in(work, &["rev-parse", "HEAD"])
}

impl HostedScenario {
    /// Put `path` in the index of the runtime clone as `mode` naming
    /// `oid` (links and submodules), then commit and push.
    pub(super) fn push_entry(&self, path: &str, mode: &str, oid: &str, message: &str) -> String {
        self.sync_work();
        let info = format!("{mode},{oid},{path}");
        git_in(&self.work, &["update-index", "--add", "--cacheinfo", &info]);
        self.commit_and_push(message)
    }

    /// A blob holding `content` in the runtime clone.
    pub(super) fn blob(&self, content: &str) -> String {
        let output = crate::test_support::git_output(
            &self.work,
            &["hash-object", "-w", "--stdin"],
            Some(content.as_bytes()),
        );
        assert!(output.status.success());
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    pub(super) fn sync_work(&self) {
        let remote = self.remote();
        let remote = remote.to_str().unwrap();
        let heads = git_in(&self.work, &["ls-remote", "--heads", remote, "main"]);
        if !heads.is_empty() {
            git_in(&self.work, &["fetch", "-q", remote, "main"]);
            git_in(&self.work, &["reset", "-q", "--hard", "FETCH_HEAD"]);
        }
    }

    fn commit_and_push(&self, message: &str) -> String {
        git_in(
            &self.work,
            &["commit", "-q", "--allow-empty", "-m", message],
        );
        let remote = self.remote();
        git_in(
            &self.work,
            &[
                "push",
                "-q",
                remote.to_str().unwrap(),
                "HEAD:refs/heads/main",
            ],
        );
        git_in(&self.work, &["rev-parse", "HEAD"])
    }

    /// Point `reference` on canonical at `target` (a commit or tag in the
    /// runtime clone).
    pub(super) fn push_ref(&self, target: &str, reference: &str) {
        let remote = self.remote();
        let spec = format!("{target}:{reference}");
        git_in(&self.work, &["push", "-q", remote.to_str().unwrap(), &spec]);
    }

    /// A commit of `files` on top of canonical `main` that is not pushed
    /// to `main` (unsaved work for a recovery ref), with `message`.
    pub(super) fn side_commit(&self, files: &[(&str, &[u8])], message: &str) -> String {
        self.sync_work();
        for (path, content) in files {
            let target = self.work.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(&target, content).unwrap();
            git_in(&self.work, &["add", "--", path]);
        }
        git_in(&self.work, &["commit", "-q", "-m", message]);
        let commit = git_in(&self.work, &["rev-parse", "HEAD"]);
        git_in(&self.work, &["reset", "-q", "--hard", "HEAD~1"]);
        commit
    }

    /// An empty commit on `main` made as `name <email>` (author and
    /// committer) with `message`, pushed.
    pub(super) fn push_as(&self, name: &str, email: &str, message: &str) -> String {
        self.sync_work();
        let name = format!("user.name={name}");
        let email = format!("user.email={email}");
        git_in(
            &self.work,
            &[
                "-c",
                &name,
                "-c",
                &email,
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                message,
            ],
        );
        let remote = self.remote();
        git_in(
            &self.work,
            &[
                "push",
                "-q",
                remote.to_str().unwrap(),
                "HEAD:refs/heads/main",
            ],
        );
        git_in(&self.work, &["rev-parse", "HEAD"])
    }

    /// Canonical `main`, if any.
    pub(super) fn canonical_main(&self) -> Option<String> {
        let output = crate::test_support::git_output(
            &self.remote(),
            &["rev-parse", "--verify", "--quiet", "refs/heads/main"],
            None,
        );
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    pub(super) fn open_cache(&self) -> MirrorCache {
        MirrorCache::open(
            &self.root,
            Arc::new(self.config.clone()),
            reqwest::Client::new(),
            u64::MAX,
        )
        .unwrap()
    }

    /// The mirror of this space in the cache.
    pub(super) fn mirror(&self) -> PathBuf {
        self.root
            .join(".git-cache")
            .join(format!("{}.git", self.project))
    }
}

/// Canonical reached over smart HTTP, as the gateway reaches it in
/// production: `git http-backend` behind a small server over the folder of
/// canonical repositories. With [`Self::cut_after`] set, the answer to a
/// fetch's `git-upload-pack` request that is longer than that stops after
/// that many bytes, as a connection dropped part way through a pack does.
pub(super) struct SmartHttpCanonical {
    /// The base URL to put in `git_remote_base_url`.
    pub base_url: String,
    shared: Arc<SmartHttpShared>,
    server: tokio::task::JoinHandle<()>,
}

struct SmartHttpShared {
    root: PathBuf,
    cut_after: std::sync::atomic::AtomicUsize,
    cuts: std::sync::atomic::AtomicUsize,
}

impl Drop for SmartHttpCanonical {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl SmartHttpCanonical {
    pub(super) async fn start(root: &Path) -> Self {
        use std::sync::atomic::AtomicUsize;
        let shared = Arc::new(SmartHttpShared {
            root: root.to_path_buf(),
            cut_after: AtomicUsize::new(0),
            cuts: AtomicUsize::new(0),
        });
        let app = axum::Router::new()
            .fallback(smart_http_backend)
            .with_state(shared.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base_url: format!("http://{address}"),
            shared,
            server,
        }
    }

    /// Cut every later pack answer after `bytes` (0: never).
    pub(super) fn cut_after(&self, bytes: usize) {
        self.shared
            .cut_after
            .store(bytes, std::sync::atomic::Ordering::SeqCst);
    }

    /// How many answers were cut so far.
    pub(super) fn cuts(&self) -> usize {
        self.shared.cuts.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// One request to [`SmartHttpCanonical`]: run `git http-backend` as a CGI
/// program and answer what it printed.
async fn smart_http_backend(
    axum::extract::State(shared): axum::extract::State<Arc<SmartHttpShared>>,
    request: axum::extract::Request,
) -> axum::response::Response {
    use std::io::Write as _;
    use std::sync::atomic::Ordering;

    let (parts, body) = request.into_parts();
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let path = parts.uri.path().to_string();
    let pack_answer =
        parts.method == axum::http::Method::POST && path.ends_with("/git-upload-pack");
    let mut command = crate::test_support::plain_git();
    command
        .arg("http-backend")
        .env("GIT_PROJECT_ROOT", &shared.root)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("PATH_INFO", &path)
        .env("REQUEST_METHOD", parts.method.as_str())
        .env("QUERY_STRING", parts.uri.query().unwrap_or(""))
        .env("CONTENT_TYPE", header("content-type").unwrap_or_default())
        .env("CONTENT_LENGTH", body.len().to_string())
        .env("REMOTE_ADDR", "127.0.0.1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if let Some(encoding) = header("content-encoding") {
        command.env("HTTP_CONTENT_ENCODING", encoding);
    }
    if let Some(protocol) = header("git-protocol") {
        command.env("GIT_PROTOCOL", protocol);
    }
    let output = tokio::task::spawn_blocking(move || {
        let mut child = command.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let writer = std::thread::spawn(move || {
            let _ = stdin.write_all(&body);
        });
        let output = child.wait_with_output().unwrap();
        writer.join().unwrap();
        output.stdout
    })
    .await
    .unwrap();

    // A CGI answer: header lines, an empty line, the body.
    let split = output
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|at| (at, at + 4))
        .or_else(|| {
            output
                .windows(2)
                .position(|window| window == b"\n\n")
                .map(|at| (at, at + 2))
        })
        .unwrap_or((output.len(), output.len()));
    let head = String::from_utf8_lossy(&output[..split.0]).to_string();
    let data = output[split.1..].to_vec();
    let mut builder = axum::http::Response::builder();
    for line in head.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("status") {
            let code = value.split_whitespace().next().unwrap_or("200");
            builder = builder.status(code.parse::<u16>().unwrap_or(200));
        } else {
            builder = builder.header(name.trim(), value);
        }
    }
    let cut_after = shared.cut_after.load(Ordering::SeqCst);
    if pack_answer && cut_after > 0 && data.len() > cut_after {
        shared.cuts.fetch_add(1, Ordering::SeqCst);
        // The whole length is promised and only part of it sent (and
        // flushed) before the connection is dropped: the client sees it
        // close mid-transfer.
        let sent = axum::body::Bytes::copy_from_slice(&data[..cut_after]);
        let chunks = futures_util::stream::unfold(Some(sent), |sent| async move {
            match sent {
                Some(sent) => Some((Ok(sent), None)),
                None => {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let cut = std::io::Error::new(std::io::ErrorKind::ConnectionReset, "cut off");
                    Some((Err::<axum::body::Bytes, _>(cut), None))
                }
            }
        });
        return builder
            .header("content-length", data.len().to_string())
            .body(axum::body::Body::from_stream(chunks))
            .unwrap();
    }
    builder.body(axum::body::Body::from(data)).unwrap()
}

/// `count` bytes git cannot compress much (a fixed pseudo-random sequence
/// from `seed`).
pub(super) fn noise(seed: u64, count: usize) -> Vec<u8> {
    let mut state = seed
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407);
    (0..count)
        .map(|_| {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 33) as u8
        })
        .collect()
}

fn set_last_use(mirror: &Path, at: SystemTime) {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(mirror.join("instafy-last-use"))
        .unwrap();
    file.set_modified(at).unwrap();
}

// ---------------------------------------------------------------------------
// The mirror cache.
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_space_reads_as_no_main_until_canonical_has_one() {
    let sc = HostedScenario::new();
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);

    let main = cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap();
    assert_eq!(main, None);
    assert!(sc.mirror().join("HEAD").is_file(), "the mirror exists");

    let pushed = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let main = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(pushed.as_str()));
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_reads_share_a_fetch_and_writes_always_get_a_new_one() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);

    // Concurrent reads join one fetch.
    let reads = (0..6)
        .map(|_| {
            let cache = cache.clone();
            let project = sc.project;
            tokio::spawn(async move {
                let lease = cache.lease(project);
                cache
                    .resolve_main(&lease, Freshness::Coalesced, None)
                    .await
                    .unwrap()
            })
        })
        .collect::<Vec<_>>();
    for read in reads {
        assert_eq!(read.await.unwrap().as_deref(), Some(first.as_str()));
    }
    assert_eq!(cache.fetches_started(), 1);

    // A read right after reuses that fetch, even though canonical moved.
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");
    let main = cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(first.as_str()));
    assert_eq!(cache.fetches_started(), 1);

    // A write never does.
    let main = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(second.as_str()));
    assert_eq!(cache.fetches_started(), 2);

    // After the window a read fetches again.
    let third = sc.push(&[("README.md", Some(b"three\n"))], "third");
    tokio::time::sleep(Duration::from_millis(2100)).await;
    let main = cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(third.as_str()));
    assert_eq!(cache.fetches_started(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_fetch_answers_retry_later_and_finishes_on_its_own() {
    let sc = HostedScenario::new();
    let pushed = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let mut cache = sc
        .open_cache()
        .with_waits(Duration::from_millis(100), Duration::from_millis(100));
    cache.test_fetch_delay = Some(Duration::from_millis(600));
    let cache = Arc::new(cache);

    let lease = cache.lease(sc.project);
    let error = cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap_err();
    let response = axum::response::IntoResponse::into_response(error);
    assert_eq!(
        response.status(),
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        response
            .headers()
            .get(axum::http::header::RETRY_AFTER)
            .unwrap(),
        "2"
    );
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "fetch_pending");
    drop(lease);

    // The fetch went on without anyone waiting for it.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let local = git_in(&sc.mirror(), &["rev-parse", "refs/heads/main"]);
    assert_eq!(local, pushed);
    assert_eq!(cache.fetches_started(), 1);
}

/// No caller waits for a space's first clone longer than its client
/// waits for the answer (the controller's managed-files reads 20 s, its
/// import status checks 30 s, a browser's save): every caller, plain read
/// or write, is told `fetch_pending` within the fetch wait, and the clone
/// goes on in the background.
#[test]
fn a_first_clone_never_outlasts_the_callers_that_wait() {
    assert!(super::cache::FETCH_WAIT <= Duration::from_secs(10));
    assert!(super::cache::FIRST_CLONE_WAIT <= Duration::from_secs(10));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_clone_answers_every_caller_early_and_goes_on() {
    let sc = HostedScenario::new();
    let pushed = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let mut cache = sc
        .open_cache()
        .with_waits(Duration::from_millis(100), Duration::from_millis(200));
    cache.test_fetch_delay = Some(Duration::from_millis(1500));
    let cache = Arc::new(cache);

    for freshness in [Freshness::Coalesced, Freshness::Fresh] {
        let lease = cache.lease(sc.project);
        let started = std::time::Instant::now();
        let error = cache
            .resolve_main(&lease, freshness, None)
            .await
            .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(1), "{freshness:?}");
        assert!(super::cache::is_fetch_pending(&error), "{error:?}");
    }
    // The clone went on without anyone waiting for it.
    tokio::time::sleep(Duration::from_millis(3500)).await;
    let lease = cache.lease(sc.project);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap()
            .as_deref(),
        Some(pushed.as_str())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreachable_canonical_is_an_error_and_never_old_data() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "first");
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);
    cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap();

    // Canonical goes away: the mirror still has main, but a fresh read
    // must not be served from it.
    let moved = sc.canonical.with_extension("moved");
    std::fs::rename(&sc.canonical, &moved).unwrap();
    let error = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap_err();
    let response = axum::response::IntoResponse::into_response(error);
    assert_eq!(response.status(), axum::http::StatusCode::BAD_GATEWAY);
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "canonical_unreachable");
    // The message names neither the repository nor its address.
    assert!(!body.to_string().contains(".git"), "{body}");
    // Not the mirror's fault: it stays as it was.
    assert!(sc.mirror().join("refs/heads/main").is_file());
    std::fs::rename(&moved, &sc.canonical).unwrap();
}

/// A git killed while it moved a mirror's `main` (out of memory, a stop
/// that ran out of time) leaves `main.lock`, which refuses every later
/// fetch. The mirror is thrown away and fetched again at once; a server
/// that starts clears such locks before anything runs.
#[tokio::test(flavor = "multi_thread")]
async fn a_mirror_broken_on_disk_is_made_again() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap()
            .as_deref(),
        Some(first.as_str())
    );
    let lock = sc.mirror().join("refs/heads/main.lock");
    std::fs::write(&lock, format!("{first}\n")).unwrap();
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap()
            .as_deref(),
        Some(second.as_str())
    );
    assert!(!lock.exists());
    drop(lease);
    drop(cache);

    // Locks left in a mirror are gone once the server starts again, and
    // nothing else is touched.
    let fetched = sc.mirror().join("refs/instafy/fetched/n1");
    std::fs::create_dir_all(&fetched).unwrap();
    let left = [
        lock.clone(),
        sc.mirror().join("packed-refs.lock"),
        sc.mirror().join("config.lock"),
        fetched.join("x.lock"),
    ];
    for path in &left {
        std::fs::write(path, "x\n").unwrap();
    }
    let cache = Arc::new(sc.open_cache());
    for path in &left {
        assert!(!path.exists(), "{path:?}");
    }
    assert!(fetched.is_dir());
    let lease = cache.lease(sc.project);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap()
            .as_deref(),
        Some(second.as_str())
    );
}

/// Whether the mirror at `mirror` is there and holds no `main` (and no
/// lock): one just made, not yet cloned into.
fn made_empty(mirror: &Path) -> bool {
    mirror.join("HEAD").is_file()
        && !mirror.join("refs/heads/main.lock").exists()
        && !mirror.join("refs/heads/main").exists()
        && !mirror.join("packed-refs").exists()
}

/// Wait (at most 30 s) until `done` holds.
async fn until(what: &str, done: impl Fn() -> bool) {
    let started = std::time::Instant::now();
    while !done() {
        assert!(started.elapsed() < Duration::from_secs(30), "{what}");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

/// A fetch that finds the mirror damaged throws it away and clones it
/// again. While the new mirror is empty, plain reads, even within the
/// window in which they reuse the fetch before it, wait for the clone:
/// a file of the space is never answered absent, its listing never empty,
/// its history never blank.
#[tokio::test(flavor = "multi_thread")]
async fn a_mirror_being_made_again_is_never_read_as_an_empty_space() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve_with_cache(
        &sc,
        |mut cache| {
            // The new mirror stays empty a while before it is cloned into,
            // and the fetch before counts as recent however slow the
            // machine is.
            cache.test_remake_delay = Some(Duration::from_secs(2));
            cache.with_coalesce_window(Duration::from_secs(600))
        },
        |state| state,
    )
    .await;
    let read = get(&served, "/files/README.md").await;
    assert_eq!(read.status, 200);
    assert_eq!(read.rev().as_deref(), Some(first.as_str()));

    // A lock a killed git left, and a new version on canonical: the next
    // fetch fails on the lock and makes the mirror again.
    let lock = sc.mirror().join("refs/heads/main.lock");
    std::fs::write(&lock, format!("{first}\n")).unwrap();
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");
    let sync = {
        let base = served.base.clone();
        tokio::spawn(async move {
            let response = reqwest::Client::new()
                .post(format!("{base}/git/sync"))
                .json(&serde_json::json!({}))
                .send()
                .await
                .unwrap();
            let status = response.status().as_u16();
            let body: serde_json::Value = response.json().await.unwrap();
            (status, body)
        })
    };
    let mirror = sc.mirror();
    until("the mirror was not made again", || made_empty(&mirror)).await;

    let answer = get(&served, "/files/README.md").await;
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(answer.rev().as_deref(), Some(second.as_str()));
    assert_eq!(decoded(&answer), b"two\n");
    let answer = get(&served, "/entries").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.rev().as_deref(), Some(second.as_str()));
    assert!(
        answer.json().to_string().contains("README.md"),
        "{}",
        answer.json()
    );
    let answer = get(&served, "/git/history").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.json()["entries"][0]["commit"], second.as_str());
    let (status, body) = sync.await.unwrap();
    assert_eq!((status, body["rev"].as_str()), (200, Some(second.as_str())));
}

/// The cache removed while the server runs, and made again (empty) by a
/// read that names a version: a plain read within the window in which it
/// would reuse the fetch before waits for the one that fills the new
/// mirror instead of reading it empty.
#[tokio::test(flavor = "multi_thread")]
async fn a_mirror_made_while_serving_is_never_read_as_an_empty_space() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve_with_cache(
        &sc,
        |mut cache| {
            cache.test_fetch_delay = Some(Duration::from_millis(1500));
            cache.with_coalesce_window(Duration::from_secs(600))
        },
        |state| state,
    )
    .await;
    let read = get(&served, "/files/README.md").await;
    assert_eq!(read.rev().as_deref(), Some(first.as_str()));

    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");
    std::fs::remove_dir_all(sc.mirror()).unwrap();
    let pinned = {
        let url = format!("{}/files/README.md?rev={second}", served.base);
        tokio::spawn(async move { reqwest::get(url).await.unwrap().status().as_u16() })
    };
    let mirror = sc.mirror();
    until("no read made the mirror", || mirror.join("HEAD").is_file()).await;

    let answer = get(&served, "/files/README.md").await;
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(answer.rev().as_deref(), Some(second.as_str()));
    assert_eq!(decoded(&answer), b"two\n");
    assert_eq!(pinned.await.unwrap(), 200);
}

/// A plain read that reused a recent fetch and reads `main` only after the
/// mirror was thrown away and made again (a write's fetch found it damaged
/// meanwhile) is not answered from the empty mirror: it waits for the clone.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_that_reused_a_fetch_never_answers_from_a_mirror_made_since() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let mut cache = sc
        .open_cache()
        .with_coalesce_window(Duration::from_secs(600))
        .with_waits(Duration::from_secs(60), Duration::from_secs(60));
    cache.test_reused_read_delay = Some(Duration::from_secs(4));
    cache.test_remake_delay = Some(Duration::from_secs(8));
    let cache = Arc::new(cache);
    let lease = cache.lease(sc.project);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap()
            .as_deref(),
        Some(first.as_str())
    );
    let lock = sc.mirror().join("refs/heads/main.lock");
    std::fs::write(&lock, format!("{first}\n")).unwrap();
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");

    // A plain read reuses that fetch and is held before it reads `main`.
    let started = std::time::Instant::now();
    let reader = {
        let cache = cache.clone();
        let project = sc.project;
        tokio::spawn(async move {
            let lease = cache.lease(project);
            cache.resolve_main(&lease, Freshness::Coalesced, None).await
        })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    // Meanwhile a write's fetch finds the lock and makes the mirror again.
    let writer = {
        let cache = cache.clone();
        let project = sc.project;
        tokio::spawn(async move {
            let lease = cache.lease(project);
            cache.resolve_main(&lease, Freshness::Fresh, None).await
        })
    };
    let mirror = sc.mirror();
    until("the mirror was not made again", || made_empty(&mirror)).await;
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "the mirror was made again only after the read looked"
    );

    assert_eq!(
        reader.await.unwrap().unwrap().as_deref(),
        Some(second.as_str())
    );
    assert_eq!(
        writer.await.unwrap().unwrap().as_deref(),
        Some(second.as_str())
    );
}

/// The `main` of the mirror at `mirror`, if it has one.
fn mirror_main(mirror: &Path) -> Option<String> {
    let output = crate::test_support::git_output(
        mirror,
        &["rev-parse", "--verify", "--quiet", "refs/heads/main"],
        None,
    );
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// A read that waited for a fetch (a plain read that started one, or a
/// write's fresh read) and reads `main` only after a later fetch found the
/// mirror damaged and made it again is not answered from the empty mirror
/// as a space without `main`: it asks again and waits for the clone.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_that_waited_for_a_fetch_never_answers_from_a_mirror_made_since() {
    for freshness in [Freshness::Coalesced, Freshness::Fresh] {
        let sc = HostedScenario::new();
        let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
        let mut cache = sc
            .open_cache()
            .with_coalesce_window(Duration::ZERO)
            .with_waits(Duration::from_secs(60), Duration::from_secs(60));
        cache.test_waited_read_delay = Some(Duration::from_secs(4));
        cache.test_remake_delay = Some(Duration::from_secs(8));
        let cache = Arc::new(cache);
        let lease = cache.lease(sc.project);
        assert_eq!(
            cache
                .resolve_main(&lease, Freshness::Fresh, None)
                .await
                .unwrap()
                .as_deref(),
            Some(first.as_str())
        );
        let second = sc.push(&[("README.md", Some(b"two\n"))], "second");

        // A read starts a fetch, which brings `second`, and is held before
        // it reads `main`.
        let started = std::time::Instant::now();
        let reader = {
            let cache = cache.clone();
            let project = sc.project;
            tokio::spawn(async move {
                let lease = cache.lease(project);
                cache.resolve_main(&lease, freshness, None).await
            })
        };
        let mirror = sc.mirror();
        until("the read's fetch did not bring second", || {
            mirror_main(&mirror).as_deref() == Some(second.as_str())
        })
        .await;
        // Meanwhile a write's fetch finds a lock a killed git left and
        // makes the mirror again.
        let third = sc.push(&[("README.md", Some(b"three\n"))], "third");
        std::fs::write(mirror.join("refs/heads/main.lock"), format!("{second}\n")).unwrap();
        let writer = {
            let cache = cache.clone();
            let project = sc.project;
            tokio::spawn(async move {
                let lease = cache.lease(project);
                cache.resolve_main(&lease, Freshness::Fresh, None).await
            })
        };
        until("the mirror was not made again", || made_empty(&mirror)).await;
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "{freshness:?}: the mirror was made again only after the read looked"
        );

        assert_eq!(
            reader.await.unwrap().unwrap().as_deref(),
            Some(third.as_str()),
            "{freshness:?}"
        );
        assert_eq!(
            writer.await.unwrap().unwrap().as_deref(),
            Some(third.as_str()),
            "{freshness:?}"
        );
    }
}

/// The same for a file read that started a fetch: never answered absent.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_read_that_waited_for_a_fetch_is_never_answered_absent() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve_with_cache(
        &sc,
        |mut cache| {
            cache.test_waited_read_delay = Some(Duration::from_secs(4));
            cache.test_remake_delay = Some(Duration::from_secs(8));
            cache
                .with_coalesce_window(Duration::ZERO)
                .with_waits(Duration::from_secs(60), Duration::from_secs(60))
        },
        |state| state,
    )
    .await;
    let synced = post(&served, "/git/sync", serde_json::json!({})).await;
    assert_eq!(synced.status, 200);
    assert_eq!(synced.json()["rev"], first.as_str());
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");

    let started = std::time::Instant::now();
    let reader = {
        let url = format!("{}/files/README.md", served.base);
        tokio::spawn(async move {
            let response = reqwest::get(url).await.unwrap();
            let status = response.status().as_u16();
            let rev = response
                .headers()
                .get("x-instafy-rev")
                .map(|value| value.to_str().unwrap().to_string());
            (status, rev, response.text().await.unwrap())
        })
    };
    let mirror = sc.mirror();
    until("the read's fetch did not bring second", || {
        mirror_main(&mirror).as_deref() == Some(second.as_str())
    })
    .await;
    let third = sc.push(&[("README.md", Some(b"three\n"))], "third");
    std::fs::write(mirror.join("refs/heads/main.lock"), format!("{second}\n")).unwrap();
    let sync = {
        let base = served.base.clone();
        tokio::spawn(async move {
            let response = reqwest::Client::new()
                .post(format!("{base}/git/sync"))
                .json(&serde_json::json!({}))
                .send()
                .await
                .unwrap();
            let status = response.status().as_u16();
            let body: serde_json::Value = response.json().await.unwrap();
            (status, body)
        })
    };
    until("the mirror was not made again", || made_empty(&mirror)).await;
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "the mirror was made again only after the read looked"
    );

    let (status, rev, body) = reader.await.unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(rev.as_deref(), Some(third.as_str()));
    let (status, body) = sync.await.unwrap();
    assert_eq!((status, body["rev"].as_str()), (200, Some(third.as_str())));
}

/// A fetch counts as recent for the mirror it filled only. Once that mirror
/// is gone and an empty one stands at its path (made by another process on
/// the same disk, or by hand after the cache was removed), a plain read in
/// the reuse window fetches again instead of answering from the empty
/// mirror as a space without `main`.
#[tokio::test(flavor = "multi_thread")]
async fn a_recent_fetch_never_answers_for_a_mirror_made_since() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let cache = Arc::new(
        sc.open_cache()
            .with_coalesce_window(Duration::from_secs(600)),
    );
    let lease = cache.lease(sc.project);
    for _ in 0..2 {
        assert_eq!(
            cache
                .resolve_main(&lease, Freshness::Coalesced, None)
                .await
                .unwrap()
                .as_deref(),
            Some(first.as_str())
        );
    }
    // The second read reused the first one's fetch.
    assert_eq!(cache.fetches_started(), 1);

    let mirror = sc.mirror();
    std::fs::remove_dir_all(&mirror).unwrap();
    git_in(
        mirror.parent().unwrap(),
        &[
            "init",
            "-q",
            "--bare",
            "-b",
            "main",
            mirror.to_str().unwrap(),
        ],
    );
    assert!(made_empty(&mirror));

    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap()
            .as_deref(),
        Some(first.as_str())
    );
    assert_eq!(cache.fetches_started(), 2);
}

/// The loose object file of `oid` in the mirror at `mirror`.
fn loose_object(mirror: &Path, oid: &str) -> PathBuf {
    mirror.join("objects").join(&oid[..2]).join(&oid[2..])
}

/// Overwrite the loose object `oid` of `mirror` with `bytes`.
fn damage_object(mirror: &Path, oid: &str, bytes: &[u8]) {
    use std::os::unix::fs::PermissionsExt as _;
    let path = loose_object(mirror, oid);
    assert!(path.is_file(), "{oid} is not loose in the mirror");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::fs::write(&path, bytes).unwrap();
}

/// Wait until `path` answers `status` (the mirror made again in the
/// background), at most 20 s.
async fn until_status(served: &Served, path: &str, status: u16) -> Answer {
    let started = std::time::Instant::now();
    loop {
        let answer = get(served, path).await;
        if answer.status == status || started.elapsed() > Duration::from_secs(20) {
            return answer;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// An object damaged in a mirror on the gateway's disk (a missing tree, a
/// corrupt or empty blob) is never read as "not there" or as a server
/// failure: the mirror is thrown away and made again in the background,
/// and the read meanwhile is told 503 `mirror_reset`. Canonical is never
/// touched.
#[tokio::test(flavor = "multi_thread")]
async fn a_mirror_with_a_damaged_object_is_made_again_when_read() {
    let sc = HostedScenario::new();
    let head = sc.push(
        &[("a.txt", Some(b"alpha\n")), ("d/x.txt", Some(b"x\n"))],
        "first",
    );
    let blob = git_in(&sc.remote(), &["rev-parse", &format!("{head}:a.txt")]);
    let tree = git_in(&sc.remote(), &["rev-parse", &format!("{head}:d")]);
    let served = serve(&sc).await;
    let canonical_before = git_in(&sc.remote(), &["count-objects", "-v"]);

    for (damage, read) in [
        ("corrupt blob", "/files/a.txt"),
        ("empty blob", "/files/a.txt"),
        ("corrupt blob in a listing", "/entries"),
        ("missing tree", "/entries?path=d"),
        ("missing tree under a file read", "/files/d/x.txt"),
    ] {
        assert_eq!(
            until_status(&served, read, 200).await.status,
            200,
            "{damage}"
        );
        match damage {
            "corrupt blob" | "corrupt blob in a listing" => {
                damage_object(&sc.mirror(), &blob, b"garbage")
            }
            "empty blob" => damage_object(&sc.mirror(), &blob, b""),
            _ => std::fs::remove_file(loose_object(&sc.mirror(), &tree)).unwrap(),
        }
        let answer = get(&served, read).await;
        assert_eq!(
            (answer.status, answer.code().as_str()),
            (503, "mirror_reset"),
            "{damage}: {}",
            String::from_utf8_lossy(&answer.body)
        );
        assert!(answer.header("retry-after").is_some(), "{damage}");
        let answer = until_status(&served, read, 200).await;
        assert_eq!(answer.status, 200, "{damage}: made again");
    }
    let file = get(&served, "/files/a.txt").await;
    assert_eq!(decoded(&file), b"alpha\n");
    let listing = get(&served, "/entries").await.json();
    assert_eq!(listing.as_array().unwrap().len(), 2, "{listing}");
    assert_eq!(
        git_in(&sc.remote(), &["count-objects", "-v"]),
        canonical_before
    );

    // A save that finds the damage while building is told the same, and
    // saves once the mirror is made again.
    std::fs::remove_file(loose_object(&sc.mirror(), &tree)).unwrap();
    let request =
        super::write_tests::manifest(&["d/y.txt"], &[], serde_json::json!({ "baseRev": head }));
    let archive = super::write_tests::zip(&[("d/y.txt", b"y\n")]);
    let save = || super::write_tests::apply(&served, request.clone(), &archive);
    let answer = save().await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (503, "mirror_reset"),
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(sc.canonical_main().as_deref(), Some(head.as_str()));
    let started = std::time::Instant::now();
    let saved = loop {
        let answer = save().await;
        if answer.status != 503 || started.elapsed() > Duration::from_secs(20) {
            break answer;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(
        saved.status,
        200,
        "{}",
        String::from_utf8_lossy(&saved.body)
    );
}

/// A fetch whose new objects are deltas against an object damaged in the
/// mirror (a thin pack, which `index-pack` resolves against local objects)
/// fails in a way that also looks like a bad pack from canonical. Fetched
/// again from scratch it shows whose it was: here the mirror's, so the read
/// is served.
#[tokio::test(flavor = "multi_thread")]
async fn a_fetch_that_fails_against_a_damaged_base_is_made_again_from_scratch() {
    let big: String = (0..20_000).map(|n| format!("line {n}\n")).collect();
    for damage in [&b"garbage"[..], &b""[..]] {
        let sc = HostedScenario::new();
        let head = sc.push(&[("big.txt", Some(big.as_bytes()))], "first");
        let base = git_in(&sc.remote(), &["rev-parse", &format!("{head}:big.txt")]);
        let served = serve(&sc).await;
        assert_eq!(get(&served, "/files/big.txt").await.status, 200);
        damage_object(&sc.mirror(), &base, damage);
        // Enough new objects that the fetch goes through index-pack, and a
        // change of the damaged file, sent as a delta against it.
        let mut files: Vec<(String, Vec<u8>)> = (0..150)
            .map(|n| (format!("many/{n}.txt"), format!("{n}\n").into_bytes()))
            .collect();
        files.push((
            "big.txt".to_string(),
            format!("{big}one more\n").into_bytes(),
        ));
        let files: Vec<(&str, Option<&[u8]>)> = files
            .iter()
            .map(|(path, bytes)| (path.as_str(), Some(bytes.as_slice())))
            .collect();
        let latest = sc.push(&files, "many");
        let answer = get(&served, &format!("/files/big.txt?rev={latest}")).await;
        assert_eq!(
            answer.status,
            200,
            "{}",
            String::from_utf8_lossy(&answer.body)
        );
        assert!(decoded(&answer).ends_with(b"one more\n"));
    }
}

/// A delta base the mirror lost outright (gone, not corrupt) makes the
/// fetch fail with deltas left unresolved, naming no object, below
/// `transfer.unpackLimit` (`unpack-objects`) and above it (`index-pack`).
/// The mirror's own `main` shows the loss (its tip's trees read whole, each
/// file there present), so the mirror is made again and reads of `main` and
/// of the new version are served, never answered 502 for good. A lost root
/// tree of `main` counts the same, and so does a file of an older version
/// of `main` that a recovery ref built on that version is sent as deltas
/// against: `?ref=` reads and the recovery list are served too.
#[tokio::test(flavor = "multi_thread")]
async fn a_fetch_against_a_base_the_mirror_lost_is_made_again() {
    let big: String = (0..20_000).map(|n| format!("line {n}\n")).collect();
    for (case, files) in [
        ("lost blob, unpack-objects", 3usize),
        ("lost blob, index-pack", 150),
        ("lost root tree", 3),
    ] {
        let sc = HostedScenario::new();
        // Enough files at the top that the next root tree is sent as a
        // delta against this one.
        let names: Vec<String> = (0..40).map(|n| format!("top-{n:02}.txt")).collect();
        let mut first: Vec<(&str, Option<&[u8]>)> = names
            .iter()
            .map(|name| (name.as_str(), Some(&b"top\n"[..])))
            .collect();
        first.push(("big.txt", Some(big.as_bytes())));
        first.push(("two.txt", Some(b"two\n")));
        let head = sc.push(&first, "first");
        let served = serve(&sc).await;
        assert_eq!(get(&served, "/files/big.txt").await.status, 200, "{case}");
        let lost = if case == "lost root tree" {
            git_in(&sc.remote(), &["rev-parse", &format!("{head}^{{tree}}")])
        } else {
            git_in(&sc.remote(), &["rev-parse", &format!("{head}:big.txt")])
        };
        let file = loose_object(&sc.mirror(), &lost);
        assert!(file.is_file(), "{case}: {lost} is not loose in the mirror");
        std::fs::remove_file(file).unwrap();
        let lease = served.cache.lease(sc.project);
        let resets = lease.mirror().resets();

        let mut contents: Vec<(String, Vec<u8>)> = (0..files)
            .map(|n| (format!("many/{n}.txt"), format!("{n}\n").into_bytes()))
            .collect();
        contents.push((
            "big.txt".to_string(),
            format!("{big}one more\n").into_bytes(),
        ));
        let pushed: Vec<(&str, Option<&[u8]>)> = contents
            .iter()
            .map(|(path, bytes)| (path.as_str(), Some(bytes.as_slice())))
            .collect();
        let latest = sc.push(&pushed, "more");

        let answer = get(&served, &format!("/files/big.txt?rev={latest}")).await;
        assert_eq!(
            answer.status,
            200,
            "{case}: {}",
            String::from_utf8_lossy(&answer.body)
        );
        assert!(decoded(&answer).ends_with(b"one more\n"), "{case}");
        assert!(lease.mirror().resets() > resets, "{case}: made again");
        assert_eq!(
            git_in(&sc.mirror(), &["rev-parse", "refs/heads/main"]),
            latest,
            "{case}"
        );
        let answer = get(&served, "/files/two.txt").await;
        assert_eq!(answer.status, 200, "{case}");
        assert_eq!(decoded(&answer), b"two\n", "{case}");
    }

    // A base from an older version of `main`, not its tip: a recovery ref
    // built on that version is sent as deltas against it, while the tip
    // reads whole. Both a `?ref=` read and the recovery list (one fetch of
    // every ref) find the loss and make the mirror again.
    let reference = "refs/instafy/recovery/0b7c2f10-58a4-4e6b-9f0e-2d1c3b4a5f60/\
                     20261005T120000Z-unsaved-0123456789ab";
    for read in ["?ref= read", "recovery list"] {
        let sc = HostedScenario::new();
        let first = sc.push(
            &[
                ("big.txt", Some(big.as_bytes())),
                ("two.txt", Some(b"two\n")),
            ],
            "first",
        );
        let served = serve(&sc).await;
        assert_eq!(get(&served, "/files/big.txt").await.status, 200, "{read}");
        let changed = format!("{big}on main\n");
        let second = sc.push(&[("big.txt", Some(changed.as_bytes()))], "second");
        let answer = get(&served, &format!("/files/big.txt?rev={second}")).await;
        assert_eq!(answer.status, 200, "{read}");
        git_in(&sc.work, &["reset", "-q", "--hard", &first]);
        std::fs::write(sc.work.join("big.txt"), format!("{big}on the ref\n")).unwrap();
        git_in(&sc.work, &["commit", "-q", "-am", "unsaved"]);
        let unsaved = git_in(&sc.work, &["rev-parse", "HEAD"]);
        sc.push_ref(&unsaved, reference);
        git_in(&sc.work, &["reset", "-q", "--hard", &second]);
        let lost = git_in(&sc.remote(), &["rev-parse", &format!("{first}:big.txt")]);
        let file = loose_object(&sc.mirror(), &lost);
        assert!(file.is_file(), "{read}: {lost} is not loose in the mirror");
        std::fs::remove_file(file).unwrap();
        let lease = served.cache.lease(sc.project);
        let resets = lease.mirror().resets();

        let path = match read {
            "?ref= read" => format!("/files/big.txt?ref={reference}"),
            _ => "/git/recovery".to_string(),
        };
        let answer = until_status(&served, &path, 200).await;
        assert_eq!(
            answer.status,
            200,
            "{read}: {}",
            String::from_utf8_lossy(&answer.body)
        );
        assert!(lease.mirror().resets() > resets, "{read}: made again");
        if read == "?ref= read" {
            assert!(decoded(&answer).ends_with(b"on the ref\n"), "{read}");
        } else {
            let listed = answer.json().to_string();
            assert!(listed.contains(reference), "{read}: {listed}");
        }
        let answer = get(&served, "/files/two.txt").await;
        assert_eq!(answer.status, 200, "{read}");
    }
}

/// A transfer from canonical that is cut off part way (curl 18 over smart
/// HTTP: "early EOF", "invalid index-pack output") is the network's
/// failure, never the mirror's: the mirror and its `main` stay as they were
/// and the fetch is answered 502 `canonical_unreachable`. Throwing the
/// mirror away for it would only make the next fetch, on the same link, a
/// full clone that is cut off too.
#[tokio::test(flavor = "multi_thread")]
async fn a_fetch_cut_off_part_way_keeps_a_healthy_mirror() {
    let mut sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let canonical = SmartHttpCanonical::start(&sc.canonical).await;
    sc.config.git_remote_base_url = Some(canonical.base_url.clone());
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);
    let main = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(first.as_str()));
    let mirror = lease.mirror();
    let resets = mirror.resets();

    let files: Vec<(String, Vec<u8>)> = (0..200)
        .map(|n| (format!("big/{n}.bin"), noise(n, 20_000)))
        .collect();
    let files: Vec<(&str, Option<&[u8]>)> = files
        .iter()
        .map(|(path, bytes)| (path.as_str(), Some(bytes.as_slice())))
        .collect();
    sc.push(&files, "many");
    canonical.cut_after(150_000);
    let error = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap_err();
    assert!(canonical.cuts() >= 1);
    match &error {
        crate::error::OriginError::WithReport { status, code, .. } => {
            assert_eq!(
                (status.as_u16(), *code),
                (502, "canonical_unreachable"),
                "{error:?}"
            );
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(mirror.resets(), resets, "the mirror was thrown away");
    assert_eq!(
        git_in(&sc.mirror(), &["rev-parse", "refs/heads/main"]),
        first,
        "the mirror lost its main"
    );

    // Once the link holds again, the same mirror catches up.
    canonical.cut_after(0);
    let main = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    assert_ne!(main.as_deref(), Some(first.as_str()));
}

/// A recovery ref canonical cannot send (an object of it is corrupt on
/// canonical's own disk): git prints canonical's words about that damage
/// (`remote: error: inflate: ...`), and they are never the mirror's, even
/// on the first line of an error, where they follow the failed command.
/// `?ref=` reads and the recovery list answer 502 `canonical_unreachable`,
/// and the space's healthy mirror stays.
#[tokio::test(flavor = "multi_thread")]
async fn damage_on_canonical_never_throws_the_mirror_away() {
    use std::os::unix::fs::MetadataExt as _;
    let mut sc = HostedScenario::new();
    sc.push(&[("a.txt", Some(b"a\n"))], "seed");
    let side = sc.side_commit(&[("b.txt", b"only on the ref\n")], "unsaved");
    let reference =
        "refs/instafy/recovery/0b7c2f10-58a4-4e6b-9f0e-2d1c3b4a5f60/20261004T120000Z-unsaved-0123456789ab";
    sc.push_ref(&side, reference);
    let blob = git_in(&sc.remote(), &["rev-parse", &format!("{side}:b.txt")]);
    damage_object(&sc.remote(), &blob, b"garbage");
    let canonical = SmartHttpCanonical::start(&sc.canonical).await;
    sc.config.git_remote_base_url = Some(canonical.base_url.clone());
    let served = serve(&sc).await;
    assert_eq!(get(&served, "/files/a.txt").await.status, 200);
    let inode = || std::fs::metadata(sc.mirror()).ok().map(|meta| meta.ino());
    let before = inode();
    assert!(before.is_some());

    for path in [
        format!("/files/b.txt?ref={reference}"),
        "/git/recovery".to_string(),
    ] {
        let answer = get(&served, &path).await;
        let body = String::from_utf8_lossy(&answer.body).to_string();
        assert_eq!(answer.status, 502, "{path}: {body}");
        assert!(body.contains("canonical_unreachable"), "{path}: {body}");
        assert_eq!(inode(), before, "{path}: the mirror was thrown away");
    }
    assert_eq!(get(&served, "/files/a.txt").await.status, 200);
}

/// Pack everything in the repository at `repo` and flip one byte in the
/// middle of `oid`'s packed data, as a bad sector on canonical's disk
/// would: upload-pack then sends the damaged bytes as they are.
fn damage_packed_object(repo: &Path, oid: &str) {
    use std::os::unix::fs::PermissionsExt as _;
    git_in(repo, &["repack", "-a", "-d", "-q"]);
    let pack_dir = repo.join("objects/pack");
    let idx = std::fs::read_dir(&pack_dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.extension().is_some_and(|extension| extension == "idx"))
        .expect("a pack index");
    let listing = git_in(repo, &["verify-pack", "-v", idx.to_str().unwrap()]);
    let fields: Vec<&str> = listing
        .lines()
        .find(|line| line.starts_with(oid))
        .unwrap_or_else(|| panic!("{oid} is not packed: {listing}"))
        .split_whitespace()
        .collect();
    let (packed, offset): (usize, usize) = (fields[3].parse().unwrap(), fields[4].parse().unwrap());
    let pack = idx.with_extension("pack");
    std::fs::set_permissions(&pack, std::fs::Permissions::from_mode(0o644)).unwrap();
    let mut bytes = std::fs::read(&pack).unwrap();
    bytes[offset + packed / 2] ^= 0xff;
    std::fs::write(&pack, bytes).unwrap();
}

/// What a fetch of canonical failed with: 502 `canonical_unreachable`.
fn assert_canonical_unreachable(error: &crate::error::OriginError, case: &str) {
    match error {
        crate::error::OriginError::WithReport { status, code, .. } => {
            assert_eq!(
                (status.as_u16(), *code),
                (502, "canonical_unreachable"),
                "{case}: {error:?}"
            );
        }
        other => panic!("{case}: {other:?}"),
    }
}

/// A packed object damaged on canonical's own disk reaches the gateway as a
/// damaged stream, which the fetch's own readers reject without a
/// `remote:` word (`unpack-objects` below `transfer.unpackLimit`,
/// `index-pack` above it): still canonical's damage, never the mirror's. So
/// is a stream cut off part way. The fetch is answered 502
/// `canonical_unreachable`, and the space's healthy mirror and its `main`
/// stay, whether the damage is on `main` or only on a recovery ref (`?ref=`
/// reads and the recovery list).
#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_or_cut_stream_from_canonical_keeps_the_mirror() {
    use std::os::unix::fs::MetadataExt as _;
    for (case, files) in [("unpack-objects", 3usize), ("index-pack", 150)] {
        let mut sc = HostedScenario::new();
        let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
        let canonical = SmartHttpCanonical::start(&sc.canonical).await;
        sc.config.git_remote_base_url = Some(canonical.base_url.clone());
        let served = serve(&sc).await;
        assert_eq!(get(&served, "/files/README.md").await.status, 200, "{case}");
        let lease = served.cache.lease(sc.project);
        let mirror = lease.mirror();
        let resets = mirror.resets();
        let inode = || std::fs::metadata(sc.mirror()).ok().map(|meta| meta.ino());
        let before = inode();

        let contents: Vec<(String, Vec<u8>)> = (0..files)
            .map(|n| (format!("new/{n}.bin"), noise(n as u64 + 7, 2_000)))
            .collect();
        let pushed: Vec<(&str, Option<&[u8]>)> = contents
            .iter()
            .map(|(path, bytes)| (path.as_str(), Some(bytes.as_slice())))
            .collect();
        let latest = sc.push(&pushed, "new files");
        let blob = git_in(&sc.remote(), &["rev-parse", &format!("{latest}:new/0.bin")]);
        damage_packed_object(&sc.remote(), &blob);

        let error = served
            .cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap_err();
        assert_canonical_unreachable(&error, case);
        assert_eq!(
            mirror.resets(),
            resets,
            "{case}: the mirror was thrown away"
        );
        assert_eq!(inode(), before, "{case}: the mirror was thrown away");
        assert_eq!(
            git_in(&sc.mirror(), &["rev-parse", "refs/heads/main"]),
            first,
            "{case}: the mirror lost its main"
        );
        // A read after the coalescing window fetches again: the same.
        tokio::time::sleep(Duration::from_millis(2_100)).await;
        let answer = get(&served, "/files/README.md").await;
        assert_eq!(
            (answer.status, answer.code().as_str()),
            (502, "canonical_unreachable"),
            "{case}: {}",
            String::from_utf8_lossy(&answer.body)
        );
        assert_eq!(inode(), before, "{case}: the mirror was thrown away");
    }

    // Damage only on a recovery ref's packed objects.
    let mut sc = HostedScenario::new();
    sc.push(&[("a.txt", Some(b"a\n"))], "seed");
    let side = sc.side_commit(&[("b.txt", &noise(3, 4_000))], "unsaved");
    let reference =
        "refs/instafy/recovery/0b7c2f10-58a4-4e6b-9f0e-2d1c3b4a5f60/20261004T120000Z-unsaved-0123456789ab";
    sc.push_ref(&side, reference);
    let blob = git_in(&sc.remote(), &["rev-parse", &format!("{side}:b.txt")]);
    damage_packed_object(&sc.remote(), &blob);
    let canonical = SmartHttpCanonical::start(&sc.canonical).await;
    sc.config.git_remote_base_url = Some(canonical.base_url.clone());
    let served = serve(&sc).await;
    assert_eq!(get(&served, "/files/a.txt").await.status, 200);
    let inode = || std::fs::metadata(sc.mirror()).ok().map(|meta| meta.ino());
    let before = inode();
    for path in [
        format!("/files/b.txt?ref={reference}"),
        "/git/recovery".to_string(),
        format!("/files/b.txt?ref={reference}"),
    ] {
        let answer = get(&served, &path).await;
        let body = String::from_utf8_lossy(&answer.body).to_string();
        assert_eq!(
            (answer.status, answer.code().as_str()),
            (502, "canonical_unreachable"),
            "{path}: {body}"
        );
        assert_eq!(inode(), before, "{path}: the mirror was thrown away");
    }
    assert_eq!(get(&served, "/files/a.txt").await.status, 200);

    // A stream cut off part way below `transfer.unpackLimit`.
    let mut sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let canonical = SmartHttpCanonical::start(&sc.canonical).await;
    sc.config.git_remote_base_url = Some(canonical.base_url.clone());
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);
    cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    let mirror = lease.mirror();
    let resets = mirror.resets();
    let contents: Vec<(String, Vec<u8>)> = (0..3)
        .map(|n| (format!("cut/{n}.bin"), noise(n + 11, 20_000)))
        .collect();
    let pushed: Vec<(&str, Option<&[u8]>)> = contents
        .iter()
        .map(|(path, bytes)| (path.as_str(), Some(bytes.as_slice())))
        .collect();
    sc.push(&pushed, "three files");
    canonical.cut_after(30_000);
    let error = cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap_err();
    assert!(canonical.cuts() >= 1);
    assert_canonical_unreachable(&error, "cut");
    assert_eq!(mirror.resets(), resets, "cut: the mirror was thrown away");
    assert_eq!(
        git_in(&sc.mirror(), &["rev-parse", "refs/heads/main"]),
        first
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_mirror_that_is_not_a_folder_is_made_again() {
    let sc = HostedScenario::new();
    let cache = Arc::new(sc.open_cache());
    std::fs::write(sc.mirror(), b"not a repository").unwrap();
    let lease = cache.lease(sc.project);
    let dir = cache.ensure_mirror(&lease.mirror()).unwrap();
    assert_eq!(dir, sc.mirror());
    assert!(dir.join("HEAD").is_file());
    let pushed = sc.push(&[("README.md", Some(b"one\n"))], "first");
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap()
            .as_deref(),
        Some(pushed.as_str())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_cache_is_fetched_again() {
    let sc = HostedScenario::new();
    let pushed = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let cache = Arc::new(sc.open_cache());
    {
        let lease = cache.lease(sc.project);
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap();
    }
    std::fs::remove_dir_all(sc.mirror()).unwrap();
    let lease = cache.lease(sc.project);
    let main = cache
        .resolve_main(&lease, Freshness::Coalesced, None)
        .await
        .unwrap();
    assert_eq!(main.as_deref(), Some(pushed.as_str()));
}

#[test]
fn opening_the_cache_clears_what_requests_left_and_refuses_links() {
    let sc = HostedScenario::new();
    let cache_root = sc.root.join(".git-cache");
    for leftover in [".quarantine/a/objects", ".staging/b", ".trash/c.git"] {
        std::fs::create_dir_all(cache_root.join(leftover)).unwrap();
    }
    std::fs::create_dir_all(cache_root.join(".tmp-x.git")).unwrap();
    std::fs::create_dir_all(cache_root.join(format!("{}.git", sc.project))).unwrap();
    drop(sc.open_cache());
    for folder in [".quarantine", ".staging", ".trash"] {
        assert_eq!(
            std::fs::read_dir(cache_root.join(folder)).unwrap().count(),
            0,
            "{folder}"
        );
    }
    assert!(!cache_root.join(".tmp-x.git").exists());
    assert!(cache_root.join(format!("{}.git", sc.project)).is_dir());

    #[cfg(unix)]
    {
        let other = HostedScenario::new();
        let elsewhere = other.root.join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, other.root.join(".git-cache")).unwrap();
        assert!(MirrorCache::open(
            &other.root,
            Arc::new(other.config.clone()),
            reqwest::Client::new(),
            u64::MAX
        )
        .is_err());
    }
}

#[test]
fn eviction_removes_least_recently_used_idle_mirrors_until_under_the_cap() {
    let now = SystemTime::now();
    let hours = |n: u64| now - Duration::from_secs(n * 3600);
    let ids: Vec<Uuid> = (0..5).map(|n| Uuid::from_u128(n + 1)).collect();
    let stat = |index: usize, bytes: u64, last_use: SystemTime, leases: usize| MirrorStat {
        project: ids[index],
        bytes,
        last_use,
        leases,
    };
    let stats = vec![
        stat(0, 40, hours(5), 0),
        stat(1, 40, hours(3), 0),
        // Oldest, but in use.
        stat(2, 40, hours(9), 1),
        // Used recently.
        stat(3, 40, now - Duration::from_secs(60), 0),
        stat(4, 40, hours(2), 0),
    ];
    // 200 bytes against a cap of 120: the two least recently used idle
    // mirrors go.
    assert_eq!(plan_eviction(&stats, 120, now), vec![ids[0], ids[1]]);
    // Under the cap: nothing.
    assert!(plan_eviction(&stats, 200, now).is_empty());
    // A cap nothing can meet removes every idle mirror and keeps the rest.
    assert_eq!(plan_eviction(&stats, 0, now), vec![ids[0], ids[1], ids[4]]);
    // Exactly one hour is not idle yet.
    let edge = vec![stat(0, 10, now - EVICT_IDLE_AFTER, 0)];
    assert!(plan_eviction(&edge, 0, now).is_empty());
}

/// On a disk short of space, mirrors nobody holds go (least recently used
/// first, however recently used) until enough is freed.
#[test]
fn a_disk_short_of_space_removes_unheld_mirrors_until_enough_is_free() {
    let now = SystemTime::now();
    let ids: Vec<Uuid> = (0..4).map(|n| Uuid::from_u128(n + 1)).collect();
    let stat = |index: usize, bytes: u64, ago: u64, leases: usize| MirrorStat {
        project: ids[index],
        bytes,
        last_use: now - Duration::from_secs(ago),
        leases,
    };
    let stats = vec![
        stat(0, 40, 60, 0),
        stat(1, 40, 120, 0),
        stat(2, 40, 600, 1),
        stat(3, 40, 30, 0),
    ];
    let remove = |needed| evict_for_space(&stats, needed, |_| true, || unreachable!());
    assert_eq!(remove(50), vec![ids[1], ids[0]]);
    assert_eq!(remove(1), vec![ids[1]]);
    assert!(remove(0).is_empty());
    // Not enough to free: every mirror nobody holds, the held one stays.
    assert_eq!(remove(1_000), vec![ids[1], ids[0], ids[3]]);
    // A refusal cannot expand the original deficit, even if the disk gets busier.
    assert_eq!(
        evict_for_space(&stats, 1, |id| id != ids[1], || Some(1_000)),
        vec![ids[0]]
    );
}

/// The first disk reading comes after the sweep counted each mirror's leases.
/// A request arriving there must keep its mirror without hiding the next one.
#[test]
fn low_disk_sweep_skips_a_new_lease_and_rechecks_pressure() {
    for remaining_free in [Some(0), Some(1), None] {
        let sc = HostedScenario::new();
        let [first, second, third] = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
        let cache = Arc::new_cyclic(|weak: &std::sync::Weak<MirrorCache>| {
            let weak = weak.clone();
            let held = std::sync::OnceLock::new();
            sc.open_cache().with_free_space(1, move |_| {
                if held.get().is_some() {
                    return remaining_free;
                }
                held.get_or_init(|| weak.upgrade().unwrap().lease(first));
                Some(0)
            })
        });
        let now = SystemTime::now();
        let mirror = |id: Uuid| sc.root.join(".git-cache").join(format!("{id}.git"));
        for (project, age) in [(first, 30), (second, 20), (third, 10)] {
            let dir = mirror(project);
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("data"), b"keep").unwrap();
            set_last_use(&dir, now - Duration::from_secs(age));
        }

        let report = cache.sweep(now);
        if remaining_free == Some(0) {
            assert_eq!(report.evicted, vec![second]);
            assert!(!mirror(second).exists());
        } else {
            assert!(report.evicted.is_empty());
            assert!(mirror(second).is_dir());
        }
        for kept in [first, third] {
            assert_eq!(std::fs::read(mirror(kept).join("data")).unwrap(), b"keep");
        }
    }
}

/// The sweeper keeps free space on the cache's disk, not only the cap: with
/// the disk short of space, a mirror used a minute ago that nobody holds is
/// removed though the cache is far under its cap; a held one stays.
#[tokio::test(flavor = "multi_thread")]
async fn the_sweeper_keeps_free_space_on_the_disk() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "one");
    let other = HostedScenario::new();
    let free = Arc::new(std::sync::atomic::AtomicU64::new(u64::MAX));
    let reading = free.clone();
    let cache = Arc::new(sc.open_cache().with_free_space(1024 * 1024, move |_| {
        Some(reading.load(std::sync::atomic::Ordering::SeqCst))
    }));
    let held = cache.lease(sc.project);
    cache
        .resolve_main(&held, Freshness::Fresh, None)
        .await
        .unwrap();
    let released = cache.lease(other.project);
    cache.ensure_mirror(&released.mirror()).unwrap();
    drop(released);
    let other_mirror = sc
        .root
        .join(".git-cache")
        .join(format!("{}.git", other.project));
    assert!(other_mirror.is_dir());
    let sweep = |cache: Arc<MirrorCache>| async move {
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
    };

    // Plenty of space: nothing goes.
    assert!(sweep(cache.clone()).await.evicted.is_empty());
    // Short of space: the mirror nobody holds goes at once.
    free.store(10, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(sweep(cache.clone()).await.evicted, vec![other.project]);
    assert!(!other_mirror.exists());
    assert!(sc.mirror().is_dir(), "a held mirror stays");
}

/// A sweep measures only mirrors that changed since the last one: a mirror
/// nothing fetched into keeps its size (bytes written behind the server's
/// back are not seen), and a fetch has it measured again.
/// A write that runs out of disk on this server (here: creating its
/// object quarantine) is told 503 `disk_full` with `Retry-After`, never a
/// server failure, and starts a sweep at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_write_on_a_full_disk_is_asked_to_retry_and_sweeps() {
    let sc = HostedScenario::new();
    let head = sc.push(&[("a.txt", Some(b"a\n"))], "seed");
    let served = serve(&sc).await;
    let quarantines = sc.root.join(".git-cache/.quarantine");
    crate::test_support::fail_quarantines_in(&quarantines, 28);
    let sweeps = served.cache.sweeps_run();
    let request =
        super::write_tests::manifest(&["b.txt"], &[], serde_json::json!({ "baseRev": head }));
    let archive = super::write_tests::zip(&[("b.txt", b"b\n")]);
    let answer = super::write_tests::apply(&served, request.clone(), &archive).await;
    crate::test_support::clear_quarantine_failure(&quarantines);
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (503, "disk_full"),
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(answer.header("retry-after").as_deref(), Some("2"));
    let started = std::time::Instant::now();
    while served.cache.sweeps_run() == sweeps {
        assert!(started.elapsed() < Duration::from_secs(10), "no sweep ran");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let answer = super::write_tests::apply(&served, request, &archive).await;
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
}

/// A `?ref=` fetch that failed on this server's disk is told apart from one
/// that failed on canonical's: a full disk is 503 `disk_full`, a damaged
/// mirror (a lock a stopped git left, as the mirror shows) keeps git's words
/// (so it is made again), and the rest, a lock git complained about that
/// the mirror does not have included, is 502.
#[test]
fn ref_fetches_tell_this_servers_disk_from_canonical() {
    use crate::recovery_view::ViewError;
    let dir = tempfile::tempdir().unwrap();
    let mirror = dir.path().canonicalize().unwrap().join("m.git");
    crate::workspace_git::WorkspaceGit::init_bare(&mirror).unwrap();
    let code = |error: crate::error::OriginError| {
        let response = axum::response::IntoResponse::into_response(error);
        response.status().as_u16()
    };
    let error = |text: &str| ViewError::Git(anyhow::anyhow!(text.to_string()));
    let full =
        "git fetch failed: error: unable to write file ./objects/ab/cd: No space left on device";
    assert_eq!(code(super::routes::ref_error(&mirror, error(full))), 503);
    let locked = "git fetch failed: error: cannot lock ref 'refs/instafy/fetched/x': File exists";
    assert_eq!(code(super::routes::ref_error(&mirror, error(locked))), 502);
    let fetched = mirror.join("refs/instafy/fetched");
    std::fs::create_dir_all(&fetched).unwrap();
    std::fs::write(fetched.join("x.lock"), b"x\n").unwrap();
    assert_eq!(code(super::routes::ref_error(&mirror, error(locked))), 500);
    let away =
        "git fetch failed: fatal: unable to access 'https://edge/x.git/': Could not resolve host";
    assert_eq!(code(super::routes::ref_error(&mirror, error(away))), 502);
}

/// A sweep asked for while another runs (a write that found the disk full)
/// is not lost: the running sweep goes over the cache again when done.
#[test]
fn a_sweep_asked_for_during_a_sweep_runs_after_it() {
    let sc = HostedScenario::new();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let release_rx = std::sync::Mutex::new(release_rx);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = calls.clone();
    let cache = Arc::new(sc.open_cache().with_free_space(1, move |_| {
        // The first sweep waits here, holding the sweep lock.
        if counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
            entered_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
        }
        Some(u64::MAX)
    }));
    let running = {
        let cache = cache.clone();
        std::thread::spawn(move || cache.sweep(SystemTime::now()))
    };
    entered_rx.recv().unwrap();
    let asked = cache.sweep(SystemTime::now());
    assert!(!asked.ran);
    release_tx.send(()).unwrap();
    assert!(running.join().unwrap().ran);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn sweeps_measure_only_mirrors_that_changed() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "one");
    let cache = Arc::new(sc.open_cache());
    let lease = cache.lease(sc.project);
    cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    let sweep = |cache: Arc<MirrorCache>| async move {
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
            .total_bytes
    };
    let first = sweep(cache.clone()).await;
    assert!(first > 0);
    std::fs::write(
        sc.mirror().join("objects/unmeasured"),
        vec![0u8; 1024 * 1024],
    )
    .unwrap();
    assert_eq!(sweep(cache.clone()).await, first, "measured again");
    cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    assert!(sweep(cache.clone()).await >= first + 1024 * 1024);
}

/// The packs in a mirror.
fn packs(mirror: &Path) -> usize {
    std::fs::read_dir(mirror.join("objects/pack"))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().ends_with(".pack"))
                .count()
        })
        .unwrap_or(0)
}

/// A mirror whose own configuration would have git pack it after every
/// fetch (a pack per fetch, a limit of one pack, maintenance in the
/// foreground): fetches leave it alone, and the sweeper packs it once it
/// crosses the limits, without counting that as a use.
#[tokio::test(flavor = "multi_thread")]
async fn only_the_sweeper_packs_mirrors() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "one");
    let cache = Arc::new(sc.open_cache().with_pack_limits(u64::MAX, 2));
    let lease = cache.lease(sc.project);
    let mirror = cache.ensure_mirror(&lease.mirror()).unwrap();
    for setting in [
        "fetch.unpackLimit=1",
        "gc.auto=1",
        "gc.autoPackLimit=1",
        "gc.autoDetach=false",
        "maintenance.autoDetach=false",
        "maintenance.auto=true",
    ] {
        let (key, value) = setting.split_once('=').unwrap();
        git_in(&mirror, &["config", key, value]);
    }
    let mut fetched = Vec::new();
    for round in 0..3 {
        if round > 0 {
            sc.push(
                &[(&format!("file-{round}.txt"), Some(b"x\n"))],
                &format!("round {round}"),
            );
        }
        fetched.push(
            cache
                .resolve_main(&lease, Freshness::Fresh, None)
                .await
                .unwrap()
                .unwrap(),
        );
    }
    assert_eq!(packs(&mirror), 3, "one pack per fetch, none merged");
    drop(lease);
    let before = std::fs::metadata(mirror.join("instafy-last-use"))
        .unwrap()
        .modified()
        .unwrap();

    let swept = {
        let cache = cache.clone();
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
    };
    assert_eq!(swept.packed, vec![sc.project]);
    assert_eq!(packs(&mirror), 1);
    // Packing (minutes for a large mirror) runs outside the sweep's lock,
    // so a sweep a full disk asks for meanwhile still runs.
    assert_eq!(cache.packed_while_sweeping(), Some(false));
    assert_eq!(
        std::fs::metadata(mirror.join("instafy-last-use"))
            .unwrap()
            .modified()
            .unwrap(),
        before,
        "packing is not a use"
    );
    // Everything is still there.
    let lease = cache.lease(sc.project);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap()
            .as_deref(),
        fetched.last().map(String::as_str)
    );
    assert_eq!(
        git_in(
            &mirror,
            &["cat-file", "-p", &format!("{}:file-2.txt", fetched[2])]
        ),
        "x"
    );
    // Under the limits nothing runs.
    let swept = {
        let cache = cache.clone();
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
    };
    assert!(swept.packed.is_empty());
}

/// A blob of `content` written loose into `mirror`; its id.
fn write_loose_blob(mirror: &Path, content: &[u8]) -> String {
    let output =
        crate::test_support::git_output(mirror, &["hash-object", "-w", "--stdin"], Some(content));
    assert!(output.status.success());
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Contents whose blob ids start with `17`, the fan-out folder git (and
/// the sweeper) count loose objects in.
fn contents_sampled_by_gc(count: usize) -> Vec<Vec<u8>> {
    let mut found = Vec::new();
    let mut n = 0u64;
    while found.len() < count {
        let content = format!("unreachable {n}\n").into_bytes();
        let mut header = format!("blob {}\0", content.len()).into_bytes();
        header.extend_from_slice(&content);
        let id = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &header);
        if id.as_ref()[0] == 0x17 {
            found.push(content);
        }
        n += 1;
    }
    found
}

/// Loose objects git keeps loose however often it packs (recent ones that
/// nothing reaches) are not packed again on every sweep: a packing that
/// changed nothing is not reported or measured, and the mirror is left
/// alone for a day.
#[tokio::test(flavor = "multi_thread")]
async fn a_packing_that_changes_nothing_is_not_run_again_every_sweep() {
    let sc = HostedScenario::new();
    sc.push(&[("a.txt", Some(b"a\n"))], "first");
    // Packing above 2 loose objects in `objects/17` (a limit of 512).
    let cache = Arc::new(sc.open_cache().with_pack_limits(512, 50));
    let lease = cache.lease(sc.project);
    cache
        .resolve_main(&lease, Freshness::Fresh, None)
        .await
        .unwrap();
    drop(lease);
    // Everything the mirror reaches is packed already.
    git_in(&sc.mirror(), &["repack", "-a", "-d", "-q"]);
    for content in contents_sampled_by_gc(3) {
        assert!(write_loose_blob(&sc.mirror(), &content).starts_with("17"));
    }
    let sweep = || {
        let cache = cache.clone();
        async move {
            tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
                .await
                .unwrap()
        }
    };
    let first = sweep().await;
    assert!(first.packed.is_empty(), "{first:?}");
    assert_eq!(
        std::fs::read_dir(sc.mirror().join("objects/17"))
            .unwrap()
            .count(),
        3
    );
    assert!(cache.pack_skipped(sc.project));
    let second = sweep().await;
    assert!(second.packed.is_empty(), "{second:?}");
}

/// What the sweeper keeps per space (a mirror's size) goes with the
/// mirror: when it is evicted, and when it is gone from the disk.
#[tokio::test(flavor = "multi_thread")]
async fn sizes_are_forgotten_with_their_mirrors() {
    let evicted = HostedScenario::new();
    evicted.push(&[("a.txt", Some(b"a\n"))], "first");
    let mut gone = HostedScenario::new();
    // Both spaces in one cache.
    gone.root = evicted.root.clone();
    gone.config.workspace_root = evicted.root.clone();
    gone.canonical = evicted.canonical.clone();
    gone.config.git_remote_base_url = evicted.config.git_remote_base_url.clone();
    git_in(
        &evicted.canonical,
        &[
            "init",
            "--bare",
            "-q",
            "-b",
            "main",
            &format!("{}.git", gone.project),
        ],
    );
    let cache = Arc::new(
        MirrorCache::open(
            &evicted.root,
            Arc::new(evicted.config.clone()),
            reqwest::Client::new(),
            0,
        )
        .unwrap(),
    );
    for project in [evicted.project, gone.project] {
        let lease = cache.lease(project);
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap();
    }
    let sweep = || {
        let cache = cache.clone();
        async move {
            tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
                .await
                .unwrap()
        }
    };
    sweep().await;
    assert_eq!(cache.known_sizes(), 2);

    set_last_use(&evicted.mirror(), SystemTime::now() - EVICT_IDLE_AFTER * 2);
    std::fs::remove_dir_all(gone.mirror()).unwrap();
    let report = sweep().await;
    assert_eq!(report.evicted, vec![evicted.project]);
    assert_eq!(cache.known_sizes(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_sweeper_keeps_mirrors_in_use_and_removes_idle_ones() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "first");
    let other = Uuid::new_v4();
    git_in(
        &sc.canonical,
        &[
            "init",
            "--bare",
            "-q",
            "-b",
            "main",
            &format!("{other}.git"),
        ],
    );
    let cache = Arc::new(
        MirrorCache::open(
            &sc.root,
            Arc::new(sc.config.clone()),
            reqwest::Client::new(),
            1,
        )
        .unwrap(),
    );
    for project in [sc.project, other] {
        let lease = cache.lease(project);
        cache
            .resolve_main(&lease, Freshness::Fresh, None)
            .await
            .unwrap();
    }
    let other_mirror = cache.root().join(format!("{other}.git"));
    let two_hours_ago = SystemTime::now() - Duration::from_secs(7200);
    set_last_use(&sc.mirror(), two_hours_ago);
    set_last_use(&other_mirror, two_hours_ago);
    std::fs::create_dir_all(cache.root().join(".staging/old")).unwrap();

    // One request still holds this space's mirror.
    let held = cache.lease(sc.project);
    let swept = {
        let cache = cache.clone();
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
    };
    assert_eq!(swept.evicted, vec![other]);
    assert!(swept.total_bytes > 1);
    assert!(sc.mirror().join("HEAD").is_file(), "the held mirror stays");
    assert!(!other_mirror.exists());
    assert_eq!(
        std::fs::read_dir(cache.root().join(".trash"))
            .unwrap()
            .count(),
        0
    );
    // Recent scratch stays.
    assert!(cache.root().join(".staging/old").is_dir());
    drop(held);

    // Released, it was just used: still not idle.
    let swept = {
        let cache = cache.clone();
        tokio::task::spawn_blocking(move || cache.sweep(SystemTime::now()))
            .await
            .unwrap()
    };
    assert!(swept.evicted.is_empty());

    // A removed mirror is fetched again on its next use.
    let lease = cache.lease(other);
    assert_eq!(
        cache
            .resolve_main(&lease, Freshness::Coalesced, None)
            .await
            .unwrap(),
        None
    );
    assert!(other_mirror.join("HEAD").is_file());
}

// ---------------------------------------------------------------------------
// The read routes.
// ---------------------------------------------------------------------------

pub(super) struct Served {
    pub base: String,
    pub cache: Arc<MirrorCache>,
    /// The state the router serves (its semaphores are shared).
    pub state: super::routes::HostedState,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Served {
    fn drop(&mut self) {
        self.server.abort();
    }
}

pub(super) async fn serve(sc: &HostedScenario) -> Served {
    serve_with(sc, |state| state).await
}

/// [`serve`] with the state `adjust` makes of the usual one.
pub(super) async fn serve_with(
    sc: &HostedScenario,
    adjust: impl FnOnce(super::routes::HostedState) -> super::routes::HostedState,
) -> Served {
    serve_with_cache(sc, |cache| cache, adjust).await
}

/// [`serve_with`] with the cache `cache` makes of the usual one.
pub(super) async fn serve_with_cache(
    sc: &HostedScenario,
    cache: impl FnOnce(MirrorCache) -> MirrorCache,
    adjust: impl FnOnce(super::routes::HostedState) -> super::routes::HostedState,
) -> Served {
    let config = Arc::new(sc.config.clone());
    let http = reqwest::Client::new();
    let cache = Arc::new(cache(
        MirrorCache::open(&sc.root, config.clone(), http.clone(), u64::MAX).unwrap(),
    ));
    let auth = crate::route_auth::RouteAuth {
        token_validator: crate::auth::TokenValidator::new(http.clone(), config.jwks_url.clone()),
        config,
        http_client: http,
    };
    let state = adjust(super::routes::HostedState::new(auth, cache.clone()));
    let app = super::routes::router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Served {
        base: format!("http://{address}"),
        cache,
        state,
        server,
    }
}

pub(super) struct Answer {
    pub status: u16,
    pub headers: reqwest::header::HeaderMap,
    pub body: Vec<u8>,
}

impl Answer {
    pub(super) fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|error| panic!("{error}: {}", String::from_utf8_lossy(&self.body)))
    }

    pub(super) fn header(&self, name: &str) -> Option<String> {
        self.headers
            .get(name)
            .map(|value| value.to_str().unwrap().to_string())
    }

    pub(super) fn rev(&self) -> Option<String> {
        self.header("x-instafy-rev")
    }

    pub(super) fn code(&self) -> String {
        self.json()["code"].as_str().unwrap_or_default().to_string()
    }
}

pub(super) async fn get(served: &Served, path: &str) -> Answer {
    let response = reqwest::get(format!("{}{path}", served.base))
        .await
        .unwrap();
    Answer {
        status: response.status().as_u16(),
        headers: response.headers().clone(),
        body: response.bytes().await.unwrap().to_vec(),
    }
}

pub(super) async fn post(served: &Served, path: &str, body: serde_json::Value) -> Answer {
    let response = reqwest::Client::new()
        .post(format!("{}{path}", served.base))
        .json(&body)
        .send()
        .await
        .unwrap();
    Answer {
        status: response.status().as_u16(),
        headers: response.headers().clone(),
        body: response.bytes().await.unwrap().to_vec(),
    }
}

pub(super) fn decoded(answer: &Answer) -> Vec<u8> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(answer.json()["content_base64"].as_str().unwrap())
        .unwrap()
}

/// A space with files, a folder, an executable, a symlink, a submodule and
/// a reserved path on `main`.
fn layout_fixture(sc: &HostedScenario) -> String {
    sc.push(
        &[
            ("README.md", Some(b"hello\n")),
            ("src/lib.rs", Some(b"pub fn lib() {}\n")),
            ("src/nested/deep.rs", Some(b"deep\n")),
            ("Makefile", Some(b"all:\n")),
            (".instafy/state.json", Some(b"{}\n")),
        ],
        "files",
    );
    let target = sc.blob("README.md");
    sc.push_entry("link", "120000", &target, "a link");
    let any_commit = git_in(&sc.work, &["rev-parse", "HEAD"]);
    sc.push_entry("vendor/sub", "160000", &any_commit, "a submodule")
}

#[tokio::test(flavor = "multi_thread")]
async fn status_answers_stateless_with_no_git_and_no_fetch() {
    let sc = HostedScenario::new();
    // Not even a canonical repository: status must not look.
    std::fs::remove_dir_all(sc.remote()).unwrap();
    let served = serve(&sc).await;

    let answer = get(&served, "/git/status?scope=src&offset=5&limit=1").await;
    assert_eq!(answer.status, 200);
    let body = answer.json();
    assert_eq!(body["supported"], true);
    assert_eq!(body["stateless"], true);
    assert_eq!(body["dirtyCount"], 0);
    assert_eq!(body["dirtyPaths"], serde_json::json!([]));
    assert_eq!(body["dirtyGroups"], serde_json::json!([]));
    assert_eq!(body["pageOffset"], 5);
    assert_eq!(body["pageLimit"], 1);
    assert_eq!(body["hasMoreFiles"], false);
    assert_eq!(served.cache.fetches_started(), 0);
    assert!(!sc.mirror().exists());
}

/// Spec test 13 on one thread: on a current-thread runtime the server's
/// tasks, middleware included, run on the test thread, where every git
/// process is replaced by a script that records it and fails. None runs.
#[tokio::test(flavor = "current_thread")]
async fn status_starts_no_git_process() {
    let sc = HostedScenario::new();
    let log = sc.root.parent().unwrap().join("git-calls.log");
    let _wrapper = crate::test_support::GitWrapper::install(
        sc.root.parent().unwrap(),
        &format!("echo \"$@\" >> '{}'\nexit 1", log.display()),
    );
    let served = serve(&sc).await;
    let answer = get(&served, "/git/status?offset=2&limit=3").await;
    assert_eq!(answer.status, 200);
    let body = answer.json();
    assert_eq!(body["stateless"], true);
    assert_eq!(body["pageOffset"], 2);
    assert_eq!(body["pageLimit"], 3);
    assert!(
        !log.exists(),
        "git ran: {:?}",
        std::fs::read_to_string(&log)
    );
    assert_eq!(served.cache.fetches_started(), 0);
    assert!(!sc.mirror().exists());

    // The wrapper does reach git started on this thread.
    let _ = crate::workspace_git::WorkspaceGit::bare(&sc.root, None).run(&["--version"]);
    assert!(log.exists(), "the recording script never ran");
}

#[tokio::test(flavor = "multi_thread")]
async fn listings_show_files_and_folders_from_main_with_blob_ids() {
    let sc = HostedScenario::new();
    let head = layout_fixture(&sc);
    let served = serve(&sc).await;

    let answer = get(&served, "/entries").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.rev().as_deref(), Some(head.as_str()));
    let listed = answer.json();
    let names: Vec<(&str, &str)> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["name"].as_str().unwrap(),
                entry["kind"].as_str().unwrap(),
            )
        })
        .collect();
    // No link, no submodule, no reserved path; sorted by name.
    assert_eq!(
        names,
        vec![
            ("Makefile", "file"),
            ("README.md", "file"),
            ("src", "directory"),
            ("vendor", "directory"),
        ]
    );
    let readme = &listed[1];
    assert_eq!(readme["path"], "README.md");
    assert_eq!(readme["size"], 6);
    assert_eq!(readme["extension"], "md");
    assert_eq!(readme["mimeType"], "text/markdown");
    assert_eq!(readme["modified"], serde_json::Value::Null);
    assert_eq!(
        readme["blobOid"],
        git_in(&sc.work, &["rev-parse", "HEAD:README.md"])
    );
    assert_eq!(listed[2]["hasChildren"], true);
    assert!(listed[2].get("blobOid").is_none());

    // A folder, a file, and the sync parameter old clients send.
    let src = get(&served, "/entries?path=src&sync=blocking").await.json();
    assert_eq!(src[0]["path"], "src/lib.rs");
    assert_eq!(src[1]["path"], "src/nested");
    let file = get(&served, "/entries?path=src/lib.rs").await.json();
    assert_eq!(file.as_array().unwrap().len(), 1);
    assert_eq!(file[0]["name"], "lib.rs");

    // Nothing there, and things reads never show.
    let absent = get(&served, "/entries?path=missing").await;
    assert_eq!((absent.status, absent.code().as_str()), (404, "not_found"));
    assert_eq!(absent.rev().as_deref(), Some(head.as_str()));
    for hidden in ["link", "vendor/sub", ".instafy"] {
        let answer = get(&served, &format!("/entries?path={hidden}")).await;
        assert_eq!(
            (answer.status, answer.code().as_str()),
            (404, "unsupported_entry"),
            "{hidden}"
        );
    }
    let invalid = get(&served, "/entries?path=../x").await;
    assert_eq!(
        (invalid.status, invalid.code().as_str()),
        (400, "invalid_path")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn file_reads_name_the_blob_and_code_every_404() {
    let sc = HostedScenario::new();
    let head = layout_fixture(&sc);
    let served = serve(&sc).await;
    let readme_blob = git_in(&sc.work, &["rev-parse", "HEAD:README.md"]);

    // Old clients add `encoding=base64`; unknown parameters are ignored.
    let answer = get(&served, "/files/README.md?encoding=base64").await;
    assert_eq!(answer.status, 200);
    assert_eq!(decoded(&answer), b"hello\n");
    let body = answer.json();
    assert_eq!(body["path"], "README.md");
    assert_eq!(body["encoding"], "base64");
    assert_eq!(body["size"], 6);
    assert_eq!(body["mime_type"], "text/markdown");
    assert_eq!(body["modified"], serde_json::Value::Null);
    assert_eq!(answer.header("x-instafy-blob"), Some(readme_blob.clone()));
    assert_eq!(answer.rev(), Some(head.clone()));

    let raw = get(&served, "/raw/README.md").await;
    assert_eq!(raw.status, 200);
    assert_eq!(raw.body, b"hello\n");
    assert_eq!(raw.header("x-instafy-blob"), Some(readme_blob));
    assert_eq!(raw.rev(), Some(head.clone()));
    assert_eq!(raw.header("content-type").as_deref(), Some("text/markdown"));
    assert_eq!(
        raw.header("x-content-type-options").as_deref(),
        Some("nosniff")
    );
    assert!(raw
        .header("content-security-policy")
        .unwrap()
        .contains("sandbox"));

    // Only a path the tree lacks is not_found, and it names the commit.
    for (path, code) in [
        ("missing.md", "not_found"),
        ("link/below", "not_found"),
        ("link", "unsupported_entry"),
        ("vendor/sub", "unsupported_entry"),
        ("src", "unsupported_entry"),
        (".instafy/state.json", "unsupported_entry"),
    ] {
        for route in ["files", "raw"] {
            let answer = get(&served, &format!("/{route}/{path}")).await;
            assert_eq!(
                (answer.status, answer.code().as_str()),
                (404, code),
                "{route}/{path}"
            );
            assert_eq!(answer.rev(), Some(head.clone()), "{route}/{path}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_space_lists_nothing_and_names_no_commit() {
    let sc = HostedScenario::new();
    let served = serve(&sc).await;

    let listed = get(&served, "/entries").await;
    assert_eq!(listed.status, 200);
    assert_eq!(listed.json(), serde_json::json!([]));
    assert_eq!(listed.rev(), None);

    let file = get(&served, "/files/README.md").await;
    assert_eq!((file.status, file.code().as_str()), (404, "not_found"));
    assert_eq!(file.rev(), None);

    let history = get(&served, "/git/history").await;
    assert_eq!(history.status, 200);
    let body = history.json();
    assert_eq!(body["entries"], serde_json::json!([]));
    assert_eq!(body["hasMore"], false);
    assert_eq!(body["branch"], "main");
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_at_a_rev_fetch_once_and_never_show_unknown_commits() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve(&sc).await;
    assert_eq!(get(&served, "/entries").await.rev(), Some(first.clone()));

    // A newer commit the mirror has not fetched yet is fetched for the read.
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");
    let answer = get(&served, &format!("/files/README.md?rev={second}")).await;
    assert_eq!(answer.status, 200);
    assert_eq!(decoded(&answer), b"two\n");
    assert_eq!(answer.rev(), Some(second.clone()));

    // An older one reads from the mirror.
    let answer = get(&served, &format!("/files/README.md?rev={first}")).await;
    assert_eq!(decoded(&answer), b"one\n");
    assert_eq!(answer.rev(), Some(first.clone()));
    let listed = get(&served, &format!("/entries?rev={}", first.to_uppercase())).await;
    assert_eq!(listed.status, 200);
    assert_eq!(listed.rev(), Some(first.clone()));

    // A commit canonical never had, and bad values.
    let unknown = "0123456789abcdef0123456789abcdef01234567";
    let answer = get(&served, &format!("/files/README.md?rev={unknown}")).await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (404, "rev_not_found")
    );
    assert_eq!(answer.rev(), None);
    let answer = get(&served, "/files/README.md?rev=main").await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (400, "invalid_rev")
    );
    let answer = get(
        &served,
        &format!(
            "/files/README.md?rev={first}&ref=refs/instafy/recovery/{}/x",
            Uuid::new_v4()
        ),
    )
    .await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (400, "invalid_ref")
    );
    // Empty values count as absent.
    let answer = get(&served, "/files/README.md?rev=&ref=").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.rev(), Some(second));
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_at_a_ref_show_its_tip_and_never_main() {
    let sc = HostedScenario::new();
    let head = sc.push(&[("README.md", Some(b"saved\n"))], "saved");
    let unsaved = sc.side_commit(
        &[("README.md", b"unsaved\n"), ("notes/new.md", b"new\n")],
        "unsaved work\n\nInstafy-Recovery-Kind: unsaved\nInstafy-Path: README.md\nInstafy-Path: notes/new.md",
    );
    let origin = Uuid::new_v4();
    let reference = format!("refs/instafy/recovery/{origin}/unsaved-1");
    sc.push_ref(&unsaved, &reference);
    // An annotated tag of the same work under another recovery name.
    git_in(&sc.work, &["tag", "-a", "-m", "kept", "kept-tag", &unsaved]);
    let tag = git_in(&sc.work, &["rev-parse", "kept-tag"]);
    let tagged = format!("refs/instafy/recovery/{origin}/unsaved-tagged");
    sc.push_ref(&tag, &tagged);
    let served = serve(&sc).await;

    let answer = get(&served, &format!("/files/README.md?ref={reference}")).await;
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    assert_eq!(decoded(&answer), b"unsaved\n");
    assert_eq!(answer.rev(), Some(unsaved.clone()));
    let listed = get(&served, &format!("/entries?path=notes&ref={reference}")).await;
    assert_eq!(listed.json()[0]["path"], "notes/new.md");
    assert_eq!(listed.rev(), Some(unsaved.clone()));
    let absent = get(&served, &format!("/files/gone.md?ref={reference}")).await;
    assert_eq!((absent.status, absent.code().as_str()), (404, "not_found"));
    assert_eq!(absent.rev(), Some(unsaved.clone()), "never main's commit");

    // The tag's own id is what the listing calls the item's rev.
    let answer = get(&served, &format!("/raw/README.md?ref={tagged}")).await;
    assert_eq!(answer.body, b"unsaved\n");
    assert_eq!(answer.rev(), Some(tag));

    // A recovery commit is read through its ref only: no ref reaches it.
    let answer = get(&served, &format!("/files/README.md?rev={unsaved}")).await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (404, "rev_not_found")
    );

    // A ref canonical does not have, and names outside the namespaces.
    let gone = format!("refs/instafy/recovery/{origin}/gone");
    let answer = get(&served, &format!("/files/README.md?ref={gone}")).await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (404, "rev_not_found")
    );
    assert_eq!(answer.rev(), None);
    for bad in [
        "refs/heads/main",
        "refs/instafy/recovery/not-a-uuid/x",
        "main",
    ] {
        let answer = get(&served, &format!("/files/README.md?ref={bad}")).await;
        assert_eq!(
            (answer.status, answer.code().as_str()),
            (400, "invalid_ref"),
            "{bad}"
        );
    }
    // Main is untouched by all of this.
    assert_eq!(get(&served, "/entries").await.rev(), Some(head));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_over_the_read_limit_is_too_large() {
    let sc = HostedScenario::new();
    let big = vec![b'x'; (super::read::MAX_READ_BYTES + 1) as usize];
    let head = sc.push(
        &[("big.bin", Some(&big)), ("small.txt", Some(b"ok\n"))],
        "big",
    );
    let served = serve(&sc).await;
    for route in ["files", "raw"] {
        let answer = get(&served, &format!("/{route}/big.bin")).await;
        assert_eq!((answer.status, answer.code().as_str()), (413, "too_large"));
        assert_eq!(answer.rev(), Some(head.clone()));
    }
    let listed = get(&served, "/entries").await.json();
    assert_eq!(listed[0]["size"], super::read::MAX_READ_BYTES + 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn history_pages_follow_first_parents_with_actors_and_merges() {
    let sc = HostedScenario::new();
    let root = sc.push_as("instafy-origin", "gateway@instafy.dev", "bootstrap");
    let saved = sc.push_as(
        "Ada Lovelace",
        "p1-3ujoyn5txgxsverj7psd@users.noreply.instafy.dev",
        "Update README.md",
    );
    // A merge with a side branch, as a runtime publish makes one.
    git_in(&sc.work, &["checkout", "-q", "-b", "side", &root]);
    std::fs::write(sc.work.join("side.txt"), "side\n").unwrap();
    git_in(&sc.work, &["add", "side.txt"]);
    git_in(&sc.work, &["commit", "-q", "-m", "agent work"]);
    git_in(&sc.work, &["checkout", "-q", "main"]);
    git_in(&sc.work, &["reset", "-q", "--hard", &saved]);
    git_in(
        &sc.work,
        &["merge", "-q", "--no-ff", "side", "-m", "publish"],
    );
    let merge = git_in(&sc.work, &["rev-parse", "HEAD"]);
    let remote = sc.remote();
    git_in(
        &sc.work,
        &[
            "push",
            "-q",
            remote.to_str().unwrap(),
            "HEAD:refs/heads/main",
        ],
    );
    let external = sc.push_as("Someone", "someone@example.com", "from GitHub");
    let served = serve(&sc).await;

    let answer = get(&served, "/git/history?limit=3").await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.rev(), Some(external.clone()));
    let body = answer.json();
    assert_eq!(body["branch"], "main");
    assert_eq!(body["headRef"], "main");
    assert_eq!(body["hasMore"], true);
    let entries = body["entries"].as_array().unwrap();
    let rows: Vec<(&str, &str, u64)> = entries
        .iter()
        .map(|entry| {
            (
                entry["commit"].as_str().unwrap(),
                entry["actor"].as_str().unwrap(),
                entry["parentCount"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            (external.as_str(), "external", 1),
            (merge.as_str(), "service", 2),
            (saved.as_str(), "user", 1),
        ]
    );
    assert_eq!(entries[1]["firstParent"], saved.as_str());
    assert_eq!(entries[2]["authorName"], "Ada Lovelace");

    let rest = get(&served, "/git/history?limit=3&skip=3").await.json();
    let rest: Vec<&str> = rest["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["commit"].as_str().unwrap())
        .collect();
    // The side commit is not on the first-parent chain.
    assert_eq!(rest, vec![root.as_str()]);
    assert_eq!(
        get(&served, "/git/history?limit=3&skip=3").await.json()["hasMore"],
        false
    );
    let last = get(&served, "/git/history?limit=4").await.json();
    assert_eq!(last["hasMore"], false);
    assert_eq!(last["entries"][3]["parentCount"], 0);
    assert!(last["entries"][3].get("firstParent").is_none());
    // At most 50 a page, at least 1.
    let one = get(&served, "/git/history?limit=0").await.json();
    assert_eq!(one["entries"].as_array().unwrap().len(), 1);
}

/// A page holds at most 50 entries (the shared walk's cap), and `hasMore`
/// looks one past the page, so a page that ends exactly at the root says
/// so.
#[tokio::test(flavor = "multi_thread")]
async fn history_pages_hold_at_most_fifty_and_know_when_more_follow() {
    let sc = HostedScenario::new();
    for index in 0..51 {
        git_in(
            &sc.work,
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                &format!("save {index}"),
            ],
        );
    }
    let head = git_in(&sc.work, &["rev-parse", "HEAD"]);
    let remote = sc.remote();
    git_in(
        &sc.work,
        &[
            "push",
            "-q",
            remote.to_str().unwrap(),
            "HEAD:refs/heads/main",
        ],
    );
    let served = serve(&sc).await;

    let page = get(&served, "/git/history?limit=500").await.json();
    assert_eq!(page["entries"].as_array().unwrap().len(), 50);
    assert_eq!(page["entries"][0]["commit"], head.as_str());
    assert_eq!(page["hasMore"], true);
    let exact = get(&served, "/git/history?limit=50&skip=1").await.json();
    assert_eq!(exact["entries"].as_array().unwrap().len(), 50);
    assert_eq!(exact["hasMore"], false);
    let last = get(&served, "/git/history?limit=50&skip=50").await.json();
    assert_eq!(last["entries"].as_array().unwrap().len(), 1);
    assert_eq!(last["entries"][0]["subject"], "save 0");
    assert_eq!(last["entries"][0]["parentCount"], 0);
    assert_eq!(last["hasMore"], false);
    let past = get(&served, "/git/history?skip=51").await.json();
    assert_eq!(past["entries"], serde_json::json!([]));
    assert_eq!(past["hasMore"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn review_and_diff_read_objects_only() {
    let sc = HostedScenario::new();
    let first = sc.push(
        &[
            ("README.md", Some(b"one\n")),
            ("old.md", Some(b"old name\nsame\nlines\n")),
            ("tmp/cache.txt", Some(b"x\n")),
        ],
        "first",
    );
    let second = sc.push(
        &[
            ("README.md", Some(b"two\n")),
            ("old.md", None),
            ("new.md", Some(b"old name\nsame\nlines\n")),
        ],
        "second",
    );
    let third = sc.push(&[("other.md", Some(b"other\n"))], "third");
    let served = serve(&sc).await;

    let review = get(&served, &format!("/git/history/review?commit={second}")).await;
    assert_eq!(review.status, 200);
    let body = review.json();
    assert_eq!(body["commit"], second.as_str());
    assert_eq!(body["parentCount"], 1);
    let changed: Vec<(&str, &str)> = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["path"].as_str().unwrap(),
                entry["code"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(changed, vec![("README.md", "M"), ("new.md", "R")]);
    // The root commit lists everything it added, except sync-reserved paths.
    let root = get(&served, &format!("/git/history/review?commit={first}"))
        .await
        .json();
    assert_eq!(root["parentCount"], 0);
    let added: Vec<&str> = root["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    assert_eq!(added, vec!["README.md", "old.md"]);
    let missing = get(&served, "/git/history/review").await.json();
    assert_eq!(missing["error"], "missing commit");

    let diff = get(
        &served,
        &format!("/git/diff?path=README.md&commit={second}"),
    )
    .await;
    let text = diff.json()["diff"].as_str().unwrap().to_string();
    assert!(text.contains("-one") && text.contains("+two"), "{text}");
    let between = get(
        &served,
        &format!("/git/diff?path=README.md&base={first}&commit={third}"),
    )
    .await
    .json();
    assert!(between["diff"].as_str().unwrap().contains("+two"));
    // Neither: the last change of the path on main.
    let last = get(&served, "/git/diff?path=README.md").await.json();
    assert!(last["diff"].as_str().unwrap().contains("+two"));
    // A root commit diffs against the empty tree.
    let root_diff = get(&served, &format!("/git/diff?path=README.md&commit={first}")).await;
    assert!(root_diff.json()["diff"].as_str().unwrap().contains("+one"));
    let reserved = get(&served, "/git/diff?path=.instafy/x").await;
    assert_eq!(reserved.status, 404);

    // A commit this space does not have (a turn whose save failed, a commit
    // only an earlier gateway's working copy held) is answered in the
    // usual shape with an error: clients read any 404 here as "no version
    // tracking in this space".
    let gone = "0123456789abcdef0123456789abcdef01234567";
    let unknown = get(&served, &format!("/git/diff?path=README.md&commit={gone}")).await;
    assert_eq!(unknown.status, 200, "{}", unknown.json());
    let body = unknown.json();
    assert_eq!(
        (
            body["supported"].clone(),
            body["diff"].clone(),
            body["code"].clone(),
            body["commit"].clone()
        ),
        (
            serde_json::json!(true),
            serde_json::json!(""),
            serde_json::json!("rev_not_found"),
            serde_json::json!(gone)
        )
    );
    assert!(body["error"].is_string());
    let unknown = get(&served, &format!("/git/history/review?commit={gone}")).await;
    assert_eq!(unknown.status, 200, "{}", unknown.json());
    let body = unknown.json();
    assert_eq!(body["supported"], true);
    assert_eq!(body["entries"], serde_json::json!([]));
    assert_eq!(body["code"], "rev_not_found");
    assert!(body["error"].is_string());
    // An unknown base: the commit's own change instead.
    let fallback = get(
        &served,
        &format!("/git/diff?path=README.md&base={gone}&commit={second}"),
    )
    .await;
    assert_eq!(fallback.status, 200, "{}", fallback.json());
    let text = fallback.json()["diff"].as_str().unwrap().to_string();
    assert!(text.contains("-one") && text.contains("+two"), "{text}");
    assert!(fallback.json().get("code").is_none());
    // Malformed ids are still refused.
    let bad = get(&served, "/git/diff?path=README.md&commit=not-a-commit").await;
    assert_eq!(bad.status, 400);
}

/// A chat card asks for the diff of every file of a turn: when the space
/// does not have that commit (or base), the first ask fetches canonical
/// once and the answer is remembered for a short while, so the rest of
/// the card does not fetch again per file. Known commits never fetch.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_of_an_unknown_version_fetches_once_not_per_file() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("a.txt", Some(b"a\n")), ("b.txt", Some(b"b\n"))], "first");
    let second = sc.push(
        &[("a.txt", Some(b"a2\n")), ("b.txt", Some(b"b2\n"))],
        "second",
    );
    let served = serve(&sc).await;
    get(&served, "/entries").await;
    let gone = "0123456789abcdef0123456789abcdef01234567";

    let before = served.cache.fetches_started();
    for path in ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"] {
        let answer = get(&served, &format!("/git/diff?path={path}&commit={gone}")).await;
        assert_eq!(answer.json()["code"], "rev_not_found");
    }
    let review = get(&served, &format!("/git/history/review?commit={gone}")).await;
    assert_eq!(review.json()["code"], "rev_not_found");
    assert_eq!(served.cache.fetches_started() - before, 1);

    let before = served.cache.fetches_started();
    for path in ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"] {
        let answer = get(
            &served,
            &format!("/git/diff?path={path}&commit={second}&base={gone}"),
        )
        .await;
        assert_eq!(answer.status, 200, "{}", answer.json());
        assert!(answer.json()["code"].is_null(), "{}", answer.json());
    }
    assert_eq!(served.cache.fetches_started() - before, 0);

    let before = served.cache.fetches_started();
    for path in ["a.txt", "b.txt"] {
        let answer = get(
            &served,
            &format!("/git/diff?path={path}&commit={second}&base={first}"),
        )
        .await;
        assert!(answer.json()["diff"].as_str().unwrap().contains("+a2") || path == "b.txt");
    }
    assert_eq!(served.cache.fetches_started() - before, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn unsaved_work_is_reviewed_through_its_ref() {
    let sc = HostedScenario::new();
    let head = sc.push(&[("README.md", Some(b"saved\n"))], "saved");
    let unsaved = sc.side_commit(&[("README.md", b"unsaved\n")], "unsaved");
    let reference = format!("refs/instafy/recovery/{}/unsaved-1", Uuid::new_v4());
    sc.push_ref(&unsaved, &reference);
    let served = serve(&sc).await;

    let diff = get(
        &served,
        &format!("/git/diff?path=README.md&commit={unsaved}&base={head}&ref={reference}"),
    )
    .await;
    assert_eq!(diff.status, 200, "{}", String::from_utf8_lossy(&diff.body));
    let text = diff.json()["diff"].as_str().unwrap().to_string();
    assert!(
        text.contains("-saved") && text.contains("+unsaved"),
        "{text}"
    );
    let review = get(
        &served,
        &format!("/git/history/review?commit={unsaved}&ref={reference}"),
    )
    .await;
    assert_eq!(review.json()["entries"][0]["path"], "README.md");

    // The ref moved since the client listed it.
    let moved = get(
        &served,
        &format!("/git/diff?path=README.md&commit={head}&ref={reference}"),
    )
    .await;
    assert_eq!(
        (moved.status, moved.code().as_str()),
        (409, "recovery_ref_moved")
    );
    assert_eq!(moved.json()["rev"], unsaved.as_str());

    // The ref is gone (dismissed meanwhile): the usual shape with an error.
    git_in(&sc.remote(), &["update-ref", "-d", &reference]);
    for route in [
        format!("/git/history/review?commit={unsaved}&ref={reference}"),
        format!("/git/diff?path=README.md&commit={unsaved}&ref={reference}"),
    ] {
        let answer = get(&served, &route).await;
        assert_eq!(answer.status, 200, "{route}: {}", answer.json());
        assert_eq!(answer.json()["code"], "rev_not_found", "{route}");
        assert_eq!(answer.json()["supported"], true, "{route}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_recovery_list_marks_work_the_gateway_restored() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"saved\n"))], "saved");
    let origin = Uuid::new_v4();
    let conflict = sc.side_commit(
        &[("README.md", b"theirs\n")],
        "conflicting work\n\nInstafy-Recovery-Kind: conflict\nInstafy-Conflict: README.md",
    );
    let conflict_ref = format!("refs/instafy/recovery/{origin}/conflict-1");
    sc.push_ref(&conflict, &conflict_ref);
    let kept = sc.side_commit(
        &[("draft.md", b"draft\n")],
        "kept\n\nInstafy-Recovery-Kind: unsaved\nInstafy-Path: draft.md",
    );
    let kept_ref = format!("refs/instafy/recovery/{origin}/unsaved-1");
    sc.push_ref(&kept, &kept_ref);
    // The gateway restored the kept ref; an agent forged a restore of
    // the conflict ref under an address of its own (a runtime save keeps
    // its committer when it lands on main). Restores by Desktop count too:
    // `a_restore_recorded_in_one_mode_counts_in_the_other`.
    let restore = sc.push_as(
        &sc.config.git_author_name,
        &sc.config.git_author_email,
        &format!("Restore unsaved work\n\nInstafy-Restored-From: {kept_ref}"),
    );
    sc.push_as(
        "instafy-origin",
        "agent@instafy.dev",
        &format!("Restore unsaved work\n\nInstafy-Restored-From: {conflict_ref}"),
    );
    let served = serve(&sc).await;

    let answer = get(&served, "/git/recovery").await;
    assert_eq!(
        answer.status,
        200,
        "{}",
        String::from_utf8_lossy(&answer.body)
    );
    let body = answer.json();
    assert_eq!(body["supported"], true);
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    let by_ref = |name: &str| {
        entries
            .iter()
            .find(|entry| entry["ref"] == name)
            .unwrap_or_else(|| panic!("{name} listed"))
            .clone()
    };
    let kept_item = by_ref(&kept_ref);
    assert_eq!(kept_item["kind"], "unsaved");
    assert_eq!(kept_item["restoredRev"], restore.as_str());
    assert_eq!(kept_item["paths"], serde_json::json!(["draft.md"]));
    let conflict_item = by_ref(&conflict_ref);
    assert_eq!(conflict_item["kind"], "conflict");
    assert_eq!(conflict_item["paths"], serde_json::json!(["README.md"]));
    assert_eq!(conflict_item["origin"], origin.to_string());
    assert!(
        conflict_item.get("restoredRev").is_none(),
        "only restore commits by the gateway or Desktop count"
    );
    assert!(conflict_item["base"].is_string());

    // No refs at all.
    let empty = HostedScenario::new();
    empty.push(&[("README.md", Some(b"x\n"))], "x");
    let served = serve(&empty).await;
    let answer = get(&served, "/git/recovery").await.json();
    assert_eq!(answer["entries"], serde_json::json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_confirms_a_commit_on_main_and_saves_nothing() {
    let sc = HostedScenario::new();
    let first = sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve(&sc).await;
    let second = sc.push(&[("README.md", Some(b"two\n"))], "second");

    // A write always sees canonical as it is now.
    let answer = post(
        &served,
        "/git/sync",
        serde_json::json!({ "expectedRev": first }),
    )
    .await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.json()["rev"], second.as_str());
    assert_eq!(answer.json()["baseRev"], second.as_str());

    let unsaved = sc.side_commit(&[("README.md", b"elsewhere\n")], "not on main");
    let answer = post(
        &served,
        "/git/sync",
        serde_json::json!({ "expectedRev": unsaved }),
    )
    .await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (409, "rev_not_on_main")
    );
    assert_eq!(answer.json()["head"], second.as_str());

    let answer = post(
        &served,
        "/git/sync",
        serde_json::json!({ "message": "instafy: sync", "paths": ["README.md"] }),
    )
    .await;
    assert_eq!(answer.status, 200);
    assert_eq!(answer.json()["committed"], false);
    assert_eq!(answer.json()["rev"], second.as_str());
    assert_eq!(sc.canonical_main(), Some(second));

    let answer = post(
        &served,
        "/git/sync",
        serde_json::json!({ "mode": "refresh" }),
    )
    .await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (400, "not_supported")
    );
    let answer = post(
        &served,
        "/git/sync",
        serde_json::json!({ "expectedRev": "abc" }),
    )
    .await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (400, "invalid_rev")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn working_copy_routes_are_refused() {
    let sc = HostedScenario::new();
    sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve(&sc).await;
    let answer = post(
        &served,
        "/git/revert",
        serde_json::json!({ "paths": ["README.md"] }),
    )
    .await;
    assert_eq!(
        (answer.status, answer.code().as_str()),
        (400, "not_supported")
    );
    for route in ["/git/flush", "/git/flush/resume"] {
        let answer = post(&served, route, serde_json::json!({})).await;
        assert_eq!(answer.status, 404, "{route}");
    }
    assert_eq!(get(&served, "/browser/capabilities").await.status, 404);
    assert_eq!(
        sc.canonical_main(),
        Some(git_in(&sc.work, &["rev-parse", "HEAD"]))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_the_cache_between_reads_changes_nothing() {
    let sc = HostedScenario::new();
    let first = sc.push(
        &[("README.md", Some(b"one\n")), ("a/b.txt", Some(b"b\n"))],
        "first",
    );
    sc.push(&[("README.md", Some(b"two\n"))], "second");
    let served = serve(&sc).await;
    let reads = [
        "/entries".to_string(),
        "/entries?path=a".to_string(),
        "/files/README.md".to_string(),
        format!("/files/README.md?rev={first}"),
        "/git/history?limit=5".to_string(),
        "/git/diff?path=README.md".to_string(),
        format!("/git/history/review?commit={first}"),
    ];
    let mut before = Vec::new();
    for read in &reads {
        let answer = get(&served, read).await;
        assert_eq!(answer.status, 200, "{read}");
        before.push((answer.body.clone(), answer.rev()));
    }
    std::fs::remove_dir_all(sc.root.join(".git-cache")).unwrap();
    std::fs::create_dir(sc.root.join(".git-cache")).unwrap();
    // Past the two-second window, so the reads fetch again.
    tokio::time::sleep(Duration::from_millis(2100)).await;
    for (read, expected) in reads.iter().zip(before) {
        let answer = get(&served, read).await;
        assert_eq!(answer.status, 200, "{read}");
        assert_eq!((answer.body.clone(), answer.rev()), expected, "{read}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn every_route_but_health_needs_a_bearer() {
    let mut sc = HostedScenario::new();
    sc.config.skip_auth = false;
    sc.push(&[("README.md", Some(b"one\n"))], "first");
    let served = serve(&sc).await;
    assert_eq!(get(&served, "/healthz").await.status, 200);
    for route in [
        "/entries",
        "/files/README.md",
        "/raw/README.md?token=not-a-token",
        "/git/status",
        "/git/history",
        "/git/history/review?commit=x",
        "/git/diff?path=README.md",
        "/git/recovery",
    ] {
        assert_eq!(get(&served, route).await.status, 401, "{route}");
    }
    for route in [
        "/apply-json",
        "/apply/status",
        "/git/sync",
        "/git/revert",
        "/git/revert-commit",
        "/git/recovery/restore",
        "/git/recovery/dismiss",
    ] {
        let answer = post(&served, route, serde_json::json!({})).await;
        assert_eq!(answer.status, 401, "{route}");
    }
    assert_eq!(served.cache.fetches_started(), 0);
    assert!(!sc.mirror().exists());
}
