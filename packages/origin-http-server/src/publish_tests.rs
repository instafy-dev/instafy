//! End-to-end publish scenarios against real git: a bare canonical remote
//! (optionally running the shard's real update hook, rendered from
//! git-service), a workspace checkout, and a second clone standing in for
//! everyone else who writes to `main`.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use reqwest::Url;
use tempfile::TempDir;
use uuid::Uuid;

use crate::config::ServerConfig;
use crate::git::ensure_git_checkout;
use crate::publish::{
    flush, publish, refresh, revert_commit, PublishContext, PublishReport, PublishRequest,
    Selection, SyncStatus,
};
use crate::publish_policy::RejectReason;
use crate::push::{clear_push_hook, set_push_hook, PushHookAction};
use crate::recovery::{
    LOCAL_RECOVERY_DISMISSED_ROOT, LOCAL_RECOVERY_PUSHED_ROOT, LOCAL_RECOVERY_ROOT,
};
use crate::test_support::{git_in, git_output, ig, install_script, install_shard_hook, GitWrapper};
#[cfg(unix)]
use crate::test_support::{index_leftovers, touch};
use crate::workspace_git::GitIdentity;

const README: &str = "one\ntwo\nthree\nfour\nfive\n";

struct Scenario {
    _dir: TempDir,
    root: PathBuf,
    remote: PathBuf,
    ws: PathBuf,
    other: PathBuf,
    config: ServerConfig,
}

#[derive(Default)]
struct Options {
    /// Run the shard's real update hook on the remote.
    hook: bool,
    /// Environment for the hook (GIT_DENY_PATHS, GIT_MAX_BLOB_BYTES).
    hook_env: Vec<(&'static str, &'static str)>,
    /// A Desktop folder instead of a hosted checkout.
    desktop: bool,
    /// Start from an empty remote.
    empty: bool,
    /// Extra files in the seed commit.
    seed: Vec<(&'static str, Vec<u8>)>,
}

impl Scenario {
    fn new(options: Options) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let remote = root.join("remote.git");
        git_in(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                remote.to_str().unwrap(),
            ],
        );
        if options.hook {
            install_shard_hook(&remote, &options.hook_env);
        }
        if !options.empty {
            let seed = root.join("seed");
            fs::create_dir_all(&seed).unwrap();
            git_in(&seed, &["init", "-q", "-b", "main"]);
            configure_identity(&seed, "Seed");
            write(&seed, "README.md", README.as_bytes());
            write(&seed, "doc.md", b"alpha\nbeta\ngamma\ndelta\n");
            write(&seed, "logo.bin", &[0u8, 159, 146, 150, 0, 1, 2, 3]);
            for (path, bytes) in &options.seed {
                write(&seed, path, bytes);
            }
            git_in(&seed, &["add", "-A"]);
            git_in(&seed, &["commit", "-q", "-m", "init"]);
            git_in(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);
        }
        let ws = root.join("ws");
        fs::create_dir_all(&ws).unwrap();
        let config = ServerConfig {
            project_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            workspace_root: ws.clone(),
            git_remote_url: Some(format!("file://{}", remote.display())),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Origin".to_string(),
            git_author_email: "origin@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: Url::parse("http://127.0.0.1:9").unwrap(),
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: Url::parse("http://127.0.0.1:9/.well-known/jwks.json").unwrap(),
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(60),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: !options.desktop,
        };
        ensure_git_checkout(&config, None).expect("initial checkout");
        let other = root.join("other");
        if options.empty {
            fs::create_dir_all(&other).unwrap();
            git_in(&other, &["init", "-q", "-b", "main"]);
            git_in(
                &other,
                &["remote", "add", "origin", remote.to_str().unwrap()],
            );
        } else {
            git_in(
                &root,
                &[
                    "clone",
                    "-q",
                    "--branch",
                    "main",
                    remote.to_str().unwrap(),
                    other.to_str().unwrap(),
                ],
            );
        }
        configure_identity(&other, "Studio User");
        Scenario {
            _dir: dir,
            root,
            remote,
            ws,
            other,
            config,
        }
    }

    fn ctx(&self, can_write: bool) -> PublishContext<'_> {
        PublishContext {
            config: &self.config,
            workspace_root: &self.ws,
            token: None,
            can_write,
        }
    }

    fn publish(&self, selection: Selection) -> PublishReport {
        self.try_publish(selection).expect("publish")
    }

    fn try_publish(
        &self,
        selection: Selection,
    ) -> Result<PublishReport, crate::error::OriginError> {
        publish(
            &self.ctx(true),
            PublishRequest {
                selection,
                message: "instafy: agent sync".to_string(),
                author: None,
                budget: Duration::from_secs(30),
            },
        )
    }

    fn publish_paths(&self, paths: &[&str]) -> PublishReport {
        self.publish(Selection::Paths(
            paths.iter().map(|p| p.to_string()).collect(),
        ))
    }

    fn write(&self, path: &str, bytes: &[u8]) {
        write(&self.ws, path, bytes);
    }

    /// Commit in the workspace as the agent would, with its own identity.
    fn agent_commit(&self, paths: &[&str], message: &str) -> String {
        let mut args = vec!["add", "-A", "--"];
        args.extend_from_slice(paths);
        ig(&self.ws, &args);
        ig(
            &self.ws,
            &[
                "-c",
                "user.name=Ada Agent",
                "-c",
                "user.email=ada@example.com",
                "commit",
                "-q",
                "--no-gpg-sign",
                "-m",
                message,
            ],
        );
        ig(&self.ws, &["rev-parse", "HEAD"])
    }

    /// Someone else saves `files` to canonical main (None deletes).
    fn push_other(&self, files: &[(&str, Option<&[u8]>)], message: &str) -> String {
        let _ = git_output(
            &self.other,
            &["pull", "-q", "--ff-only", "origin", "main"],
            None,
        );
        for (path, contents) in files {
            match contents {
                Some(bytes) => write(&self.other, path, bytes),
                None => fs::remove_file(self.other.join(path)).unwrap(),
            }
        }
        git_in(&self.other, &["add", "-A"]);
        git_in(&self.other, &["commit", "-q", "-m", message]);
        git_in(&self.other, &["push", "-q", "origin", "main"]);
        git_in(&self.other, &["rev-parse", "HEAD"])
    }

    fn main(&self) -> String {
        git_in(&self.remote, &["rev-parse", "main"])
    }

    fn remote_file(&self, path: &str) -> Option<String> {
        let output = git_output(&self.remote, &["show", &format!("main:{path}")], None);
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).to_string())
    }

    fn remote_log(&self) -> String {
        git_in(&self.remote, &["log", "--format=%H %an <%ae> | %s", "main"])
    }

    /// Whether any commit on any remote ref has a file containing `needle`.
    fn anywhere_on_remote(&self, needle: &str) -> bool {
        let revs = git_in(&self.remote, &["rev-list", "--all"]);
        revs.lines().any(|rev| {
            git_output(&self.remote, &["grep", "-q", "-F", needle, rev], None)
                .status
                .success()
        })
    }

    /// Whether `path` exists in any commit on any remote ref.
    fn path_anywhere_on_remote(&self, path: &str) -> bool {
        let revs = git_in(&self.remote, &["rev-list", "--all"]);
        revs.lines().any(|rev| {
            git_output(
                &self.remote,
                &["cat-file", "-e", &format!("{rev}:{path}")],
                None,
            )
            .status
            .success()
        })
    }

    fn remote_refs(&self, prefix: &str) -> Vec<(String, String)> {
        git_in(
            &self.remote,
            &["for-each-ref", "--format=%(refname) %(objectname)", prefix],
        )
        .lines()
        .filter_map(|line| {
            let (name, rev) = line.split_once(' ')?;
            Some((name.to_string(), rev.to_string()))
        })
        .collect()
    }

    fn local_refs(&self, prefix: &str) -> Vec<(String, String)> {
        ig(
            &self.ws,
            &["for-each-ref", "--format=%(refname) %(objectname)", prefix],
        )
        .lines()
        .filter_map(|line| {
            let (name, rev) = line.split_once(' ')?;
            Some((name.to_string(), rev.to_string()))
        })
        .collect()
    }

    fn disk(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.ws.join(path)).ok()
    }

    fn head(&self) -> String {
        ig(&self.ws, &["rev-parse", "HEAD"])
    }

    /// `git status`, without the `.instafy/` metadata folder that git 2.34
    /// lists as untracked (newer git skips its own repository directory).
    fn status(&self) -> String {
        ig(
            &self.ws,
            &["status", "--porcelain", "--untracked-files=all"],
        )
        .lines()
        .filter(|line| !line.contains(" .instafy/"))
        .collect::<Vec<_>>()
        .join("\n")
    }

    /// The file at `path` in the commit a remote recovery ref names.
    fn recovery_file(&self, reference: &str, path: &str) -> Option<String> {
        let output = git_output(
            &self.remote,
            &["show", &format!("{reference}:{path}")],
            None,
        );
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).to_string())
    }
}

fn configure_identity(dir: &Path, name: &str) {
    git_in(dir, &["config", "user.name", name]);
    git_in(
        dir,
        &[
            "config",
            "user.email",
            &format!("{}@instafy.dev", name.replace(' ', ".")),
        ],
    );
}

fn write(dir: &Path, path: &str, bytes: &[u8]) {
    let target = dir.join(path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(target, bytes).unwrap();
}

struct PushHookGuard;

impl Drop for PushHookGuard {
    fn drop(&mut self) {
        clear_push_hook();
    }
}

fn with_push_hook(hook: impl FnMut(&[String]) -> PushHookAction + 'static) -> PushHookGuard {
    set_push_hook(hook);
    PushHookGuard
}

// ---------------------------------------------------------------------------
// Ported from the round-3 verification probes.
// ---------------------------------------------------------------------------

/// r3a: an overlapping edit keeps main's line and parks the agent's version
/// on a conflict ref; the agent's other new file reaches main.
#[test]
fn r3a_overlap_publishes_the_rest_and_parks_the_conflict() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.write("feature.rs", b"fn agent_feature() {}\n");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "Save version: README.md",
    );

    let report = sc.publish_paths(&["README.md", "feature.rs"]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial);
    assert_eq!(report.conflicted_paths, vec!["README.md".to_string()]);
    assert_eq!(
        sc.remote_file("feature.rs").as_deref(),
        Some("fn agent_feature() {}\n")
    );
    assert!(sc.remote_file("README.md").unwrap().contains("two by user"));
    let reference = report.recovery_ref.clone().expect("conflict ref");
    assert!(reference.starts_with(&format!("refs/instafy/recovery/{}/", sc.config.origin_id)));
    assert!(reference.contains("-conflict-"));
    assert!(sc
        .recovery_file(&reference, "README.md")
        .unwrap()
        .contains("TWO BY AGENT"));
    // The hosted checkout follows main; the agent reads its version from the ref.
    assert!(report.checkout_moved);
    assert!(sc.disk("README.md").unwrap().contains("two by user"));
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{reference}:README.md")]),
        "one\nTWO BY AGENT\nthree\nfour\nfive"
    );
    // A stop afterwards finds nothing left to keep.
    let flushed = flush(&sc.ctx(true), false).unwrap();
    assert!(flushed.recovery_refs.is_empty(), "{flushed:?}");
}

/// r3a2: after one overlapping turn, the next turn's new file publishes.
#[test]
fn r3a2_later_checkpoints_still_publish_after_an_overlap() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "Save version: README.md",
    );
    let first = sc.publish_paths(&["README.md"]);
    assert_eq!(first.conflicted_paths, vec!["README.md".to_string()]);
    sc.write("src/turn2.rs", b"fn turn_two() {}\n");
    let second = sc.publish_paths(&["src/turn2.rs"]);
    assert_eq!(second.git_sync_status, SyncStatus::Published);
    assert_eq!(
        sc.remote_file("src/turn2.rs").as_deref(),
        Some("fn turn_two() {}\n")
    );
    assert!(sc.remote_file("README.md").unwrap().contains("two by user"));
}

/// r3b: the agent's own commit reaches main unchanged (id, author, message)
/// under one merge.
#[test]
fn r3b_agent_commit_keeps_its_id_author_and_message() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write("login.html", b"<form>login</form>\n");
    let agent_commit = sc.agent_commit(&["login.html"], "feat: add login page");
    sc.push_other(
        &[("notes/plan.md", Some(b"plan\n"))],
        "Save version: notes/plan.md",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nepsilon\n");

    let report = sc.publish_paths(&["doc.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    let log = sc.remote_log();
    assert!(
        log.contains(&format!(
            "{agent_commit} Ada Agent <ada@example.com> | feat: add login page"
        )),
        "{log}"
    );
    assert_eq!(
        sc.remote_file("login.html").as_deref(),
        Some("<form>login</form>\n")
    );
    assert!(sc.remote_file("doc.md").unwrap().contains("epsilon"));
    assert_eq!(sc.remote_file("notes/plan.md").as_deref(), Some("plan\n"));
    // One merge commit, with both parents.
    let parents = git_in(&sc.remote, &["rev-list", "--parents", "-n", "1", "main"]);
    assert_eq!(parents.split(' ').count(), 3, "{parents}");
}

/// r3b2: a stop publishes a finished agent commit by merge, but never the
/// dirty edit next to it; that goes to an unsaved-work ref.
#[test]
fn r3b2_flush_publishes_finished_commits_and_parks_dirty_edits() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write("login.html", b"<form>login</form>\n");
    let agent_commit = sc.agent_commit(&["login.html"], "feat: add login page");
    sc.push_other(
        &[("notes/plan.md", Some(b"plan\n"))],
        "Save version: notes/plan.md",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nepsilon\n");

    let report = flush(&sc.ctx(true), false).unwrap();
    let log = sc.remote_log();
    assert!(
        log.contains(&format!(
            "{agent_commit} Ada Agent <ada@example.com> | feat: add login page"
        )),
        "{log}"
    );
    assert_eq!(
        sc.remote_file("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n"),
        "a dirty edit reached main from a flush"
    );
    assert_eq!(report.recovery_refs.len(), 1, "{report:?}");
    let parked = &report.recovery_refs[0];
    assert!(parked.pushed && parked.name.contains("-unsaved-"));
    assert!(sc
        .recovery_file(&parked.reference, "doc.md")
        .unwrap()
        .contains("epsilon"));
    assert_eq!(report.unpushed_refs, 0);
}

/// r3c: nothing depends on `merge-tree --write-tree` (git 2.38+): a git
/// that rejects it still publishes a diverged checkout.
#[test]
fn r3c_publish_works_without_merge_tree_write_tree() {
    let sc = Scenario::new(Options::default());
    let real_git = git_in(&sc.root, &["--exec-path"]);
    let real_git = Path::new(&real_git).join("git");
    let wrapper = sc.root.join("old-git");
    install_script(
        &wrapper,
        &format!(
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = merge-tree ]; then\n    echo 'usage: git merge-tree <base-tree> <branch1> <branch2>' >&2\n    exit 129\n  fi\ndone\nexec '{}' \"$@\"\n",
            real_git.display()
        ),
    );
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(wrapper));

    sc.write("feature.rs", b"fn agent_feature() {}\n");
    sc.push_other(
        &[("notes/plan.md", Some(b"plan\n"))],
        "Save version: notes/plan.md",
    );
    let report = sc.publish_paths(&["feature.rs"]);
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    assert!(sc.remote_file("feature.rs").is_some());
    assert!(sc.remote_file("notes/plan.md").is_some());
}

/// r3d + new 11: a root commit made on an empty remote is replayed onto the
/// first commit someone else pushed, never pushed as a second root, and a
/// later publish does not replay it again.
#[test]
fn r3d_unborn_race_replays_onto_the_winner_once() {
    let sc = Scenario::new(Options {
        hook: true,
        empty: true,
        ..Options::default()
    });
    sc.write("AGENTS.md", b"runtime template\n");
    sc.agent_commit(&["AGENTS.md"], "instafy: bootstrap workspace memory");
    write(&sc.other, "README.md", b"first\n");
    git_in(&sc.other, &["add", "-A"]);
    git_in(&sc.other, &["commit", "-q", "-m", "first"]);
    git_in(&sc.other, &["push", "-q", "origin", "main"]);

    sc.write("feature.rs", b"fn agent_feature() {}\n");
    let report = sc.publish_paths(&["feature.rs"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    let roots = git_in(&sc.remote, &["rev-list", "--max-parents=0", "main"]);
    assert_eq!(roots.lines().count(), 1, "{roots}");
    assert_eq!(sc.remote_file("README.md").as_deref(), Some("first\n"));
    assert_eq!(
        sc.remote_file("AGENTS.md").as_deref(),
        Some("runtime template\n")
    );
    assert_eq!(
        sc.remote_file("feature.rs").as_deref(),
        Some("fn agent_feature() {}\n")
    );
    let log = sc.remote_log();
    assert!(
        log.contains("Ada Agent <ada@example.com> | instafy: bootstrap workspace memory"),
        "{log}"
    );

    // A later publish neither replays the old commits nor duplicates them.
    let before = git_in(&sc.remote, &["rev-list", "--count", "main"]);
    sc.write("more.rs", b"fn more() {}\n");
    let again = sc.publish_paths(&["more.rs"]);
    assert_eq!(again.git_sync_status, SyncStatus::Published);
    let after = git_in(&sc.remote, &["rev-list", "--count", "main"]);
    assert_eq!(
        after.parse::<usize>().unwrap(),
        before.parse::<usize>().unwrap() + 1,
        "{}",
        sc.remote_log()
    );
}

/// r3f: a permanent refusal keeps everything (main unchanged, files on
/// disk, work on a local ref); once allowed, a save publishes all of it and
/// the parked copy is retired.
#[test]
fn r3f_refused_save_keeps_everything_and_succeeds_later() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nuser line\n");
    sc.write("draft.md", b"unsaved draft\n");
    sc.push_other(
        &[
            ("notes/p.md", Some(b"persistence check\n")),
            ("doc.md", Some(b"alpha\nbeta\ngamma\ndelta\nruntime line\n")),
        ],
        "runtime work",
    );
    let hook = sc.remote.join("hooks").join("pre-receive");
    install_script(&hook, "#!/bin/sh\necho 'policy says no' >&2\nexit 1\n");
    let tip = sc.main();

    let refused = sc.publish_paths(&["README.md"]);
    assert_eq!(refused.git_sync_status, SyncStatus::Unpublished);
    assert!(!refused.retryable);
    assert_eq!(sc.main(), tip);
    assert!(sc.disk("README.md").unwrap().contains("user line"));
    assert_eq!(sc.disk("draft.md").as_deref(), Some("unsaved draft\n"));
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_ROOT).len(), 1);
    assert_eq!(refused.unpushed_refs, 1);

    fs::remove_file(&hook).unwrap();
    let saved = sc.publish(Selection::AllDirty);
    assert_eq!(saved.git_sync_status, SyncStatus::Published, "{saved:?}");
    assert!(sc.remote_file("README.md").unwrap().contains("user line"));
    assert_eq!(
        sc.remote_file("notes/p.md").as_deref(),
        Some("persistence check\n")
    );
    assert!(sc.remote_file("doc.md").unwrap().contains("runtime line"));
    assert_eq!(
        sc.remote_file("draft.md").as_deref(),
        Some("unsaved draft\n")
    );
    // The parked copy was pushed first, then retired once its commits landed.
    assert!(sc.local_refs("refs/instafy/local-recovery").is_empty());
    assert!(sc.remote_refs("refs/instafy/recovery/").is_empty());
}

/// r3g: another writer pushes between the fetch and the push; the publish
/// fetches again and merges.
#[test]
fn r3g_publish_retries_after_losing_a_race() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nuser line\n");
    sc.push_other(
        &[("notes/p.md", Some(b"first runtime push\n"))],
        "runtime 1",
    );
    write(
        &sc.other,
        "doc.md",
        b"alpha\nbeta\ngamma\ndelta\nracing runtime line\n",
    );
    write(&sc.other, "notes/q.md", b"racing runtime file\n");
    git_in(&sc.other, &["add", "-A"]);
    git_in(&sc.other, &["commit", "-q", "-m", "runtime 2 (racing)"]);
    let other = sc.other.clone();
    let mut raced = false;
    let _guard = with_push_hook(move |specs| {
        if !raced && specs.iter().any(|spec| spec.ends_with(":refs/heads/main")) {
            raced = true;
            git_in(&other, &["push", "-q", "origin", "main"]);
        }
        PushHookAction::Proceed
    });

    let report = sc.publish_paths(&["README.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    assert!(sc.remote_file("README.md").unwrap().contains("user line"));
    assert!(sc
        .remote_file("doc.md")
        .unwrap()
        .contains("racing runtime line"));
    assert_eq!(
        sc.remote_file("notes/q.md").as_deref(),
        Some("racing runtime file\n")
    );
    assert_eq!(
        sc.remote_file("notes/p.md").as_deref(),
        Some("first runtime push\n")
    );
}

/// r3h: the push lands but its response is lost; the ancestor check sees it
/// and nothing is pushed twice.
#[test]
fn r3h_lost_push_response_is_detected_without_duplicates() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nuser line\n");
    sc.push_other(&[("notes/p.md", Some(b"runtime push\n"))], "runtime 1");
    let mut lost = false;
    let _guard = with_push_hook(move |specs| {
        if !lost && specs.iter().any(|spec| spec.ends_with(":refs/heads/main")) {
            lost = true;
            return PushHookAction::LoseResponse;
        }
        PushHookAction::Proceed
    });
    let report = sc.publish_paths(&["README.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    assert_eq!(report.rev.as_deref(), Some(sc.main().as_str()));
    let merges = git_in(&sc.remote, &["rev-list", "--merges", "--count", "main"]);
    assert_eq!(merges, "1", "{}", sc.remote_log());

    sc.push_other(&[("notes/q.md", Some(b"runtime push 2\n"))], "runtime 2");
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nagain\n");
    let again = sc.publish(Selection::AllDirty);
    assert_eq!(again.git_sync_status, SyncStatus::Published);
    assert!(sc.status().is_empty(), "{}", sc.status());
    assert!(sc.remote_file("README.md").unwrap().contains("user line"));
    assert_eq!(
        sc.remote_file("notes/q.md").as_deref(),
        Some("runtime push 2\n")
    );
}

/// r3i: an untracked copy nobody reported never replaces what a person saved.
#[test]
fn r3i_checkpoint_of_another_file_keeps_the_saved_agents_md() {
    let sc = Scenario::new(Options::default());
    sc.write("AGENTS.md", b"runtime copy\n");
    sc.push_other(
        &[(
            "AGENTS.md",
            Some(b"# Team rules\nDeploy only on Fridays.\n"),
        )],
        "Save version: AGENTS.md",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nagent\n");
    let report = sc.publish_paths(&["doc.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    assert_eq!(
        sc.remote_file("AGENTS.md").as_deref(),
        Some("# Team rules\nDeploy only on Fridays.\n")
    );
}

/// r3i2: the same, followed by a stop: the runtime copy is parked, not saved.
#[test]
fn r3i2_checkpoint_then_flush_keeps_the_saved_agents_md() {
    let sc = Scenario::new(Options::default());
    sc.write("AGENTS.md", b"runtime copy\n");
    sc.push_other(
        &[(
            "AGENTS.md",
            Some(b"# Team rules\nDeploy only on Fridays.\n"),
        )],
        "Save version: AGENTS.md",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nagent\n");
    sc.publish_paths(&["doc.md"]);
    let report = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(
        sc.remote_file("AGENTS.md").as_deref(),
        Some("# Team rules\nDeploy only on Fridays.\n")
    );
    assert_eq!(report.recovery_refs.len(), 1, "{report:?}");
    assert_eq!(
        sc.recovery_file(&report.recovery_refs[0].reference, "AGENTS.md")
            .as_deref(),
        Some("runtime copy\n")
    );
}

// ---------------------------------------------------------------------------
// New cases.
// ---------------------------------------------------------------------------

/// 1: a publish that could not move the checkout (an unsaved edit overlaps
/// main) is never re-sent: a person's revert on main stays reverted.
#[test]
fn n01_revert_after_a_stuck_publish_stays_reverted() {
    let sc = Scenario::new(Options::default());
    sc.push_other(
        &[("doc.md", Some(b"alpha\nbeta\ngamma\ndelta\nremote\n"))],
        "remote doc",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nlocal unsaved\n");
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nagent line\n");
    let report = sc.publish_paths(&["README.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    assert!(
        !report.checkout_moved,
        "the overlapping edit must block the move"
    );
    assert!(sc.remote_file("README.md").unwrap().contains("agent line"));

    // A person reverts the README change on main.
    sc.push_other(&[("README.md", Some(README.as_bytes()))], "Revert README");
    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_ne!(refreshed.git_sync_status, SyncStatus::Unpublished);
    sc.write("other.rs", b"fn other() {}\n");
    sc.publish_paths(&["other.rs"]);
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));
    assert_eq!(
        sc.remote_file("other.rs").as_deref(),
        Some("fn other() {}\n")
    );
}

/// 2: the same for a deleted file.
#[test]
fn n02_restored_file_stays_after_a_stuck_publish_deleted_it() {
    let sc = Scenario::new(Options::default());
    sc.push_other(
        &[("doc.md", Some(b"alpha\nbeta\ngamma\ndelta\nremote\n"))],
        "remote doc",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nlocal unsaved\n");
    fs::remove_file(sc.ws.join("logo.bin")).unwrap();
    let report = sc.publish_paths(&["logo.bin"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    assert!(!report.checkout_moved);
    assert!(sc.remote_file("logo.bin").is_none());
    sc.push_other(
        &[("logo.bin", Some(&[0u8, 159, 146, 150, 0, 1, 2, 3]))],
        "Restore logo",
    );
    refresh(&sc.ctx(true)).unwrap();
    sc.write("other.rs", b"fn other() {}\n");
    sc.publish_paths(&["other.rs"]);
    assert!(
        sc.remote_file("logo.bin").is_some(),
        "the old deletion came back"
    );
}

/// 3: hundreds of local commits publish with one merge, quickly.
#[test]
fn n03_three_hundred_local_commits_publish_with_one_merge() {
    let sc = Scenario::new(Options::default());
    let base = sc.head();
    // Build the same linear history in one Git process. Only the first
    // commit needs an explicit parent. Each later one extends the last.
    let mut history = String::new();
    for index in 0..300 {
        let message = format!("agent step {index}\n");
        let body = format!("{index}\n");
        history.push_str(&format!(
            "commit refs/heads/main\ncommitter Ada Agent <ada@example.com> now\ndata {}\n{message}",
            message.len()
        ));
        if index == 0 {
            history.push_str(&format!("from {base}\n"));
        }
        history.push_str(&format!(
            "M 100644 inline gen/{index}.txt\ndata {}\n{body}\n",
            body.len()
        ));
    }
    history.push_str("done\n");
    let imported = git_output(
        &sc.ws,
        &[
            "--git-dir",
            ".instafy/.git",
            "fast-import",
            "--quiet",
            "--date-format=now",
            "--done",
        ],
        Some(history.as_bytes()),
    );
    assert!(
        imported.status.success(),
        "{}",
        String::from_utf8_lossy(&imported.stderr)
    );
    let parent = sc.head();
    assert_eq!(
        ig(
            &sc.ws,
            &["rev-list", "--count", &format!("{base}..{parent}")]
        ),
        "300"
    );
    assert_eq!(ig(&sc.ws, &["show", "HEAD:gen/0.txt"]), "0");
    ig(&sc.ws, &["reset", "-q", "--", "."]);
    ig(&sc.ws, &["checkout", "-q", "--", "."]);
    sc.push_other(&[("notes/plan.md", Some(b"plan\n"))], "remote moved");

    let started = Instant::now();
    let report = sc.publish(Selection::None);
    let elapsed = started.elapsed();
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    assert!(elapsed < Duration::from_secs(15), "took {elapsed:?}");
    assert!(git_output(
        &sc.remote,
        &["merge-base", "--is-ancestor", &parent, "main"],
        None
    )
    .status
    .success());
    let merges = git_in(&sc.remote, &["rev-list", "--merges", "--count", "main"]);
    assert_eq!(merges, "1");
    assert_eq!(sc.remote_file("gen/299.txt").as_deref(), Some("299\n"));
}

/// 4: a side-branch merge in local history reaches main unchanged.
#[test]
fn n04_side_branch_merge_is_preserved() {
    let sc = Scenario::new(Options::default());
    let base = sc.head();
    sc.write("a.txt", b"a\n");
    let first = sc.agent_commit(&["a.txt"], "local a");
    ig(&sc.ws, &["checkout", "-q", "-b", "side", &base]);
    sc.write("b.txt", b"b\n");
    let side = sc.agent_commit(&["b.txt"], "side b");
    ig(&sc.ws, &["checkout", "-q", "main"]);
    ig(
        &sc.ws,
        &[
            "-c",
            "user.name=Ada Agent",
            "-c",
            "user.email=ada@example.com",
            "merge",
            "-q",
            "--no-ff",
            "--no-edit",
            "side",
        ],
    );
    let local_merge = sc.head();
    sc.push_other(&[("notes/plan.md", Some(b"plan\n"))], "remote moved");
    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    for commit in [&first, &side, &local_merge] {
        assert!(
            git_output(
                &sc.remote,
                &["merge-base", "--is-ancestor", commit, "main"],
                None
            )
            .status
            .success(),
            "{commit} is not on main"
        );
    }
    assert_eq!(sc.remote_file("b.txt").as_deref(), Some("b\n"));
}

/// 5: a local commit that added dependencies and a 25 MiB file is rewritten
/// locally; main gets the rest; the files stay on disk.
#[test]
fn n05_unpublishable_paths_in_local_commits_are_sanitised() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write("node_modules/x/index.js", b"module.exports = 1;\n");
    sc.write("big.bin", &vec![7u8; 25 * 1024 * 1024]);
    sc.write("src/app.rs", b"fn app() {}\n");
    ig(
        &sc.ws,
        &[
            "add",
            "-f",
            "node_modules/x/index.js",
            "big.bin",
            "src/app.rs",
        ],
    );
    ig(
        &sc.ws,
        &[
            "-c",
            "user.name=Ada Agent",
            "-c",
            "user.email=ada@example.com",
            "commit",
            "-q",
            "-m",
            "add app",
        ],
    );
    let original = sc.head();
    sc.push_other(&[("notes/plan.md", Some(b"plan\n"))], "remote moved");

    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(
        sc.remote_file("src/app.rs").as_deref(),
        Some("fn app() {}\n")
    );
    assert!(!sc.path_anywhere_on_remote("node_modules/x/index.js"));
    assert!(!sc.path_anywhere_on_remote("big.bin"));
    let rejected: Vec<(&str, RejectReason)> = report
        .rejected_paths
        .iter()
        .map(|entry| (entry.path.as_str(), entry.reason))
        .collect();
    assert!(
        rejected.contains(&("big.bin", RejectReason::TooLarge)),
        "{rejected:?}"
    );
    assert!(
        rejected.contains(&("node_modules/x/index.js", RejectReason::Excluded)),
        "{rejected:?}"
    );
    assert!(sc.ws.join("big.bin").exists());
    assert!(sc.ws.join("node_modules/x/index.js").exists());
    // The rewritten commit keeps the agent's message and authorship.
    let log = sc.remote_log();
    assert!(
        log.contains("Ada Agent <ada@example.com> | add app"),
        "{log}"
    );
    assert!(
        !log.contains(&original),
        "the unsanitised commit was published"
    );
}

/// 6: the shard's runtime deny list names a path; the publish drops it and
/// publishes the rest; the conflict ref leaves it out too.
#[test]
fn n06_policy_rejected_path_is_dropped_and_the_rest_published() {
    let sc = Scenario::new(Options {
        hook: true,
        hook_env: vec![("GIT_DENY_PATHS", "*.zip")],
        ..Options::default()
    });
    sc.write("foo.zip", b"PK fake archive\n");
    sc.write("bar.txt", b"bar\n");
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.agent_commit(&["foo.zip", "bar.txt", "README.md"], "agent work");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "user README",
    );
    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(sc.remote_file("bar.txt").as_deref(), Some("bar\n"));
    assert!(!sc.path_anywhere_on_remote("foo.zip"));
    assert!(report
        .rejected_paths
        .iter()
        .any(|entry| entry.path == "foo.zip" && entry.reason == RejectReason::Policy));
    let reference = report.recovery_ref.clone().expect("conflict ref");
    assert!(sc
        .recovery_file(&reference, "README.md")
        .unwrap()
        .contains("TWO BY AGENT"));
    assert!(sc.recovery_file(&reference, "foo.zip").is_none());
    assert!(sc.ws.join("foo.zip").exists());
}

/// 7: a stop with a clean tree publishes finished commits (with write
/// access), or parks the commits of an unfinished turn and leaves the
/// branch so no later publish sends them.
#[test]
fn n07_flush_publishes_finished_commits_and_parks_an_unfinished_turn() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    let finished = sc.agent_commit(&["done.rs"], "finished work");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert!(report.publish.is_some());
    assert!(git_output(
        &sc.remote,
        &["merge-base", "--is-ancestor", &finished, "main"],
        None
    )
    .status
    .success());

    sc.write("half.rs", b"fn half() {\n");
    let half = sc.agent_commit(&["half.rs"], "half done");
    sc.write("notes.md", b"scratch\n");
    let report = flush(&sc.ctx(true), true).unwrap();
    assert_eq!(report.parked_commits, 1);
    assert_eq!(report.recovery_refs.len(), 1);
    let parked = &report.recovery_refs[0];
    assert!(parked.pushed);
    assert_eq!(
        sc.recovery_file(&parked.reference, "half.rs").as_deref(),
        Some("fn half() {\n")
    );
    assert_eq!(
        sc.recovery_file(&parked.reference, "notes.md").as_deref(),
        Some("scratch\n")
    );
    assert!(sc.remote_file("half.rs").is_none());
    assert_ne!(
        sc.head(),
        half,
        "the unfinished commit is still on the branch"
    );
    assert_eq!(
        sc.disk("half.rs").as_deref(),
        Some("fn half() {\n"),
        "files stay on disk"
    );
    // A refresh afterwards publishes nothing of it.
    refresh(&sc.ctx(true)).unwrap();
    assert!(sc.remote_file("half.rs").is_none());
    assert!(!git_output(
        &sc.remote,
        &["merge-base", "--is-ancestor", &half, "main"],
        None
    )
    .status
    .success());
}

/// 8 (r4.1): a stop without write access keeps everything locally; the next
/// refresh pushes it to canonical.
#[test]
fn n08_flush_without_a_token_then_refresh_reaches_canonical() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nleft over\n");
    let report = flush(&sc.ctx(false), false).unwrap();
    assert_eq!(report.recovery_refs.len(), 1);
    assert!(!report.recovery_refs[0].pushed);
    assert_eq!(report.unpushed_refs, 1);
    assert!(sc.remote_refs("refs/instafy/").is_empty());
    let name = report.recovery_refs[0].name.clone();

    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(refreshed.unpushed_refs, 0);
    let canonical = format!("refs/instafy/recovery/{}/{name}", sc.config.origin_id);
    assert_eq!(sc.remote_refs(&canonical).len(), 1);
    assert!(sc
        .recovery_file(&canonical, "doc.md")
        .unwrap()
        .contains("left over"));
    assert_eq!(
        sc.local_refs(&format!("{LOCAL_RECOVERY_PUSHED_ROOT}/{name}"))
            .len(),
        1
    );
    assert!(sc.local_refs(LOCAL_RECOVERY_ROOT).is_empty());
}

/// 9: the same work is stored and pushed once; different work gets a
/// different name.
#[test]
fn n09_recovery_refs_are_idempotent_and_content_named() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nfirst\n");
    let one = flush(&sc.ctx(true), false).unwrap();
    let two = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(one.recovery_refs[0].name, two.recovery_refs[0].name);
    assert!(!two.recovery_refs[0].created);
    assert_eq!(sc.remote_refs("refs/instafy/recovery/").len(), 1);
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nsecond\n");
    let three = flush(&sc.ctx(true), false).unwrap();
    assert_ne!(one.recovery_refs[0].name, three.recovery_refs[0].name);
    assert_eq!(sc.remote_refs("refs/instafy/recovery/").len(), 2);
}

/// 10: a later successful publish retires superseded unpublished refs but
/// keeps conflict refs.
#[test]
fn n10_publish_retires_superseded_unpublished_refs_but_keeps_conflicts() {
    let sc = Scenario::new(Options::default());
    // A conflict ref.
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "user",
    );
    let conflict = sc.publish_paths(&["README.md"]);
    let conflict_ref = conflict.recovery_ref.clone().unwrap();
    // An unpublished ref, pushed but its publish refused (only main is refused).
    let hook = sc.remote.join("hooks").join("update");
    install_script(
        &hook,
        "#!/bin/sh\nif [ \"$1\" = refs/heads/main ]; then echo 'main is closed' >&2; exit 1; fi\nexit 0\n",
    );
    sc.write("x.rs", b"fn x() {}\n");
    let refused = sc.publish_paths(&["x.rs"]);
    assert_eq!(refused.git_sync_status, SyncStatus::Unpublished);
    let unpublished = refused.recovery_ref.clone().unwrap();
    assert!(
        unpublished.contains("-unpublished-") && unpublished.starts_with("refs/instafy/recovery/")
    );
    assert_eq!(sc.remote_refs(&unpublished).len(), 1);

    fs::remove_file(&hook).unwrap();
    let saved = sc.publish(Selection::None);
    assert_eq!(saved.git_sync_status, SyncStatus::Published, "{saved:?}");
    assert!(
        sc.remote_refs(&unpublished).is_empty(),
        "superseded ref kept"
    );
    assert_eq!(
        sc.remote_refs(&conflict_ref).len(),
        1,
        "conflict ref removed"
    );
}

/// 13: R..P is exactly this publish's commits.
#[test]
fn n13_published_range_covers_only_this_publish() {
    let sc = Scenario::new(Options::default());
    sc.write("a.rs", b"fn a() {}\n");
    let local = sc.agent_commit(&["a.rs"], "agent a");
    sc.push_other(&[("notes/plan.md", Some(b"plan\n"))], "remote moved");
    let report = sc.publish(Selection::None);
    let base = report.base_rev.clone().unwrap();
    let rev = report.rev.clone().unwrap();
    let range = git_in(&sc.remote, &["rev-list", &format!("{base}..{rev}")]);
    let mut listed: Vec<&str> = range.lines().collect();
    listed.sort();
    let mut expected = vec![local.as_str(), rev.as_str()];
    expected.sort();
    assert_eq!(listed, expected);
}

/// 14: on Desktop, a save carries the author its caller gives (the routes
/// give the origin's identity until the author pseudonym exists, see
/// `user_saves_never_write_a_user_id_into_history`), and a stop keeps the
/// folder as it is.
#[tokio::test]
async fn n14_desktop_saves_keep_their_author_and_are_never_flushed() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nfrom the user\n");
    let report = publish(
        &sc.ctx(true),
        PublishRequest {
            selection: Selection::AllDirty,
            message: "Save version".to_string(),
            author: Some(GitIdentity::new("Grace", "grace@users.noreply.instafy.dev")),
            budget: Duration::from_secs(30),
        },
    )
    .unwrap();
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    let author = git_in(
        &sc.remote,
        &["log", "-1", "--format=%an <%ae> | %cn", "main"],
    );
    assert_eq!(
        author,
        "Grace <grace@users.noreply.instafy.dev> | Instafy Origin"
    );

    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let mut server = crate::server::OriginHttpServer::new(sc.config.clone()).unwrap();
    server.stop_flushing_workspace().await.unwrap();
    assert!(
        sc.local_refs("refs/instafy/").is_empty(),
        "{:?}",
        sc.local_refs("refs/instafy/")
    );
    assert_eq!(
        sc.disk("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\nunsaved\n")
    );
}

/// Starting the origin removes fetch namespaces that a recovery read which
/// died left in the checkout, and keeps a recent one a running call may own.
#[tokio::test(flavor = "multi_thread")]
async fn starting_removes_stale_recovery_fetch_refs() {
    let sc = Scenario::new(Options::default());
    let head = ig(&sc.ws, &["rev-parse", "HEAD"]);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let stale = "refs/instafy/fetched/1000-0123456789abcdef0123456789abcdef/0".to_string();
    let live = format!("refs/instafy/fetched/{now}-fedcba9876543210fedcba9876543210/0");
    for name in [&stale, &live] {
        ig(&sc.ws, &["update-ref", name, &head]);
    }
    let mut server = crate::server::OriginHttpServer::new(sc.config.clone()).unwrap();
    server.start().await.unwrap();
    // The sweep runs in the background, so the listener never waits on it.
    let deadline = Instant::now() + Duration::from_secs(30);
    let left = loop {
        let left: Vec<String> = sc
            .local_refs("refs/instafy/fetched/")
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        if left.len() == 1 || Instant::now() > deadline {
            break left;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    server.stop().await.unwrap();
    assert_eq!(left, vec![live]);
}

/// 14b: a hosted stop without a write credential parks unsaved work locally.
#[tokio::test]
async fn n14b_hosted_shutdown_parks_unsaved_work_locally() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let mut server = crate::server::OriginHttpServer::new(sc.config.clone()).unwrap();
    server.stop_flushing_workspace().await.unwrap();
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_ROOT).len(), 1);
    assert!(sc.remote_refs("refs/instafy/").is_empty());
    assert_eq!(
        sc.remote_file("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n")
    );
}

/// 15: chat images the web app used to write into the workspace root are
/// never published, by selection, by "save everything", or in a commit.
#[test]
fn n15_root_chat_uploads_are_never_published() {
    let sc = Scenario::new(Options::default());
    sc.write("chat-upload-1700000000000-abc-photo.png", b"\x89PNG fake\n");
    sc.write(
        "chat-upload-1700000000001-def-shot.png",
        b"\x89PNG fake 2\n",
    );
    sc.write("src/ok.rs", b"fn ok() {}\n");
    let report = sc.publish_paths(&["chat-upload-1700000000000-abc-photo.png", "src/ok.rs"]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial);
    let all = sc.publish(Selection::AllDirty);
    assert_ne!(all.git_sync_status, SyncStatus::Unpublished);
    ig(
        &sc.ws,
        &["add", "-f", "chat-upload-1700000000001-def-shot.png"],
    );
    ig(&sc.ws, &["commit", "-q", "-m", "agent added an upload"]);
    sc.publish(Selection::None);
    assert!(!sc.path_anywhere_on_remote("chat-upload-1700000000000-abc-photo.png"));
    assert!(!sc.path_anywhere_on_remote("chat-upload-1700000000001-def-shot.png"));
    assert_eq!(sc.remote_file("src/ok.rs").as_deref(), Some("fn ok() {}\n"));
}

// ---------------------------------------------------------------------------
// r4.1 cases.
// ---------------------------------------------------------------------------

/// An agent grows a tracked file past 20 MiB and commits it; main keeps the
/// old file instead of losing it.
#[test]
fn grown_tracked_file_over_the_cap_keeps_the_saved_version() {
    let sc = Scenario::new(Options {
        hook: true,
        seed: vec![("data/export.csv", b"small,csv\n".to_vec())],
        ..Options::default()
    });
    sc.write("data/export.csv", &vec![b'x'; 21 * 1024 * 1024]);
    sc.write("src/a.rs", b"fn a() {}\n");
    ig(&sc.ws, &["commit", "-q", "-am", "regenerate export"]);
    sc.agent_commit(&["src/a.rs"], "add a");
    let report = sc.publish(Selection::None);
    assert_ne!(
        report.git_sync_status,
        SyncStatus::Unpublished,
        "{report:?}"
    );
    assert_eq!(
        sc.remote_file("data/export.csv").as_deref(),
        Some("small,csv\n")
    );
    assert_eq!(sc.remote_file("src/a.rs").as_deref(), Some("fn a() {}\n"));
    let entry = report
        .rejected_paths
        .iter()
        .find(|entry| entry.path == "data/export.csv")
        .expect("reported");
    assert_eq!(entry.reason, RejectReason::TooLarge);
    assert!(entry.kept_saved_version);
}

/// A modified file the shard's smaller size cap refuses is dropped; main
/// keeps the old version.
#[test]
fn modified_file_over_the_shard_cap_keeps_the_saved_version() {
    let sc = Scenario::new(Options {
        hook: true,
        hook_env: vec![("GIT_MAX_BLOB_BYTES", "1000")],
        seed: vec![("data.csv", b"a,b\n".to_vec())],
        ..Options::default()
    });
    sc.write("data.csv", &vec![b'y'; 2000]);
    sc.write("ok.txt", b"fine\n");
    let report = sc.publish_paths(&["data.csv", "ok.txt"]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(sc.remote_file("data.csv").as_deref(), Some("a,b\n"));
    assert_eq!(sc.remote_file("ok.txt").as_deref(), Some("fine\n"));
    let entry = report
        .rejected_paths
        .iter()
        .find(|entry| entry.path == "data.csv")
        .expect("reported");
    assert_eq!(entry.reason, RejectReason::TooLarge);
    assert!(entry.kept_saved_version);
    assert_eq!(
        sc.disk("data.csv").unwrap().len(),
        2000,
        "the file stays on disk"
    );
}

/// Restoring a conflict ref never removes a legacy chat upload that is
/// already on canonical, even when the agent's commits changed it.
#[test]
fn restoring_a_recovery_commit_keeps_a_legacy_chat_upload() {
    let sc = Scenario::new(Options {
        seed: vec![("chat-upload-1-old.png", b"legacy image\n".to_vec())],
        ..Options::default()
    });
    sc.write("chat-upload-1-old.png", b"agent changed it\n");
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    ig(&sc.ws, &["commit", "-q", "-am", "agent work"]);
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "user",
    );
    let report = sc.publish(Selection::None);
    let reference = report.recovery_ref.clone().expect("conflict ref");
    assert_eq!(
        sc.recovery_file(&reference, "chat-upload-1-old.png")
            .as_deref(),
        Some("legacy image\n")
    );
    // What a Restore computes: three_way(Q^1, main, Q).
    let git = crate::workspace_git::WorkspaceGit::new(&sc.ws, None);
    let q = ig(&sc.ws, &["rev-parse", &reference]);
    let restored =
        crate::tree_merge::three_way(&git, Some(&format!("{q}^")), &sc.main(), &q).unwrap();
    let listing = ig(&sc.ws, &["ls-tree", "-r", "--name-only", &restored.tree]);
    assert!(
        listing.lines().any(|line| line == "chat-upload-1-old.png"),
        "{listing}"
    );
    assert_eq!(
        sc.remote_file("chat-upload-1-old.png").as_deref(),
        Some("legacy image\n")
    );
}

/// A Desktop save that conflicts keeps the user's bytes in their folder.
#[test]
fn desktop_conflict_leaves_the_users_file_unchanged() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let mine = "one\nmy desktop line\nthree\nfour\nfive\n";
    sc.write("README.md", mine.as_bytes());
    sc.push_other(
        &[(
            "README.md",
            Some(b"one\ncollaborator line\nthree\nfour\nfive\n"),
        )],
        "collab",
    );
    let report = sc.publish_paths(&["README.md"]);
    assert_eq!(report.conflicted_paths, vec!["README.md".to_string()]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial);
    assert!(sc
        .remote_file("README.md")
        .unwrap()
        .contains("collaborator line"));
    assert_eq!(sc.disk("README.md").as_deref(), Some(mine));
    assert!(sc.status().contains(" M README.md"), "{}", sc.status());
}

/// Secret files never reach any canonical ref, however they are selected.
#[test]
fn secret_files_are_never_published() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    for path in [
        ".env",
        "config/.env.production",
        "id_rsa",
        "certs/server.pem",
        ".npmrc",
    ] {
        sc.write(path, format!("SECRET-{path}\n").as_bytes());
    }
    sc.write(".env.example", b"EXAMPLE=1\n");
    let named = sc.publish_paths(&[".env", "id_rsa", ".env.example"]);
    assert!(named
        .rejected_paths
        .iter()
        .any(|entry| entry.path == ".env" && entry.reason == RejectReason::Secret));
    sc.publish(Selection::AllDirty);
    ig(&sc.ws, &["add", "-f", "certs/server.pem", ".npmrc"]);
    ig(&sc.ws, &["commit", "-q", "-m", "agent commits secrets"]);
    sc.write("README.md", b"conflict\n");
    sc.push_other(&[("README.md", Some(b"other\n"))], "conflict");
    sc.publish_paths(&["README.md"]);
    flush(&sc.ctx(true), false).unwrap();
    assert!(
        !sc.anywhere_on_remote("SECRET-"),
        "a secret reached canonical"
    );
    assert_eq!(
        sc.remote_file(".env.example").as_deref(),
        Some("EXAMPLE=1\n")
    );
}

/// Push state is explicit: a dismissed (deleted on canonical) pushed ref is
/// retired locally and never pushed again, and an unpublished commit that
/// was dismissed leaves the branch.
#[test]
fn dismissed_recovery_work_is_never_published_again() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nleft over\n");
    let parked = flush(&sc.ctx(true), false).unwrap();
    let reference = parked.recovery_refs[0].reference.clone();
    let name = parked.recovery_refs[0].name.clone();
    // A person dismisses it.
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    refresh(&sc.ctx(true)).unwrap();
    assert_eq!(
        sc.local_refs(&format!("{LOCAL_RECOVERY_DISMISSED_ROOT}/{name}"))
            .len(),
        1
    );
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());
    // The same leftovers are not parked again.
    let again = flush(&sc.ctx(true), false).unwrap();
    assert!(again.recovery_refs.is_empty(), "{again:?}");
    assert!(sc.remote_refs("refs/instafy/").is_empty());
}

/// A single-tenant revert applies the inverse to the index and files it
/// touches, refuses when one of them has unsaved edits, and stays reverted
/// through a later "save everything".
#[test]
fn single_tenant_revert_goes_through_the_index_and_stays_reverted() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nadded\n");
    let saved = sc.publish_paths(&["README.md"]);
    let commit = saved.rev.clone().unwrap();

    sc.write(
        "README.md",
        b"one\ntwo\nthree\nfour\nfive\nadded\nunsaved\n",
    );
    let refused = revert_commit(&sc.ctx(true), &commit, None, None).unwrap_err();
    assert!(matches!(
        refused,
        crate::error::OriginError::ConflictPaths {
            code: "dirty_paths",
            ..
        }
    ));
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nadded\n");

    sc.write("unrelated.txt", b"dirty but unrelated\n");
    let reverted = revert_commit(&sc.ctx(true), &commit, None, None).unwrap();
    assert_eq!(reverted.git_sync_status, SyncStatus::Published);
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    // History lists the Undo by the title of the version it undid.
    assert_eq!(
        git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]).trim_end(),
        format!("Undid \"instafy: agent sync\"\n\nThis reverts commit {commit}.")
    );
    sc.publish(Selection::AllDirty);
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));
    assert_eq!(
        sc.remote_file("unrelated.txt").as_deref(),
        Some("dirty but unrelated\n")
    );
}

/// Ignored paths in a selection are reported and the rest is published.
#[test]
fn ignored_selected_paths_are_reported_and_the_rest_published() {
    let sc = Scenario::new(Options {
        seed: vec![(".gitignore", b"*.log\n".to_vec())],
        ..Options::default()
    });
    sc.write("debug.log", b"noise\n");
    sc.write("src/a.rs", b"fn a() {}\n");
    let report = sc.publish_paths(&["src/a.rs", "debug.log"]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial);
    assert!(report
        .rejected_paths
        .iter()
        .any(|entry| entry.path == "debug.log" && entry.reason == RejectReason::Ignored));
    assert_eq!(sc.remote_file("src/a.rs").as_deref(), Some("fn a() {}\n"));
    assert!(sc.remote_file("debug.log").is_none());
}

/// Files that a selection names in a nested repository are published as any
/// other: git lists only its folder while nothing of it is saved, and one
/// inside it makes no difference. What the selection does not name stays
/// out, an ignored file is reported, and each `.git` stays where it is.
#[test]
fn selected_files_of_a_nested_repository_never_saved_are_published() {
    let sc = Scenario::new(Options::default());
    for folder in ["web", "web/deps/inner"] {
        let nested = sc.ws.join(folder);
        fs::create_dir_all(&nested).unwrap();
        git_in(&nested, &["init", "-q", "-b", "main"]);
    }
    sc.write("web/.gitignore", b"*.log\n");
    for path in [
        "web/page.tsx",
        "web/other.ts",
        "web/debug.log",
        "web/deps/inner/lib.ts",
    ] {
        sc.write(path, b"one\n");
    }
    // A selection that names none of them leaves the repository alone.
    sc.write("notes.md", b"one\n");
    let report = sc.publish_paths(&["notes.md"]);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    let published = git_in(&sc.remote, &["ls-tree", "-r", "--name-only", "main"]);
    assert!(published.contains("notes.md") && !published.contains("web"));
    assert_eq!(sc.status(), "?? web/");

    let report = sc.publish_paths(&[
        "web/page.tsx",
        "web/debug.log",
        "web/deps/inner/lib.ts",
        "web/gone.ts",
    ]);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert!(report
        .rejected_paths
        .iter()
        .any(|entry| entry.path == "web/debug.log" && entry.reason == RejectReason::Ignored));
    let published = git_in(&sc.remote, &["ls-tree", "-r", "--name-only", "main", "web"]);
    assert_eq!(published, "web/deps/inner/lib.ts\nweb/page.tsx");
    for folder in ["web", "web/deps/inner"] {
        assert!(sc.ws.join(folder).join(".git/HEAD").is_file(), "{folder}");
    }
    assert_eq!(sc.status(), "?? web/.gitignore\n?? web/other.ts");
}

/// The kept copy of a file in a nested repository holds it, though nothing of
/// that repository is saved, and holds nothing else of it. That of a submodule
/// holds its commit, as ever. So it is beside a path git refuses the list for.
#[test]
fn a_kept_copy_of_a_nested_repositorys_file_holds_it() {
    let sc = Scenario::new(Options {
        seed: vec![("private/a.md", b"a\n".to_vec())],
        ..Options::default()
    });
    for folder in ["web", "lib"] {
        let nested = sc.ws.join(folder);
        fs::create_dir_all(&nested).unwrap();
        git_in(&nested, &["init", "-q", "-b", "main"]);
        git_in(&nested, &["config", "user.name", "Fixture"]);
        git_in(&nested, &["config", "user.email", "fixture@instafy.dev"]);
    }
    let lib = sc.ws.join("lib");
    git_in(&lib, &["commit", "-q", "--allow-empty", "-m", "one"]);
    ig(&sc.ws, &["add", "lib"]);
    ig(&sc.ws, &["commit", "-q", "-m", "a submodule"]);
    git_in(&lib, &["commit", "-q", "--allow-empty", "-m", "two"]);
    sc.write("web/page.tsx", b"one\n");
    sc.write("web/other.ts", b"one\n");
    sc.write(".gitignore", b"private/\n");
    sc.write("private/a.md", b"a, edited\n");
    for (paths, expected) in [
        (vec!["web/page.tsx", "lib"], "lib\nweb/page.tsx"),
        (
            vec!["web/page.tsx", "lib", "private/a.md"],
            "lib\nprivate/a.md\nweb/page.tsx",
        ),
    ] {
        let paths: Vec<String> = paths.into_iter().map(str::to_string).collect();
        let kept = crate::git::keep_worktree_copies(&sc.config, &sc.ws, &paths)
            .unwrap()
            .expect("a kept copy");
        let listed = ig(
            &sc.ws,
            &["diff-tree", "-r", "--name-only", "HEAD", &kept.rev],
        );
        assert_eq!(listed, expected);
    }
    // Of one in the place of a saved file git itself takes nothing, and says so
    // nowhere.
    fs::remove_file(sc.ws.join("doc.md")).unwrap();
    fs::rename(sc.ws.join("web"), sc.ws.join("doc.md")).unwrap();
    let paths = ["doc.md/page.tsx", "private/a.md"].map(str::to_string);
    let kept = crate::git::keep_worktree_copies(&sc.config, &sc.ws, &paths).unwrap();
    let rev = kept.expect("a kept copy").rev;
    let listed = ig(&sc.ws, &["diff-tree", "-r", "--name-only", "HEAD", &rev]);
    assert_eq!(listed, "doc.md\ndoc.md/page.tsx\nprivate/a.md");

    // Told to ignore case, git takes a file under the saved name, and says
    // nothing. The caller would not find it.
    ig(&sc.ws, &["config", "core.ignorecase", "true"]);
    fs::rename(sc.ws.join("README.md"), sc.ws.join("readme.md")).unwrap();
    let paths = ["readme.md", "private/a.md"].map(str::to_string);
    let refused = crate::git::keep_worktree_copies(&sc.config, &sc.ws, &paths);
    let error = format!("{:#}", refused.unwrap_err());
    assert!(error.contains("no copy of readme.md"), "{error}");
}

/// The kept copy of a folder holds all that is in it, or that it is gone: a new
/// nested repository, which git lists by its folder alone, a folder that took a
/// file's name, and one that was deleted. When git cannot store some of it there
/// is no copy, as the caller removes what it was told is kept.
#[test]
fn a_kept_copy_of_a_folder_holds_all_that_is_in_it() {
    let sc = Scenario::new(Options {
        seed: vec![
            ("docs/x.md", b"x\n".to_vec()),
            ("notes", b"a file\n".to_vec()),
        ],
        ..Options::default()
    });
    fs::remove_dir_all(sc.ws.join("docs")).unwrap();
    fs::remove_file(sc.ws.join("notes")).unwrap();
    sc.write("notes/a.md", b"one\n");
    sc.write("web/x", b"one\n");
    git_in(&sc.ws.join("web"), &["init", "-q", "-b", "main"]);
    let paths = ["README.md", "docs", "notes", "web"].map(str::to_string);
    let keep = |paths: &[String]| crate::git::keep_worktree_copies(&sc.config, &sc.ws, paths);
    // As a list that git takes, and with a path that is nowhere, which it does not.
    for nowhere in [vec![], vec!["docs/nowhere".to_string()]] {
        let kept = keep(&[&paths[..], &nowhere].concat()).unwrap();
        let listed = ig(
            &sc.ws,
            &[
                "diff",
                "--no-renames",
                "--name-status",
                "HEAD",
                &kept.expect("a kept copy").rev,
            ],
        );
        assert_eq!(listed, "D\tdocs/x.md\nD\tnotes\nA\tnotes/a.md\nA\tweb/x");
    }

    // What is ignored is never copied, so there is no copy of such a folder.
    sc.write(".gitignore", b"data/\n");
    sc.write("data/x", b"one\n");
    for paths in [vec!["data"], vec!["README.md", "data"]] {
        let refused = keep(&paths.into_iter().map(str::to_string).collect::<Vec<_>>());
        let error = format!("{:#}", refused.unwrap_err());
        assert!(error.contains("data is ignored"), "{error}");
    }

    // One more repository, and without a commit, which git does not take.
    sc.write("web/deps/inner/x", b"one\n");
    git_in(&sc.ws.join("web/deps/inner"), &["init", "-q", "-b", "main"]);
    let refs = sc.local_refs("refs/instafy/");
    assert!(keep(&paths).is_err());
    assert_eq!(sc.local_refs("refs/instafy/"), refs);
}

/// The publish commit never takes along what the agent staged for other
/// paths; that stays staged.
#[test]
fn a_selection_leaves_other_staged_changes_alone() {
    let sc = Scenario::new(Options::default());
    sc.write("staged.txt", b"staged by the agent\n");
    ig(&sc.ws, &["add", "staged.txt"]);
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nselected\n");
    sc.publish_paths(&["doc.md"]);
    assert!(sc.remote_file("staged.txt").is_none());
    assert!(sc.status().contains("A  staged.txt"), "{}", sc.status());
    assert!(!sc.status().contains("doc.md"), "{}", sc.status());
}

/// What `to` changes of `from` on the remote, as `M README.md`.
fn changes(sc: &Scenario, from: &str, to: &str) -> Vec<String> {
    let args = ["diff", "--no-renames", "--name-status", from, to];
    let listed = git_in(&sc.remote, &args);
    listed.lines().map(|line| line.replace('\t', " ")).collect()
}

/// A stop keeps `expected` of the folder on a recovery ref, and a save then
/// publishes it: of everything, or of those paths by name.
fn assert_kept_and_saved(sc: &Scenario, by_name: bool, expected: &[&str], case: &str) {
    let before = sc.main();
    let turn_active = by_name;
    let stopped = flush(&sc.ctx(true), turn_active).expect(case);
    let [kept] = stopped.recovery_refs.as_slice() else {
        panic!("{case}: {stopped:?}");
    };
    assert_eq!(changes(sc, &before, &kept.reference), expected, "{case}");
    let report = if by_name {
        sc.publish_paths(&expected.iter().map(|line| &line[2..]).collect::<Vec<_>>())
    } else {
        sc.publish(Selection::AllDirty)
    };
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{case}");
    assert!(report.rejected_paths.is_empty(), "{case}: {report:?}");
    assert_eq!(changes(sc, &before, "main"), expected, "{case}");
}

/// A tracked file's edit or deletion is saved though `.gitignore` names the
/// folder above it now, or an ignored file took that folder's place. `git
/// add -A` refuses the whole list for one such path, so nothing of the folder
/// was saved. A new file there is ignored, and stays unsaved.
#[test]
fn a_tracked_path_below_a_newly_ignored_entry_is_saved() {
    for by_name in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            seed: vec![
                ("drafts/x", b"draft\n".to_vec()),
                ("private/a.md", b"a\n".to_vec()),
                ("private/b.md", b"b\n".to_vec()),
            ],
            ..Options::default()
        });
        fs::remove_dir_all(sc.ws.join("drafts")).unwrap();
        sc.write("drafts", b"local notes\n");
        sc.write(".gitignore", b"drafts\nprivate/\n");
        sc.write("private/a.md", b"a, edited\n");
        fs::remove_file(sc.ws.join("private/b.md")).unwrap();
        sc.write("private/c.md", b"new and ignored\n");
        sc.write("README.md", b"edited\n");
        let expected = [
            "A .gitignore",
            "M README.md",
            "D drafts/x",
            "M private/a.md",
            "D private/b.md",
        ];
        assert_kept_and_saved(&sc, by_name, &expected, &format!("by_name={by_name}"));
        assert_eq!(sc.status(), "");
        assert_eq!(
            sc.remote_file("private/a.md").as_deref(),
            Some("a, edited\n")
        );
        assert_eq!(sc.disk("drafts").as_deref(), Some("local notes\n"));
        assert_eq!(
            sc.disk("private/c.md").as_deref(),
            Some("new and ignored\n")
        );

        // The folder is not reported as ignored either when a save names it.
        let before = sc.main();
        sc.write("private/a.md", b"a, edited again\n");
        let report = sc.publish_paths(&["private"]);
        assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
        assert_eq!(changes(&sc, &before, "main"), ["M private/a.md"]);

        // So is one whose name has another Unicode form than a Mac gives it.
        let cafe = "private/cafe\u{301}.md";
        sc.push_other_entries(&[(cafe, Some(b"one\n"))], "a name");
        assert!(refresh(&sc.ctx(true)).expect("a refresh").checkout_moved);
        sc.write(cafe, b"two, edited\n");
        let report = if by_name {
            sc.publish_paths(&[cafe])
        } else {
            sc.publish(Selection::AllDirty)
        };
        assert!(report.rejected_paths.is_empty(), "{report:?}");
        assert!(sc.anywhere_on_remote("two, edited"), "{report:?}");
    }
}

/// The other paths `git add -A` refuses a whole list for: those behind a
/// link that took their folder's place, one staged by force or removed in an
/// ignored folder, and a tracked one that a nested repository ignores. What
/// is ignored and new stays unsaved beside them, and a folder renamed by case
/// is saved under its new name.
#[cfg(unix)]
#[test]
fn a_path_behind_a_link_or_staged_by_force_is_saved() {
    use std::os::unix::fs::symlink;
    type Case = (&'static str, fn(&Scenario), &'static [&'static str]);
    let cases: [Case; 5] = [
        (
            "a folder moved away, with a link in its place",
            |sc| {
                fs::rename(sc.ws.join("docs"), sc.root.join("moved")).unwrap();
                symlink("../moved", sc.ws.join("docs")).unwrap();
            },
            &["M README.md", "A docs", "D docs/.env", "D docs/x.md"],
        ),
        (
            "an ignored link to nothing there",
            |sc| {
                fs::remove_dir_all(sc.ws.join("docs")).unwrap();
                symlink("nowhere", sc.ws.join("docs")).unwrap();
                sc.write(".gitignore", b"/docs\n");
            },
            &["A .gitignore", "M README.md", "D docs/.env", "D docs/x.md"],
        ),
        (
            "a file and a link staged by force and a file removed in an ignored folder",
            |sc| {
                sc.write(".gitignore", b"lib/\n");
                sc.write("lib/staged.md", b"staged\n");
                sc.write("lib/new.md", b"ignored\n");
                symlink("../docs", sc.ws.join("lib/docs")).unwrap();
                ig(&sc.ws, &["add", "-f", "lib/staged.md", "lib/docs"]);
                ig(&sc.ws, &["rm", "-q", "lib/out/a.txt"]);
            },
            &[
                "A .gitignore",
                "M README.md",
                "A lib/docs",
                "D lib/out/a.txt",
                "A lib/staged.md",
            ],
        ),
        (
            "nested repositories that ignore a tracked file and a new one",
            |sc| {
                for folder in ["lib", "web"] {
                    sc.write(&format!("{folder}/.gitignore"), b"out/\n");
                    sc.write(&format!("{folder}/out/a.txt"), b"edited\n");
                    git_in(&sc.ws.join(folder), &["init", "-q", "-b", "main"]);
                }
            },
            &[
                "M README.md",
                "A lib/.gitignore",
                "M lib/out/a.txt",
                "A web/.gitignore",
            ],
        ),
        (
            "a folder renamed by case",
            |sc| {
                sc.write(".gitignore", b"lib/\n");
                sc.write("lib/out/a.txt", b"edited\n");
                fs::rename(sc.ws.join("docs"), sc.ws.join("Docs")).unwrap();
                fs::rename(sc.ws.join("Docs/x.md"), sc.ws.join("Docs/y.md")).unwrap();
                fs::remove_file(sc.ws.join("Docs/.env")).unwrap();
            },
            &[
                "A .gitignore",
                "A Docs/y.md",
                "M README.md",
                "D docs/.env",
                "D docs/x.md",
                "M lib/out/a.txt",
            ],
        ),
    ];
    for (case, change, expected) in cases {
        for by_name in [false, true] {
            let sc = Scenario::new(Options {
                hook: true,
                seed: vec![
                    ("docs/.env", b"A=1\n".to_vec()),
                    ("docs/x.md", b"x\n".to_vec()),
                    ("lib/out/a.txt", b"a\n".to_vec()),
                ],
                ..Options::default()
            });
            change(&sc);
            sc.write("README.md", b"edited\n");
            let case = format!("{case}, by_name={by_name}");
            assert_kept_and_saved(&sc, by_name, expected, &case);
            assert_eq!(sc.status(), "", "{case}");
        }
    }
}

/// A save can run while the agent works. When a file becomes a folder just
/// before git runs the command `at`, nothing of that folder is staged: it may
/// hold what `.gitignore` names. The save takes the file as removed, or as it was
/// read, or it fails, and the next one keeps the rest of the folder, though `main`
/// may have changed the file. A refresh moves the checkout or leaves it.
#[cfg(unix)]
#[test]
fn a_file_that_becomes_a_folder_during_a_save_brings_in_nothing_ignored() {
    // What a save changes then, and whether a refresh moves the checkout.
    let cases: [(&str, &[&str], bool); 4] = [
        ("add -A", &["D notes", "D old.md", "M private/a.md"], false),
        ("ls-files -z -- old.md", &[], false),
        (
            "add --force",
            &["M notes", "D old.md", "M private/a.md"],
            true,
        ),
        ("update-index -z --index-info", &[], true),
    ];
    for (at, saves, moves) in cases {
        for refreshes in [false, true] {
            if at.ends_with("--index-info") && !refreshes {
                continue; // No save runs this.
            }
            let sc = Scenario::new(Options {
                seed: ["notes", "old.md", "private/a.md"]
                    .map(|path| (path, b"one\n".to_vec()))
                    .to_vec(),
                ..Options::default()
            });
            sc.push_other(&[(".gitignore", Some(b"private/\n*.log\n"))], "ignore");
            assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
            let edited: &[u8] = b"edited\n";
            for path in ["notes", "private/a.md"] {
                sc.write(path, edited);
            }
            fs::remove_file(sc.ws.join("old.md")).unwrap();
            if refreshes {
                let same = [
                    ("notes", Some(edited)),
                    ("old.md", None),
                    ("private/a.md", Some(edited)),
                ];
                sc.push_other(&same, "the same edits");
            }
            let before = sc.main();
            let wrapper = GitWrapper::install(
                &sc.root,
                &format!(
                    "case \" $* \" in *\" {at} \"*) if [ -f '{notes}' ]; then
                       rm '{notes}' && mkdir '{notes}' && echo new > '{notes}/new.md' && echo no > '{notes}/no.log'
                     fi;; esac",
                    notes = sc.ws.join("notes").display(),
                ),
            );
            let case = format!("refreshes={refreshes}, at={at}");
            let answer = if refreshes {
                refresh(&sc.ctx(true))
            } else {
                sc.try_publish(Selection::AllDirty)
            };
            drop(wrapper);
            if refreshes {
                assert_eq!(answer.expect(&case).checkout_moved, moves, "{case}");
            } else if saves.is_empty() {
                let error = format!("{:#}", answer.expect_err(&case));
                assert!(error.contains("notes cannot be read"), "{case}: {error}");
            } else {
                answer.expect(&case);
            }
            if !refreshes {
                assert_eq!(changes(&sc, &before, "main"), saves, "{case}");
            }
            assert_eq!(ig(&sc.ws, &["ls-files", "notes/"]), "", "{case}");

            sc.publish(Selection::AllDirty);
            assert_eq!(sc.remote_file("private/a.md").as_deref(), Some("edited\n"));
            assert!(sc.path_anywhere_on_remote("notes/new.md"), "{case}");
            assert!(!sc.path_anywhere_on_remote("notes/no.log"), "{case}");
        }
    }
}

/// A file that comes and goes stops no save, as the journal of a database does
/// with each of its writes: here a saved one and a new one, which git listed, go
/// just before it runs one of the commands that stage the list.
#[cfg(unix)]
#[test]
fn a_file_that_goes_during_a_save_does_not_stop_it() {
    let sc = Scenario::new(Options {
        hook: true,
        seed: vec![("private/a.md", b"one\n".to_vec())],
        ..Options::default()
    });
    sc.write(".gitignore", b"private/\n");
    for number in 1..=15 {
        sc.write(&format!("old/{number}.md"), b"old\n");
    }
    sc.publish(Selection::AllDirty);
    let count = sc.root.join("count");
    // These are up to the tree that is saved: later ones do not look at the
    // folder. The last comes first, so that the first rounds save the journal.
    for gone_at in (1..=15).rev() {
        let case = format!("gone at {gone_at}");
        // Git refuses the list for `private/a.md`, and takes each by its name.
        let stay = ["private/a.md", "data/page.js"];
        let go = ["data/app.db-journal", &format!("data/{gone_at}.db-journal")];
        for path in stay.iter().chain(&go) {
            sc.write(path, case.as_bytes());
        }
        let old = format!("old/{gone_at}.md");
        fs::remove_file(sc.ws.join(&old)).unwrap();
        let _ = fs::remove_file(&count);
        let wrapper = GitWrapper::install(
            &sc.root,
            &format!(
                "case \" $* \" in *\" add -A \"*) echo >> '{count}';; *) [ -f '{count}' ] && echo >> '{count}';; esac
                 [ -f '{count}' ] && [ \"$(wc -l < '{count}')\" -eq {gone_at} ] && rm '{}' '{}'",
                sc.ws.join(go[0]).display(),
                sc.ws.join(go[1]).display(),
                count = count.display(),
            ),
        );
        let report = sc.try_publish(Selection::AllDirty);
        drop(wrapper);
        let report = report.unwrap_or_else(|error| panic!("{case}: {error:#}"));
        assert!(report.rejected_paths.is_empty(), "{case}: {report:?}");
        for path in stay {
            assert_eq!(sc.remote_file(path).as_ref(), Some(&case));
        }
        assert_eq!(sc.remote_file(&old), None, "{case}");
        for path in go {
            assert!(!sc.ws.join(path).exists(), "{case}");
            // As it was read, or as removed, and never as an earlier save has it.
            let saved = sc.remote_file(path);
            assert!(
                saved.is_none() || saved.as_ref() == Some(&case),
                "{case}: {saved:?}"
            );
        }
        let ran = fs::read_to_string(&count).unwrap().lines().count();
        assert!(ran > 15, "git ran only {ran} commands");
    }
}

/// Stops what writes to a file when a test ends, also when it fails.
struct StopWriting<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for StopWriting<'_> {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// A program that keeps writing to its files stops no save, as an app does to
/// its database: here in a folder, and in a new repository of its own. Git gives
/// up on the whole list when it sees such a write in a file it is storing, which
/// it does on Linux. On a Mac it sees none, and this passes either way.
#[test]
fn a_file_that_a_program_keeps_writing_stops_no_save() {
    use std::io::{Seek as _, Write as _};
    let sc = Scenario::new(Options::default());
    let folders = ["data", "web"];
    let stop = std::sync::atomic::AtomicBool::new(false);
    let size = 300_000;
    for folder in folders {
        sc.write(&format!("{folder}/app.db"), &vec![7; size]);
    }
    git_in(&sc.ws.join("web"), &["init", "-q", "-b", "main"]);
    std::thread::scope(|scope| {
        let _stop = StopWriting(&stop);
        for folder in folders {
            let path = sc.ws.join(folder).join("app.db");
            let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
            let stop = &stop;
            scope.spawn(move || {
                for turn in 0u64.. {
                    if stop.load(std::sync::atomic::Ordering::Relaxed) {
                        break;
                    }
                    let at = turn * 4099 % (size as u64 - 8);
                    file.seek(std::io::SeekFrom::Start(at)).unwrap();
                    file.write_all(&turn.to_le_bytes()).unwrap();
                }
            });
        }
        let saved = |rev: &str, path: &str| {
            git_output(&sc.remote, &["show", &format!("{rev}:{path}")], None)
        };
        let whole = |rev: &str, text: &str, case: &str| {
            for folder in folders {
                let page = saved(rev, &format!("{folder}/page.js")).stdout;
                assert_eq!(page, text.as_bytes(), "{case}, {folder}");
                assert_eq!(
                    saved(rev, &format!("{folder}/app.db")).stdout.len(),
                    size,
                    "{case}, {folder}"
                );
            }
        };
        for round in 0..3 {
            let text = format!("export const round = {round};\n");
            for folder in folders {
                sc.write(&format!("{folder}/page.js"), text.as_bytes());
            }
            // What an Undo keeps before it deletes, a stop, and a save.
            let folders = folders.map(str::to_string);
            let kept = crate::git::keep_worktree_copies(&sc.config, &sc.ws, &folders).unwrap();
            let rev = kept.expect("a kept copy").rev;
            for folder in &folders {
                let listed = ig(&sc.ws, &["ls-tree", "-r", "--name-only", &rev, folder]);
                assert_eq!(listed, format!("{folder}/app.db\n{folder}/page.js"));
            }
            let stopped = flush(&sc.ctx(true), false).expect("a stop");
            whole(&stopped.recovery_refs[0].reference, &text, "a stop");
            let report = sc.publish(Selection::AllDirty);
            assert!(report.rejected_paths.is_empty(), "{report:?}");
            whole("main", &text, "a save");
        }
    });
}

/// On Linux git is killed when a program cuts a file short that git reads, as one
/// does that writes it anew, and leaves the lock of its index. The save goes on
/// without it, and so do the copy an Undo keeps and a stop.
#[cfg(unix)]
#[test]
fn a_save_goes_on_when_git_is_killed_while_it_reads_the_folder() {
    let sc = Scenario::new(Options::default());
    sc.write("data/store.json", b"one\n");
    sc.write("web/app.ts", b"one\n");
    git_in(&sc.ws.join("web"), &["init", "-q", "-b", "main"]);
    let _killed = GitWrapper::install(
        &sc.root,
        "case \" $* \" in *\" add -A \"*) : > \"$GIT_INDEX_FILE.lock\"; kill -KILL $$;; esac",
    );
    let expected = "data/store.json\nweb/app.ts";
    let paths = ["data", "web"].map(str::to_string);
    let kept = crate::git::keep_worktree_copies(&sc.config, &sc.ws, &paths).unwrap();
    let stopped = flush(&sc.ctx(true), false).expect("a stop");
    sc.publish(Selection::AllDirty);
    for rev in [
        &kept.expect("a kept copy").rev,
        &stopped.recovery_refs[0].rev,
        "main",
    ] {
        let listed = git_in(
            &sc.remote,
            &["ls-tree", "-r", "--name-only", rev, "data", "web"],
        );
        assert_eq!(listed, expected, "{rev}");
    }
}

/// A git that is killed while it writes the checkout's index leaves no lock
/// behind and is asked again, so the save goes on and so do those after it. A
/// lock that another process holds on that index stays, and the save says that
/// it could not write there.
#[cfg(unix)]
#[test]
fn a_killed_git_leaves_no_lock_on_the_checkouts_index() {
    let sc = Scenario::new(Options::default());
    let lock = sc.ws.join(".instafy/.git/index.lock");
    let killed = sc.root.join("killed");
    sc.write("a.txt", b"one\n");
    {
        let _once = GitWrapper::install(
            &sc.root,
            &format!(
                "case \" $* \" in *\" reset -q \"*) [ -e '{0}' ] ||
                   {{ : > '{0}'; : > \"$GIT_INDEX_FILE.lock\"; kill -s KILL $$; }};; esac",
                killed.display()
            ),
        );
        sc.publish(Selection::AllDirty);
        assert!(killed.exists());
    }
    let left = index_leftovers(&sc.ws);
    assert!(left.is_empty(), "{left:?}");
    assert_eq!(sc.remote_file("a.txt").as_deref(), Some("one\n"));
    assert_eq!(sc.status(), "");

    sc.write("a.txt", b"two\n");
    fs::write(&lock, "another git's").unwrap();
    assert!(sc.try_publish(Selection::AllDirty).is_err());
    assert_eq!(fs::read(&lock).unwrap(), b"another git's");
}

/// A save has landed once its push has, whatever becomes of its own checkout.
/// It is answered as published also when somebody removes the lock while the
/// checkout moves, when the branch cannot be moved, and when the agent begins a
/// merge just before. A checkout that stays behind moves once nothing is in the
/// way. The move ends a cherry-pick, or no listing would bring what others save
/// until the next save.
#[cfg(unix)]
#[test]
fn a_save_that_landed_is_published_whatever_becomes_of_the_checkouts_index() {
    let removed = "git \"$@\" && rm -rf .instafy/.git/index.lock; exit";
    let merge = ": > .instafy/.git/MERGE_HEAD";
    let pick = "cd .instafy/.git; git rev-parse HEAD > CHERRY_PICK_HEAD
                mkdir sequencer; echo pick > sequencer/todo; cd ../..";
    for (command, then, moved) in [
        ("update-index -q --refresh", removed, true),
        ("update-index -q --refresh", merge, false),
        ("update-index -q --refresh", pick, true),
        ("read-tree -m -u", removed, false),
        ("move the checkout", "exit 128", false),
        ("read-tree --reset", removed, false),
    ] {
        let sc = Scenario::new(Options::default());
        sc.write("mine.md", b"mine\n");
        sc.push_other(&[("theirs.md", Some(b"theirs\n"))], "theirs");
        let wrapped = format!("case \" $* \" in *\" {command} \"*) {then};; esac");
        let wrapper = GitWrapper::install(&sc.root, &wrapped);
        let report = sc.publish_paths(&["mine.md"]);
        assert_eq!(report.git_sync_status, SyncStatus::Published, "{command}");
        assert_eq!(sc.remote_file("mine.md").as_deref(), Some("mine\n"));
        assert_eq!(report.checkout_moved, moved, "{command}");
        assert!(!sc.ws.join(".instafy/.git/CHERRY_PICK_HEAD").exists());
        assert!(!sc.ws.join(".instafy/.git/sequencer").exists());

        drop(wrapper);
        let _ = fs::remove_file(sc.ws.join(".instafy/.git/MERGE_HEAD"));
        assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved, "{command}");
        assert_eq!(sc.disk("theirs.md").as_deref(), Some("theirs\n"));
        assert_eq!(sc.status(), "", "{command}");
    }
}

/// A first checkout whose index cannot go in place leaves the branch without a
/// commit. The refresh that it is part of does not fail over it, and the next
/// one checks the files out.
#[cfg(unix)]
#[test]
fn a_first_checkout_whose_index_cannot_go_in_is_made_by_the_next_refresh() {
    let sc = Scenario::new(Options {
        empty: true,
        ..Options::default()
    });
    sc.push_other(&[("theirs.md", Some(b"theirs\n"))], "theirs");
    let index = sc.ws.join(".instafy/.git/index");
    fs::create_dir(&index).unwrap();
    assert!(!refresh(&sc.ctx(true)).unwrap().checkout_moved);
    let unborn = ig(&sc.ws, &["for-each-ref", "refs/heads"]);
    assert_eq!(unborn, "");
    fs::remove_dir(&index).unwrap();
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    assert_eq!(sc.head(), sc.main());
    assert_eq!(sc.disk("theirs.md").as_deref(), Some("theirs\n"));
    assert_eq!(sc.status(), "");
}

/// A refresh that cannot read which commit the branch is at takes it for one
/// without a commit. The branch keeps its commits all the same, and the files
/// and the index stay with them, whichever of the questions fails.
#[cfg(unix)]
#[test]
fn a_branch_whose_commit_cannot_be_read_once_keeps_it() {
    for failing in 1.. {
        let sc = Scenario::new(Options::default());
        fs::remove_file(sc.ws.join("doc.md")).unwrap();
        sc.write("mine.md", b"mine\n");
        let mine = sc.agent_commit(&["doc.md", "mine.md"], "mine");
        let asked = sc.root.join("asked");
        let wrapper = GitWrapper::install(
            &sc.root,
            &format!(
                "case \" $* \" in *' HEAD^{{commit}} '*) echo >> '{0}'
                   [ $(wc -l < '{0}') -ne {failing} ] || exit 128;; esac",
                asked.display()
            ),
        );
        let answer = refresh(&sc.ctx(true));
        drop(wrapper);
        let case = format!("question {failing}: {answer:?}");
        assert_eq!(sc.head(), mine, "{case}");
        assert_eq!(sc.status(), "", "{case}");
        assert_eq!(sc.disk("doc.md"), None, "{case}");
        assert_eq!(sc.disk("mine.md").as_deref(), Some("mine\n"), "{case}");
        if fs::read_to_string(&asked).unwrap().lines().count() < failing {
            assert!(failing > 1);
            break;
        }
    }
}

/// A git that has changed the files of the checkout, and is killed before it
/// writes its index: it does so last. Then `then` runs in the folder.
#[cfg(unix)]
fn killed_halfway(then: &str) -> String {
    format!(
        "cp \"$GIT_INDEX_FILE\" .instafy/half
         GIT_INDEX_FILE=.instafy/half git \"$@\"; rm .instafy/half
         {then}; kill -s KILL $$"
    )
}

/// A git that is killed while it changes the checkout's files leaves some of
/// them as others saved them, one of them in part, and one removed. No save
/// takes that for edits: it is taken back at once or, when the server died too,
/// before the next save looks. Asked once more, by the server or by a person,
/// the refresh, or the Undo of a version, goes through.
#[cfg(unix)]
#[test]
fn what_a_killed_git_did_to_the_files_is_never_saved() {
    let long = "theirs\n".repeat(2000);
    let doc = b"theirs\nbeta\ngamma\ndelta\n";
    for undo in [false, true] {
        let sc = Scenario::new(Options::default());
        let theirs: &[(&str, Option<&[u8]>)] = &[
            ("README.md", Some(long.as_bytes())),
            ("doc.md", Some(doc)),
            ("logo.bin", Some(b"theirs")),
            ("new.md", Some(long.as_bytes())),
        ];
        let files = || {
            theirs
                .iter()
                .map(|(path, _)| fs::read(sc.ws.join(path)).ok())
        };
        let saved = sc.push_other(theirs, "theirs");
        let act = || match undo {
            true => revert_commit(&sc.ctx(true), &saved, None, None).is_ok(),
            false => refresh(&sc.ctx(true)).unwrap().checkout_moved,
        };
        if undo {
            assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
        }
        let before: Vec<_> = files().collect();
        let died = sc.root.join("died");
        let killed = |always: bool| {
            // The copy of the index has two names there too.
            let half = killed_halfway(&format!(
                "rm logo.bin; head -c 4096 README.md > part; mv part README.md
                 [ -e '{0}' ] || {{ cp -Rp . '{0}'; cd '{0}'/.instafy/.git/index.lock
                   ln -f copy index; }}",
                died.display()
            ));
            let once = format!("[ -e '{}' ] && ! {always}", died.display());
            GitWrapper::install(
                &sc.root,
                &format!("case \" $* \" in *' read-tree -m -u '*) {once} || {{ {half}; }};; esac"),
            )
        };
        {
            let _killed = killed(true);
            assert!(!act());
        }
        assert!(files().eq(before.iter().cloned()), "undo: {undo}");
        assert_eq!(sc.status(), "", "undo: {undo}");

        // The server died there instead, and the agent goes on.
        fs::remove_dir_all(&sc.ws).unwrap();
        fs::rename(&died, &sc.ws).unwrap();
        assert!(!files().eq(before.iter().cloned()));
        sc.write("own.md", b"own\n");
        // While the git of that server still runs, nothing is committed, and no
        // other server starts.
        let head = sc.head();
        let git = fs::File::open(sc.ws.join(".instafy/.git/index.lock/owner")).unwrap();
        git.lock().unwrap();
        sc.try_publish(Selection::AllDirty).unwrap_err();
        assert_eq!(sc.head(), head);
        ensure_git_checkout(&sc.config, None).unwrap_err();
        // One that starts waits a moment for it.
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(200));
                git.unlock().unwrap();
            });
            assert!(!undo || ensure_git_checkout(&sc.config, None).is_ok());
        });
        let report = sc.publish(Selection::AllDirty);
        assert_eq!(report.git_sync_status, SyncStatus::Published);
        assert_eq!(
            ig(&sc.ws, &["diff", "--name-only", &saved, "main"]),
            "own.md"
        );
        assert_eq!(sc.head(), sc.main());
        assert_eq!(sc.status(), "", "undo: {undo}");
        // Git is killed once.
        let _killed = killed(false);
        assert!(!undo || act());
        assert_eq!(sc.status(), "", "undo: {undo}");
    }
}

/// So it is when the checkout goes back from a branch of the agent's: all of it
/// is taken back when git is killed before it has gone to the other branch, its
/// last step, or cannot go there for somebody's lock. From then on none of it is,
/// wherever the agent goes next. A lock that is there for an instant is waited
/// for. The agent's branch keeps what is on it, also when it is the server's under
/// another name, and so it is when the server's is no more than another name of a
/// third one.
#[cfg(unix)]
#[test]
fn a_way_back_from_another_branch_is_gone_whole_or_not_at_all() {
    let leave = ["checkout", "-q", "-b", "side"];
    let ways: [&[&[&str]]; 3] = [
        &[&leave],
        &[&["branch", "-m", "side"]],
        &[
            &leave,
            &["branch", "-m", "main", "trunk"],
            &["symbolic-ref", "refs/heads/main", "refs/heads/trunk"],
        ],
    ];
    for leave in ways {
        let sc = Scenario::new(Options::default());
        let saved = sc.disk("README.md");
        for command in leave {
            ig(&sc.ws, command);
        }
        sc.write("README.md", b"mine\n");
        sc.write("new.md", b"mine\n");
        let mine = sc.agent_commit(&["README.md", "new.md"], "mine");
        // The way back is not in need of the branch that is left.
        let lock = sc.ws.join(".instafy/.git/refs/heads/side.lock");
        fs::write(&lock, b"").unwrap();
        let stay = "git --git-dir .instafy/.git symbolic-ref HEAD refs/heads/side";
        let half = killed_halfway(stay);
        let killed = sc.root.join("killed");
        let locked = ".instafy/.git/HEAD.lock";
        let topic = "env -u GIT_INDEX_FILE git --git-dir .instafy/.git checkout -b topic";
        for (then, branch) in [
            (
                format!(": > {locked}; git \"$@\" || {{ rm {locked}; exit 1; }}"),
                "side",
            ),
            (half.clone(), "side"),
            (format!("git \"$@\"; {stay}; kill -s KILL $$"), "side"),
            (
                format!("[ -e '{0}' ] || {{ : > '{0}'; {half}; }}", killed.display()),
                "main",
            ),
            ("git \"$@\"; kill -s KILL $$".to_string(), "main"),
            (format!("git \"$@\" && {topic}; exit"), "topic"),
        ] {
            let gone = branch != "side";
            ig(&sc.ws, &["checkout", "-q", "side"]);
            let wrapped = format!(
                "case \" $* \" in
                    *'refs/heads/main^{{commit}} '*) : > {locked}
                        {{ sleep 0.05; rm -f {locked}; }} > /dev/null 2>&1 & ;;
                    *' checkout main '*) {then};;
                esac"
            );
            let wrapper = GitWrapper::install(&sc.root, &wrapped);
            let started = ensure_git_checkout(&sc.config, None).is_ok();
            drop(wrapper);
            let case = format!("{leave:?}, {then}");
            assert_eq!(started, gone, "{case}");
            let on = fs::read_to_string(sc.ws.join(".instafy/.git/HEAD")).unwrap();
            assert_eq!(on, format!("ref: refs/heads/{branch}\n"), "{case}");
            assert_eq!(sc.head(), if gone { sc.main() } else { mine.clone() });
            let there = if gone {
                (saved.as_deref(), None)
            } else {
                (Some("mine\n"), Some("mine\n"))
            };
            let read = (sc.disk("README.md"), sc.disk("new.md"));
            assert_eq!((read.0.as_deref(), read.1.as_deref()), there, "{case}");
            assert_eq!(sc.status(), "", "{case}");
            // The next start finds the files as they are to be.
            assert!(!gone || ensure_git_checkout(&sc.config, None).is_ok());
        }
        fs::remove_file(lock).unwrap();
        assert_eq!(ig(&sc.ws, &["rev-parse", "side"]), mine);
    }
}

/// So it is with a first checkout, whose files would be in the way of the next
/// start, also when git is killed at each try. One that had all its files when
/// the server died is ended, and the next start goes on from there to what
/// others saved since.
#[cfg(unix)]
#[test]
fn a_start_gets_over_a_first_checkout_that_died_halfway() {
    let theirs = "theirs\n".repeat(2000);
    for halfway in [true, false] {
        let sc = Scenario::new(Options {
            empty: true,
            ..Options::default()
        });
        let files = [
            ("a.md", Some(theirs.as_bytes())),
            ("b.md", Some(&b"theirs\n"[..])),
        ];
        sc.push_other(&files, "theirs");
        let half = killed_halfway("rm -f b.md");
        let each = format!("case \" $* \" in *' read-tree -m '*) {half};; esac");
        let killed = GitWrapper::install(&sc.root, &each);
        ensure_git_checkout(&sc.config, None).unwrap_err();
        drop(killed);
        assert_eq!(sc.disk("a.md"), None);
        let died = sc.root.join("died");
        let dies = format!("cp -Rp . '{}'", died.display());
        let dies = match halfway {
            true => killed_halfway(&format!("head -c 4096 a.md > part; mv part a.md; {dies}")),
            false => format!("git \"$@\"; {dies}; exit"),
        };
        let once = format!("[ -e '{}' ]", died.display());
        let killed = GitWrapper::install(
            &sc.root,
            &format!("case \" $* \" in *' read-tree -m -u '*) {once} || {{ {dies}; }};; esac"),
        );
        // Asked once more, git finds nothing in its way.
        assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
        drop(killed);
        fs::remove_dir_all(&sc.ws).unwrap();
        fs::rename(&died, &sc.ws).unwrap();
        let there = fs::read(sc.ws.join("a.md")).unwrap().len();
        assert_eq!(there == 4096, halfway);
        sc.push_other(&[("a.md", Some(b"again\n")), ("b.md", None)], "again");
        ensure_git_checkout(&sc.config, None).unwrap();
        assert_eq!(sc.head(), sc.main(), "halfway: {halfway}");
        assert_eq!(sc.disk("a.md").as_deref(), Some("again\n"));
        assert_eq!(sc.disk("b.md"), None);
        assert_eq!(sc.status(), "", "halfway: {halfway}");
    }
}

/// A file that was staged as others saved it already is not git's work.
#[cfg(unix)]
#[test]
fn a_file_staged_as_others_saved_it_outlives_a_killed_git() {
    let sc = Scenario::new(Options::default());
    let theirs: &[u8] = b"theirs\n";
    sc.push_other(
        &[("doc.md", Some(theirs)), ("new.md", Some(theirs))],
        "theirs",
    );
    sc.write("doc.md", theirs);
    ig(&sc.ws, &["add", "doc.md"]);
    let half = killed_halfway(":");
    let killed = GitWrapper::install(
        &sc.root,
        &format!("case \" $* \" in *' read-tree -m -u '*) {half};; esac"),
    );
    assert!(!refresh(&sc.ctx(true)).unwrap().checkout_moved);
    drop(killed);
    assert_eq!(sc.disk("doc.md").as_deref(), Some("theirs\n"));
    assert_eq!(sc.disk("new.md"), None);
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    assert_eq!(sc.status(), "");
}

/// A server that dies as its git ends leaves the new index in its lock. When
/// somebody removes that lock by hand, the agent's next commit still holds its
/// own change and no other, in a first checkout, after a refresh and after a
/// start: the branch moves only once the index that belongs to it is in place.
#[cfg(unix)]
#[test]
fn a_lock_removed_after_its_server_died_takes_back_nothing_of_others() {
    let records = tempfile::tempdir().unwrap();
    let died = records.path().join("died");
    fs::create_dir(&died).unwrap();
    // The folder as it is each time that a git which wrote the index ends.
    let dying = GitWrapper::install(
        records.path(),
        &format!(
            "case \"$GIT_INDEX_FILE\" in */index.lock/index)
               git \"$@\"; code=$?
               left=$(ls '{0}' | wc -l); cp -Rp . '{0}/'$((left)); exit $code;; esac",
            died.display()
        ),
    );
    let sc = Scenario::new(Options::default());
    let theirs: &[u8] = b"one\ntheirs\n";
    sc.push_other(
        &[("README.md", Some(theirs)), ("theirs.md", Some(theirs))],
        "theirs",
    );
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    sc.push_other(&[("doc.md", None), ("logo.bin", Some(theirs))], "again");
    ensure_git_checkout(&sc.config, None).unwrap();
    assert_eq!(sc.head(), sc.main());
    drop(dying);

    let mut moving = 0;
    for ws in fs::read_dir(&died).unwrap() {
        let ws = ws.unwrap().path();
        fs::remove_dir_all(ws.join(".instafy/.git/index.lock")).unwrap();
        // The files have moved, and the index and the branch have not.
        let status = ig(&ws, &["status", "--porcelain", "--untracked-files=all"]);
        moving += usize::from(status.lines().any(|line| !line.contains(" .instafy/")));
        write(&ws, "own.md", b"own\n");
        ig(&ws, &["add", "own.md"]);
        let agent = ["-c", "user.name=Ada", "-c", "user.email=ada@example.com"];
        let commit = ["commit", "-q", "--no-gpg-sign", "-m", "an own change"];
        ig(&ws, &[&agent[..], &commit[..]].concat());
        let own = ["--root", "--no-commit-id", "--name-only", "HEAD"];
        let changed = ig(&ws, &[&["diff-tree", "-r"][..], &own[..]].concat());
        assert_eq!(changed, "own.md", "{ws:?}");
    }
    assert_eq!(moving, 4);
}

/// While memory is short, a git that puts back what a killed one changed is
/// killed too. What is in the folder then is not taken for copies of what
/// others saved, which are in no way: the checkout stays, and the next save
/// moves it.
#[cfg(unix)]
#[test]
fn files_that_could_not_be_put_back_yet_are_no_copies_of_what_others_saved() {
    let sc = Scenario::new(Options::default());
    let theirs = [("README.md", Some(&b"theirs\n"[..])), ("doc.md", None)];
    sc.push_other(&theirs, "theirs");
    sc.write("own.md", b"own\n");
    let once = |command: &str, then: &str| {
        let done = sc.root.join(command.replace(' ', "")).display().to_string();
        format!("*' {command} '*) [ -e '{done}' ] || {{ : > '{done}'; {then}; }};;")
    };
    let _killed = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in {} {} esac",
            once("read-tree -m -u", &killed_halfway(":")),
            once("diff-index --cached --name-only", "kill -s KILL $$"),
        ),
    );
    for (saved, moved) in [
        (SyncStatus::Published, false),
        (SyncStatus::Unchanged, true),
    ] {
        let report = sc.publish(Selection::AllDirty);
        assert_eq!(report.git_sync_status, saved);
        assert_eq!(report.checkout_moved, moved);
        assert_eq!(sc.status(), "", "moved: {moved}");
        assert_eq!(sc.remote_file("README.md").as_deref(), Some("theirs\n"));
        assert_eq!(sc.remote_file("doc.md"), None);
        assert_eq!(sc.remote_file("own.md").as_deref(), Some("own\n"));
    }
    assert_eq!(sc.disk("README.md").as_deref(), Some("theirs\n"));
}

/// The agent adds a file and commits it, once.
#[cfg(unix)]
const OWN_COMMIT: &str = "[ -e own.md ] || { echo own > own.md
    git --git-dir .instafy/.git --work-tree . add own.md &&
    git --git-dir .instafy/.git --work-tree . -c user.name=Ada \
      -c user.email=ada@example.com commit -q --no-gpg-sign -m own; } > /dev/null 2>&1";

/// The agent commits while a refresh or a start is about to move the checkout,
/// or to make the first one. The commit stays on the branch, and the checkout
/// with it: no file moves. The next save publishes the commit with everything
/// of both sides. From when the files change until the branch has moved, the
/// agent's git is refused: it would take what others saved for its own, or take
/// it back.
#[cfg(unix)]
#[test]
fn a_commit_made_while_the_checkout_moves_is_kept() {
    for (empty, start) in [(false, false), (false, true), (true, false), (true, true)] {
        // What the server asks when it knows where the branch is and does not
        // have the lock yet; and what it does last under it.
        let before = if empty { "hash-object" } else { "diff-tree" };
        for (command, kept) in [(before, true), ("update-ref -m", false)] {
            let sc = Scenario::new(Options {
                empty,
                ..Options::default()
            });
            let from = (!empty).then(|| sc.head());
            let to = sc.push_other(&[("doc.md", Some(b"theirs\n"))], "theirs");
            let moved = sc.root.join("moved");
            let meanwhile = GitWrapper::install(
                &sc.root,
                &format!(
                    "case \" $* \" in *\" {command} \"*) {OWN_COMMIT};;
                       *' read-tree -m '*) : > '{}';; esac",
                    moved.display()
                ),
            );
            if start {
                ensure_git_checkout(&sc.config, None).unwrap();
            } else {
                assert_eq!(refresh(&sc.ctx(true)).unwrap().checkout_moved, !kept);
            }
            drop(meanwhile);
            let case = format!("{command}, empty: {empty}, start: {start}");
            assert_eq!(moved.exists(), !kept, "{case}");
            let subject = ig(&sc.ws, &["log", "-1", "--format=%s", "main"]);
            assert_eq!(subject, if kept { "own" } else { "theirs" }, "{case}");
            let parents = ig(&sc.ws, &["log", "-1", "--format=%P", "main"]);
            if kept {
                assert_eq!(parents, from.unwrap_or_default(), "{case}");
                assert_eq!(sc.status(), "", "{case}");
            } else {
                assert_eq!(sc.head(), to, "{case}");
                assert_eq!(sc.status(), "?? own.md", "{case}");
            }

            let report = sc.publish(Selection::AllDirty);
            assert_eq!(report.git_sync_status, SyncStatus::Published, "{case}");
            assert!(report.checkout_moved, "{case}");
            for (path, content) in [("own.md", "own\n"), ("doc.md", "theirs\n")] {
                assert_eq!(sc.remote_file(path).as_deref(), Some(content), "{case}");
                assert_eq!(sc.disk(path).as_deref(), Some(content), "{case}");
            }
            let readme = sc.remote_file("README.md");
            assert_eq!(readme.is_some(), !empty, "{case}");
            assert_eq!(sc.status(), "", "{case}");
        }
    }
}

/// A refresh moves the checkout to someone else's save of a file that has
/// other times here and the same bytes: the move refreshes the index before
/// it asks git, which would take such a file for an edit and refuse.
#[cfg(unix)]
#[test]
fn a_file_with_other_times_and_the_same_bytes_stops_no_move_of_the_checkout() {
    let sc = Scenario::new(Options::default());
    sc.push_other(&[("doc.md", Some(b"theirs\n"))], "theirs");
    touch(&sc.ws.join("doc.md"));
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    assert_eq!(sc.disk("doc.md").as_deref(), Some("theirs\n"));
    assert_eq!(sc.status(), "");
}

/// People delete the index together with a lock that is in their way. The next
/// refresh makes it anew, and moves the checkout as ever.
#[test]
fn a_checkout_whose_index_is_gone_follows_others_all_the_same() {
    let sc = Scenario::new(Options::default());
    let theirs: &[u8] = b"theirs\n";
    sc.push_other(
        &[("doc.md", Some(theirs)), ("new.md", Some(theirs))],
        "theirs",
    );
    fs::remove_file(sc.ws.join(".instafy/.git/index")).unwrap();
    sc.write("README.md", b"edited\n");
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    assert_eq!(sc.disk("doc.md").as_deref(), Some("theirs\n"));
    assert_eq!(sc.disk("new.md").as_deref(), Some("theirs\n"));
    assert_eq!(sc.status(), " M README.md");
}

/// What the agent staged beside the files that a refresh moves stays in the
/// folder, and is staged no more.
#[test]
fn a_move_of_the_checkout_unstages_what_was_staged() {
    let sc = Scenario::new(Options::default());
    sc.push_other(&[("doc.md", Some(b"theirs\n"))], "theirs");
    sc.write("README.md", b"edited\n");
    sc.write("mine.md", b"mine\n");
    ig(&sc.ws, &["add", "README.md", "mine.md"]);
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    assert_eq!(ig(&sc.ws, &["diff", "--cached", "--name-only"]), "");
    assert_eq!(sc.disk("README.md").as_deref(), Some("edited\n"));
    assert_eq!(sc.disk("mine.md").as_deref(), Some("mine\n"));
}

/// An Undo of a version and a restore of unsaved work go through when a file
/// that they change has other times and the same bytes. No `status` of the
/// server's takes the lock on the index to note the new times there, so both
/// refresh the index before they change the folder.
#[cfg(unix)]
#[test]
fn a_file_with_other_times_and_the_same_bytes_stops_no_undo_and_no_restore() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nadded\n");
    let commit = sc.publish_paths(&["README.md"]).rev.unwrap();
    touch(&sc.ws.join("README.md"));
    let reverted = revert_commit(&sc.ctx(true), &commit, None, None).unwrap();
    assert_eq!(reverted.git_sync_status, SyncStatus::Published);
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));

    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let unsaved: &[u8] = b"alpha\nbeta\ngamma\ndelta\nunsaved\n";
    push_to_ref(
        &sc,
        &[("doc.md", Some(unsaved))],
        &[],
        "Unsaved edits",
        &reference,
    );
    touch(&sc.ws.join("doc.md"));
    let restored = crate::publish::restore(
        &sc.ctx(true),
        crate::publish::RestoreRequest {
            reference,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(restored.committed, "{restored:?}");
    assert_eq!(fs::read(sc.ws.join("doc.md")).unwrap(), unsaved);
    assert_eq!(sc.remote_file("doc.md").unwrap().as_bytes(), unsaved);
    assert_eq!(sc.status(), "");
}

/// No git of the server's takes the lock on a checkout's own index: in a first
/// checkout, a save, a refresh that moves the checkout, an Undo of a version,
/// a restore of unsaved work, a local commit, a diff and a discard, every
/// command that writes the index runs on a copy of it or on a temporary index,
/// and every git is told to take no lock only to refresh an index.
#[cfg(unix)]
#[test]
fn no_git_of_the_servers_takes_the_lock_on_the_checkouts_index() {
    let records = tempfile::tempdir().unwrap();
    let log = records.path().join("log");
    let recording = GitWrapper::install(
        records.path(),
        &format!(
            "printf '%s|%s|%s\\n' \"$GIT_INDEX_FILE\" \"$GIT_OPTIONAL_LOCKS\" \"$*\" >> '{}'",
            log.display()
        ),
    );
    // A first checkout.
    let sc = Scenario::new(Options::default());
    // A save.
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nadded\n");
    sc.write("new.md", b"new\n");
    let saved = sc.publish(Selection::AllDirty).rev.unwrap();
    // Someone else saves: a refresh moves the checkout, and so does a start.
    sc.push_other(&[("logo.bin", Some(b"theirs"))], "theirs");
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    sc.push_other(&[("logo.bin", Some(b"theirs again"))], "theirs again");
    ensure_git_checkout(&sc.config, None).unwrap();
    assert_eq!(sc.disk("logo.bin").as_deref(), Some("theirs again"));
    // An Undo of a version, and a restore of unsaved work.
    revert_commit(&sc.ctx(true), &saved, None, None).unwrap();
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let unsaved: &[u8] = b"alpha\nbeta\ngamma\ndelta\nunsaved\n";
    push_to_ref(
        &sc,
        &[("doc.md", Some(unsaved))],
        &[],
        "Unsaved edits",
        &reference,
    );
    let restore = crate::publish::RestoreRequest {
        reference,
        ..Default::default()
    };
    assert!(
        crate::publish::restore(&sc.ctx(true), restore)
            .unwrap()
            .committed
    );
    // A local commit of files that were applied, a look at an edit, and a
    // discard of it.
    sc.write("applied.md", b"applied\n");
    fs::remove_file(sc.ws.join("logo.bin")).unwrap();
    let (applied, deleted) = (["applied.md".to_string()], ["logo.bin".to_string()]);
    crate::git::commit_apply_locally(&sc.ws, &applied, &deleted, "an apply").unwrap();
    sc.write("doc.md", b"an edit\n");
    crate::git::list_dirty_files(&sc.ws, None).unwrap();
    crate::git::diff_for_path(&sc.ws, "doc.md", None).unwrap();
    crate::git::revert_paths(&sc.ws, &["doc.md".to_string()]).unwrap();
    assert_eq!(fs::read(sc.ws.join("doc.md")).unwrap(), unsaved);
    drop(recording);

    let writers = [
        "add",
        "rm",
        "mv",
        "reset",
        "checkout",
        "switch",
        "restore",
        "read-tree",
        "update-index",
        "commit",
        "merge",
        "write-tree",
        "apply",
        "stash",
        "pull",
    ];
    let mut commands = std::collections::BTreeSet::new();
    let mut on_a_copy = std::collections::BTreeSet::new();
    let log = fs::read_to_string(&log).unwrap();
    for line in log.lines() {
        let mut fields = line.splitn(3, '|');
        let (index, locks) = (fields.next().unwrap(), fields.next().unwrap());
        assert_eq!(locks, "0", "{line}");
        assert!(line.contains(" -c diff.autoRefreshIndex=false "), "{line}");
        let mut words = fields.next().unwrap().split(' ').peekable();
        // The options before the command each take one value.
        while words.peek().is_some_and(|word| word.starts_with('-')) {
            words.nth(1);
        }
        let command = words.next().unwrap_or_default();
        commands.insert(command);
        if writers.contains(&command) {
            assert!(
                !index.is_empty() && !index.ends_with("/.instafy/.git/index"),
                "it writes the checkout's own index: {line}"
            );
            // Only a command on the checkout's own index gets this setting.
            if line.contains(" -c gc.auto=0 ") {
                assert!(index.ends_with("/.instafy/.git/index.lock/index"), "{line}");
                on_a_copy.insert(command);
            }
        }
    }
    assert!(commands.contains("status") && commands.contains("diff"));
    let seen: Vec<&str> = on_a_copy.into_iter().collect();
    assert_eq!(
        seen,
        [
            "add",
            "checkout",
            "commit",
            "read-tree",
            "reset",
            "rm",
            "update-index",
        ],
        "{log}"
    );
}

/// Paths that go in by name are stored as `git add` stores them where they are:
/// which files can be run, links, and the line endings that the attributes ask
/// for, of a folder above too and where those are ignored and in no save.
/// `* text=auto` leaves `\r\n` where it is saved.
#[cfg(unix)]
#[test]
fn a_save_by_name_stores_files_as_git_add_does() {
    use std::os::unix::fs::PermissionsExt as _;
    for file_mode in ["true", "false"] {
        let sc = Scenario::new(Options {
            seed: vec![
                ("old/.gitattributes", b"*.txt text\n".to_vec()),
                ("private/a.txt", b"a\n".to_vec()),
                ("run.bat", b"one\r\n".to_vec()),
                ("run.sh", b"one\n".to_vec()),
            ],
            ..Options::default()
        });
        ig(&sc.ws, &["config", "core.fileMode", file_mode]);
        sc.write(".gitattributes", b"* text=auto\n");
        sc.write(".gitignore", b"/.gitattributes\nprivate/\n");
        sc.write("docs/.gitattributes", b"*.txt text\n*.bin -text\n");
        sc.write("private/.gitattributes", b"*.txt -text\n");
        for path in [
            "docs/a.txt",
            "docs/b.bin",
            "docs/in/c.txt",
            "new.txt",
            "old/d.txt",
            "private/a.txt",
            "run.bat",
        ] {
            sc.write(path, b"one\r\ntwo\r\n");
        }
        for path in ["new.sh", "run.sh"] {
            sc.write(path, b"two\n");
        }
        for path in ["new.sh", "run.sh"] {
            fs::set_permissions(sc.ws.join(path), fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::os::unix::fs::symlink("../nowhere", sc.ws.join("docs/link")).unwrap();
        // More than have a copy at a time.
        for number in 0..300 {
            sc.write(
                &format!("many/{number}.md"),
                format!("{number}\n").as_bytes(),
            );
        }
        // All that is saved goes in where it is, only this once.
        let index = sc.root.join("index");
        let stored = |args: &[&str]| {
            let args = [&["--git-dir", ".instafy/.git", "--work-tree", "."], args].concat();
            let mut command = crate::test_support::plain_git();
            let output = command
                .current_dir(&sc.ws)
                .env("GIT_INDEX_FILE", &index)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap().trim().to_string()
        };
        stored(&["read-tree", "HEAD"]);
        let rules = [":!.gitattributes", ":!private/.gitattributes"];
        stored(&[&["add", "-f", ".", ":!.instafy"], &rules[..]].concat());
        let expected = stored(&["write-tree"]);
        let report = sc.publish(Selection::AllDirty);
        assert!(report.rejected_paths.is_empty(), "{report:?}");
        assert_eq!(
            git_in(&sc.remote, &["rev-parse", "main^{tree}"]),
            expected,
            "{file_mode}"
        );
        for path in ["private/a.txt", "run.bat"] {
            assert_eq!(sc.remote_file(path).as_deref(), Some("one\r\ntwo\r\n"));
        }
        for path in ["docs/in/c.txt", "new.txt"] {
            assert_eq!(sc.remote_file(path).as_deref(), Some("one\ntwo\n"));
        }
        assert_eq!(sc.status(), "", "{file_mode}");
    }
}

/// A folder where git refuses the list of what changed, so that a save takes
/// each path by its own name: a saved file in a folder that `.gitignore` names
/// now changed. `seed` is saved too.
fn refused_list(mut seed: Vec<(&'static str, Vec<u8>)>, desktop: bool) -> Scenario {
    seed.push(("cache/x.pyc", b"1\n".to_vec()));
    let sc = Scenario::new(Options {
        seed,
        desktop,
        ..Options::default()
    });
    sc.write(".gitignore", b"/cache/\n");
    sc.write("cache/x.pyc", b"2\n");
    sc
}

/// On a disk that ignores case, a new file in a folder renamed by case only is
/// saved by name under the folder's saved name, as when git takes the list.
/// Where the disk tells case apart there is nothing to check.
#[test]
fn a_new_file_in_a_folder_renamed_by_case_only_is_saved_by_name() {
    let sc = refused_list(vec![("Docs/a.md", b"a\n".to_vec())], true);
    if !sc.ws.join("DOCS/a.md").exists() {
        return;
    }
    fs::rename(sc.ws.join("Docs"), sc.ws.join("docs-now")).unwrap();
    fs::rename(sc.ws.join("docs-now"), sc.ws.join("docs")).unwrap();
    sc.write("docs/a.md", b"edit\n");
    sc.write("docs/new.md", b"new\n");
    let report = sc.publish(Selection::AllDirty);
    assert!(report.rejected_paths.is_empty(), "{report:?}");
    let saved = git_in(
        &sc.remote,
        &["ls-tree", "-r", "--name-only", "main", "Docs", "docs"],
    );
    assert_eq!(saved, "Docs/a.md\nDocs/new.md");
    assert_eq!(sc.remote_file("Docs/a.md").as_deref(), Some("edit\n"));
    assert_eq!(sc.remote_file("Docs/new.md").as_deref(), Some("new\n"));
}

/// A file that changed while each of its copies was made is saved as last
/// copied: what it held when that copy began, nothing added since. A stop
/// counts it as left out, so it writes no marker. A file that changed once is
/// copied again, and counts.
#[test]
fn a_file_that_changes_while_each_copy_is_made_is_left_out_of_a_stop() {
    use std::io::Write as _;
    let cases = [
        (1, "0123456789+", Vec::new()),
        (usize::MAX, "0123456789++", vec!["data/app.db"]),
    ];
    for (changes, copied, left_out) in cases {
        let sc = refused_list(Vec::new(), false);
        sc.write("data/app.db", b"0123456789");
        let db = sc.ws.join("data/app.db");
        let mut left = changes;
        let _writes = crate::test_support::change_while_copying(move |copy| {
            if copy.ends_with("data/app.db") && left > 0 {
                left -= 1;
                let mut file = fs::OpenOptions::new().append(true).open(&db).unwrap();
                file.write_all(b"+").unwrap();
            }
        });
        let stopped = flush(&sc.ctx(true), false).expect("a stop");
        assert_eq!(stopped.left_out, left_out, "{stopped:?}");
        let rev = &stopped.recovery_refs[0].reference;
        let saved = git_output(&sc.remote, &["show", &format!("{rev}:data/app.db")], None);
        assert_eq!(String::from_utf8_lossy(&saved.stdout), copied, "{changes}");
    }
}

/// A file whose path fits the folder but not the copies, which add their own
/// folder to it, keeps its saved version and is reported, and the rest is
/// saved. A stop counts it as left out.
#[test]
fn a_path_too_long_for_the_copies_is_left_out_of_a_save_by_name() {
    let sc = refused_list(Vec::new(), false);
    // 16 bytes short of the longest path the system takes, with its last byte.
    let longest = if cfg!(target_os = "macos") {
        1024
    } else {
        4096
    };
    let length = longest - 16 - sc.ws.as_os_str().len() - 1;
    let mut name = String::new();
    while name.len() + 101 < length {
        name.push_str(&"d".repeat(100));
        name.push('/');
    }
    name.push_str(&"f".repeat(length - name.len()));
    sc.write(&name, b"long\n");
    sc.write("short.md", b"short\n");
    let report = sc.publish(Selection::AllDirty);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    let rejected: Vec<_> = report
        .rejected_paths
        .iter()
        .map(|entry| (entry.path.as_str(), entry.reason, entry.kept_saved_version))
        .collect();
    assert_eq!(
        rejected,
        [(name.as_str(), RejectReason::Unsupported, false)]
    );
    assert!(sc.remote_file(&name).is_none());
    assert_eq!(sc.remote_file("short.md").as_deref(), Some("short\n"));
    assert_eq!(sc.remote_file("cache/x.pyc").as_deref(), Some("2\n"));
    sc.write("cache/x.pyc", b"3\n");
    let stopped = flush(&sc.ctx(true), false).expect("a stop");
    assert_eq!(stopped.left_out, [name]);
}

/// A save by name makes its copies a limited number at a time, each lot in a
/// folder of its own, so that a big save needs no room for all of its files
/// once more.
#[cfg(unix)]
#[test]
fn a_save_by_name_copies_a_limited_number_of_files_at_a_time() {
    let sc = refused_list(Vec::new(), false);
    let count = crate::git::FILES_COPIED_AT_ONCE;
    for number in 0..count {
        sc.write(
            &format!("many/{number}.md"),
            format!("{number}\n").as_bytes(),
        );
    }
    let log = sc.root.join("copies.log");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in *\" add --force \"*) pwd -P >> '{}';; esac",
            log.display()
        ),
    );
    let report = sc.publish(Selection::AllDirty);
    assert!(report.rejected_paths.is_empty(), "{report:?}");
    let saved = git_in(
        &sc.remote,
        &["ls-tree", "-r", "--name-only", "main", "many"],
    );
    assert_eq!(saved.lines().count(), count);
    let folders = fs::read_to_string(&log).unwrap();
    let folders: Vec<&str> = folders.lines().collect();
    assert_eq!(folders.len(), 2, "{folders:?}");
    assert_ne!(folders[0], folders[1]);
    assert!(
        folders
            .iter()
            .all(|folder| folder.contains("instafy-copies-")),
        "{folders:?}"
    );
}

/// A save by name stores a file as one that can be run when its owner may run
/// it, as git does, and not when only its group may.
#[cfg(unix)]
#[test]
fn a_save_by_name_takes_a_file_as_runnable_when_its_owner_may_run_it() {
    use std::os::unix::fs::PermissionsExt as _;
    let sc = refused_list(Vec::new(), false);
    for (path, mode) in [("group.sh", 0o654), ("owner.sh", 0o744)] {
        sc.write(path, b"echo\n");
        fs::set_permissions(sc.ws.join(path), fs::Permissions::from_mode(mode)).unwrap();
    }
    let report = sc.publish(Selection::AllDirty);
    assert!(report.rejected_paths.is_empty(), "{report:?}");
    let listed = git_in(&sc.remote, &["ls-tree", "main", "group.sh", "owner.sh"]);
    let modes: Vec<&str> = listed
        .lines()
        .filter_map(|line| line.split(' ').next())
        .collect();
    assert_eq!(modes, ["100644", "100755"], "{listed}");
}

/// An edit that is made while a refresh compares the folder with `main` stays
/// one, and the checkout follows `main`.
#[cfg(unix)]
#[test]
fn a_refresh_keeps_an_edit_that_is_made_while_it_compares() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"the same edit\n");
    sc.push_other(&[("doc.md", Some(b"the same edit\n"))], "both");
    let wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in *\" --index-info \"*) echo newer >> '{}';; esac",
            sc.ws.join("doc.md").display()
        ),
    );
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    drop(wrapper);
    assert!(report.checkout_moved, "{report:?}");
    assert_eq!(sc.head(), sc.main());
    assert_eq!(sc.disk("doc.md").as_deref(), Some("the same edit\nnewer\n"));
    assert_eq!(sc.status(), " M doc.md");
}

/// Beside a path git refuses, names it would read as patterns are saved as any
/// other, and so is the rest of a folder that holds a submodule in the index
/// where `main` has its files: those keep their saved version.
#[cfg(unix)]
#[test]
fn a_name_like_a_pattern_or_a_submodule_to_be_stops_no_save() {
    for by_name in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            seed: vec![
                ("docs/x.md", b"x\n".to_vec()),
                ("private/a.md", b"a\n".to_vec()),
            ],
            ..Options::default()
        });
        sc.write(".gitignore", b"private/\n/plan.md\n");
        sc.write("private/a.md", b"a, edited\n");
        sc.write(":plan.md", b"plan\n");
        sc.write(":(draft) plan.md", b"a draft\n");
        let commit = format!("160000,{},docs", sc.main());
        ig(&sc.ws, &["rm", "-q", "--cached", "docs/x.md"]);
        ig(&sc.ws, &["update-index", "--add", "--cacheinfo", &commit]);
        let expected = [
            "A .gitignore",
            "A :(draft) plan.md",
            "A :plan.md",
            "M private/a.md",
        ];
        assert_kept_and_saved(&sc, by_name, &expected, &format!("by_name={by_name}"));
        assert_eq!(sc.status(), "A  docs\nD  docs/x.md");
    }
}

/// A folder that follows `main`, which has a submodule `lib`.
fn with_a_submodule() -> Scenario {
    let sc = Scenario::new(Options::default());
    let entry = format!("160000,{},lib", sc.main());
    ig(&sc.ws, &["update-index", "--add", "--cacheinfo", &entry]);
    let author = ["-c", "user.name=A", "-c", "user.email=a@instafy.dev"];
    let commit = ["commit", "-q", "-m", "a submodule"];
    ig(&sc.ws, &[&author[..], &commit[..]].concat());
    ig(&sc.ws, &["push", "-q", "origin", "HEAD:main"]);
    ig(&sc.ws, &["fetch", "-q", "origin"]);
    sc
}

/// Files in the folder of a submodule that was taken out of the index are saved
/// in its place: git does not list the submodule, and refuses the files as its.
/// One that is saved by its name brings in no other, also while the folder
/// still has a repository of its own, in it or elsewhere.
#[test]
fn files_that_took_a_submodules_place_are_saved() {
    let expected = ["M README.md", "D lib", "A lib/x.md"];
    for by_name in [false, true] {
        let sc = with_a_submodule();
        ig(&sc.ws, &["rm", "-q", "--cached", "lib"]);
        sc.write("lib/x.md", b"one\n");
        sc.write("README.md", b"edited\n");
        assert_kept_and_saved(&sc, by_name, &expected, &format!("by_name={by_name}"));
        assert_eq!(sc.status(), "");
    }

    for elsewhere in [false, true] {
        let sc = with_a_submodule();
        ig(&sc.ws, &["rm", "-q", "--cached", "lib"]);
        for path in ["README.md", "lib/x.md", "lib/y.md"] {
            sc.write(path, b"one\n");
        }
        let lib = sc.ws.join("lib");
        let git_dir = sc.root.join("lib.git");
        let mut init = vec!["init", "-q", "-b", "main"];
        if elsewhere {
            init.extend(["--separate-git-dir", git_dir.to_str().unwrap()]);
        }
        git_in(&lib, &init);
        configure_identity(&lib, "Fixture");
        git_in(&lib, &["commit", "-q", "--allow-empty", "-m", "one"]);
        let before = sc.main();
        let report = sc.publish_paths(&["README.md", "lib/x.md"]);
        assert!(report.rejected_paths.is_empty(), "{report:?}");
        assert_eq!(changes(&sc, &before, "main"), expected);
    }
}

/// A submodule that both sides moved to the same commit is no edit, as a file
/// that both changed the same way is none: the checkout follows `main`.
#[test]
fn a_refresh_follows_main_where_both_sides_moved_a_submodule() {
    let sc = with_a_submodule();
    let lib = sc.ws.join("lib");
    fs::create_dir_all(&lib).unwrap();
    git_in(&lib, &["init", "-q", "-b", "main"]);
    configure_identity(&lib, "Fixture");
    git_in(&lib, &["commit", "-q", "--allow-empty", "-m", "one"]);
    let moved = format!("160000,{},lib", git_in(&lib, &["rev-parse", "HEAD"]));
    git_in(&sc.other, &["pull", "-q", "--ff-only", "origin", "main"]);
    git_in(&sc.other, &["update-index", "--cacheinfo", &moved]);
    sc.write("doc.md", b"the same edit\n");
    sc.push_other(&[("doc.md", Some(b"the same edit\n"))], "both");
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    assert!(report.checkout_moved, "{report:?}");
    assert_eq!((sc.head(), sc.status()), (sc.main(), String::new()));
}

/// Attributes deleted in a save no longer apply to it, also when git refuses
/// its list: here they would have stored `\n` for the file's `\r\n`.
#[test]
fn attributes_that_are_gone_apply_to_no_file_of_the_save() {
    let sc = Scenario::new(Options {
        seed: vec![
            (".gitattributes", b"* text=auto\n".to_vec()),
            ("private/a.md", b"a\n".to_vec()),
            ("run.bat", b"one\n".to_vec()),
        ],
        ..Options::default()
    });
    fs::remove_file(sc.ws.join(".gitattributes")).unwrap();
    sc.write(".gitignore", b"private/\n");
    sc.write("private/a.md", b"a, edited\n");
    sc.write("run.bat", b"two\r\n");
    let expected = [
        "D .gitattributes",
        "A .gitignore",
        "M private/a.md",
        "M run.bat",
    ];
    assert_kept_and_saved(&sc, false, &expected, "a save");
    assert_eq!(sc.remote_file("run.bat").as_deref(), Some("two\r\n"));
}

/// A file whose name an ignored folder took is gone, and its removal is saved,
/// also in a folder that is ignored itself, and in a save of everything when
/// `git rm` took it out of the index first. One that was only ever staged
/// leaves nothing to save, and does not stop the rest.
#[test]
fn a_file_replaced_by_an_ignored_folder_is_saved_as_removed() {
    for by_name in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            seed: ["cache", "private/old", "venv"]
                .map(|path| (path, b"a file\n".to_vec()))
                .to_vec(),
            ..Options::default()
        });
        sc.write(".gitignore", b"/cache/\n/made/\n/private/\n/venv/\n");
        sc.write("made", b"a file\n");
        ig(&sc.ws, &["add", "made"]);
        if !by_name {
            ig(&sc.ws, &["rm", "-q", "venv"]);
        }
        let ignored = ["cache/x", "made/x", "private/old/x", "venv/x"];
        for path in ignored {
            let _ = fs::remove_file(sc.ws.join(path.trim_end_matches("/x")));
            sc.write(path, b"ignored\n");
        }
        sc.write("README.md", b"edited\n");
        let expected = [
            "A .gitignore",
            "M README.md",
            "D cache",
            "D private/old",
            "D venv",
        ];
        assert_kept_and_saved(&sc, by_name, &expected, &format!("by_name={by_name}"));
        assert_eq!(sc.status(), "AD made");
        for path in ignored {
            assert_eq!(sc.disk(path).as_deref(), Some("ignored\n"));
        }
    }
}

/// What git cannot store is reported and keeps its saved version, and the
/// rest is saved: a pipe where a tracked file was, and files nobody may read,
/// one of them in a folder that took a tracked file's name, and one that took a
/// folder's. So is a tracked file that was staged before its folder was locked;
/// a new one there is skipped.
#[cfg(unix)]
#[test]
fn a_path_git_cannot_store_is_reported_and_the_rest_is_saved() {
    use std::os::unix::fs::PermissionsExt as _;
    for by_name in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            seed: ["data", "locked.md", "pipe.md", "shelf/x", "shut/saved.md"]
                .map(|path| (path, b"one\n".to_vec()))
                .to_vec(),
            ..Options::default()
        });
        sc.write("README.md", b"edited\n");
        fs::remove_file(sc.ws.join("data")).unwrap();
        sc.write("data/x", b"two\n");
        fs::remove_dir_all(sc.ws.join("shelf")).unwrap();
        fs::remove_file(sc.ws.join("pipe.md")).unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(sc.ws.join("pipe.md"))
            .status()
            .expect("mkfifo is available on Unix");
        assert!(made.success());
        sc.write("shut/saved.md", b"two\n");
        ig(&sc.ws, &["add", "shut/saved.md"]);
        sc.write("shut/new.md", b"two\n");
        let shut = |mode: u32| {
            fs::set_permissions(sc.ws.join("shut"), fs::Permissions::from_mode(mode)).unwrap();
        };
        shut(0o600);
        for path in ["data/locked", "locked.md", "new.md", "shelf"] {
            sc.write(path, b"two\n");
            fs::set_permissions(sc.ws.join(path), fs::Permissions::from_mode(0)).unwrap();
        }
        // Root may read any file, so there only the pipe is left out.
        let mut left_out = vec![
            "data/locked",
            "locked.md",
            "new.md",
            "pipe.md",
            "shelf",
            "shut/saved.md",
        ];
        left_out.retain(|path| *path == "pipe.md" || fs::File::open(sc.ws.join(path)).is_err());

        let before = sc.main();
        let stopped = flush(&sc.ctx(true), by_name).expect("a stop");
        let kept = changes(&sc, &before, &stopped.recovery_refs[0].reference);
        let report = if by_name {
            sc.publish_paths(&[
                "README.md",
                "data",
                "data/locked",
                "data/x",
                "locked.md",
                "new.md",
                "pipe.md",
                "shelf",
                "shut",
            ])
        } else {
            sc.publish(Selection::AllDirty)
        };
        shut(0o700);
        assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
        for saved in [kept, changes(&sc, &before, "main")] {
            for line in ["M README.md", "D data", "A data/x", "D shelf/x"] {
                assert!(saved.iter().any(|found| found == line), "{saved:?}");
            }
            assert!(
                !saved.iter().any(|line| left_out.contains(&&line[2..])),
                "{saved:?}"
            );
        }
        let mut rejected = report.rejected_paths.clone();
        rejected.sort_by(|left, right| left.path.cmp(&right.path));
        let reported: Vec<_> = rejected.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(reported, left_out, "{report:?}");
        for entry in &rejected {
            assert_eq!(entry.reason, RejectReason::Unsupported, "{report:?}");
            let new = ["data/locked", "new.md", "shelf"].contains(&entry.path.as_str());
            assert_eq!(entry.kept_saved_version, !new, "{report:?}");
        }

        // When `main` changes one of them, the checkout stays where it is. A
        // save that landed says so all the same, and a refresh does not fail.
        sc.push_other(&[("pipe.md", Some(b"three\n"))], "the same path");
        sc.write("README.md", b"edited again\n");
        let report = sc.publish_paths(&["README.md"]);
        assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
        assert!(!report.checkout_moved, "{report:?}");
        assert!(sc.remote_file("README.md").as_deref() == Some("edited again\n"));
        let report = refresh(&sc.ctx(true)).expect("a refresh");
        assert!(!report.checkout_moved, "{report:?}");
    }
}

/// Git takes what a `.gitignore` names for new files while it cannot read that,
/// so a save of everything fails until it can, and so does a stop, also where a
/// nested repository has it.
#[cfg(unix)]
#[test]
fn a_save_of_everything_fails_while_git_cannot_read_a_gitignore() {
    use std::os::unix::fs::PermissionsExt as _;
    for folder in ["", "web/"] {
        let sc = Scenario::new(Options {
            hook: true,
            ..Options::default()
        });
        let rules = format!("{folder}.gitignore");
        sc.write(&rules, b"account.json\n");
        sc.write(&format!("{folder}account.json"), b"for this folder only\n");
        if folder.is_empty() {
            sc.publish(Selection::AllDirty);
        } else {
            git_in(&sc.ws.join(folder), &["init", "-q", "-b", "main"]);
        }
        sc.write("README.md", b"edited\n");
        let rules = sc.ws.join(rules);
        let mode = |mode: u32| {
            fs::set_permissions(&rules, fs::Permissions::from_mode(mode)).unwrap();
        };
        mode(0);
        if fs::File::open(&rules).is_ok() {
            return; // Root may read any file.
        }
        let before = sc.main();
        let refused = flush(&sc.ctx(true), false).expect_err("a stop");
        assert!(format!("{refused:#}").contains(".gitignore cannot be read"));
        sc.try_publish(Selection::AllDirty).expect_err("a save");
        assert_eq!(sc.main(), before);
        assert!(!sc.anywhere_on_remote("for this folder only"));

        mode(0o644);
        sc.publish(Selection::AllDirty);
        assert_eq!(sc.remote_file("README.md").as_deref(), Some("edited\n"));
        assert!(!sc.anywhere_on_remote("for this folder only"));
    }
}

/// A nested repository with something in it that git does not take, here one
/// more repository without a commit, is saved without it, and it is reported.
/// The next save takes it. What is ignored there is in neither, and an ignored
/// one that took a file's name (`tool`) is only that file's removal. Policy
/// comes first there too: build output stays out quietly, and a secret file is
/// reported as one, also when it cannot be read.
#[cfg(unix)]
#[test]
fn a_nested_repository_git_takes_only_in_part_does_not_stop_the_rest() {
    use std::os::unix::fs::PermissionsExt as _;
    let sc = Scenario::new(Options {
        hook: true,
        seed: ["tool", "web"]
            .map(|path| (path, b"a file\n".to_vec()))
            .to_vec(),
        ..Options::default()
    });
    for path in ["tool", "web"] {
        fs::remove_file(sc.ws.join(path)).unwrap();
    }
    let built = ["web/dist", "web/tmp/fixture"];
    for folder in ["tool", "web", "web/deps/inner"].iter().chain(&built) {
        sc.write(&format!("{folder}/x"), b"one\n");
        git_in(&sc.ws.join(folder), &["init", "-q", "-b", "main"]);
    }
    sc.write(".gitignore", b"/tool/\n.env\n");
    sc.write("web/.env", b"KEY=1\n");
    sc.write("web/server.key", b"KEY\n");
    let key = sc.ws.join("web/server.key");
    fs::set_permissions(&key, fs::Permissions::from_mode(0o000)).unwrap();
    let before = sc.main();
    let report = sc.publish(Selection::AllDirty);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(
        changes(&sc, &before, "main"),
        ["A .gitignore", "D tool", "D web", "A web/x"]
    );
    let mut left: Vec<_> = report
        .rejected_paths
        .iter()
        .map(|left| (left.path.as_str(), left.reason, left.kept_saved_version))
        .collect();
    left.sort_by_key(|(path, ..)| *path);
    assert_eq!(
        left,
        [
            ("web/deps/inner", RejectReason::Unsupported, false),
            ("web/server.key", RejectReason::Secret, false)
        ]
    );

    for path in built {
        fs::remove_dir_all(sc.ws.join(path)).unwrap();
    }
    fs::remove_file(key).unwrap();
    let before = sc.main();
    let report = sc.publish(Selection::AllDirty);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    assert_eq!(changes(&sc, &before, "main"), ["A web/deps/inner/x"]);
    for folder in ["tool", "web", "web/deps/inner"] {
        assert!(sc.ws.join(folder).join(".git/HEAD").is_file(), "{folder}");
    }
}

/// A file whose name is not valid UTF-8 has no name here, and would be taken for
/// one that is gone. So the list that a new nested repository goes in by is an
/// error then, and the repository stays out. The name is in git's index alone:
/// not every disk takes one.
#[test]
fn a_nested_repositorys_files_are_not_listed_without_one_of_them() {
    let sc = Scenario::new(Options::default());
    let blob = crate::workspace_git::blob_oid(b"");
    let entries = |name: &[u8]| [format!("100644 {blob}\t").as_bytes(), name, b"\0"].concat();
    let index = sc.ws.join(".instafy/.git/index");
    let git = crate::workspace_git::WorkspaceGit::new(&sc.ws, None);
    let listed = |name: &[u8]| {
        let args = [
            "--git-dir=.instafy/.git",
            "--work-tree=.",
            "update-index",
            "-z",
            "--index-info",
        ];
        let added = git_output(&sc.ws, &args, Some(&entries(name)));
        assert!(added.status.success(), "{added:?}");
        crate::git::changed_in(&git, &index, &["web".to_string()])
    };
    assert_eq!(listed(b"web/caf\xc3\xa9.txt").unwrap(), ["web/café.txt"]);
    let error = format!("{:#}", listed(b"web/caf\xe9.txt").unwrap_err());
    assert!(error.contains("not valid UTF-8"), "{error}");
}

/// A file that git itself refuses, for its name or because its bytes do not fit
/// its encoding, keeps a new nested repository out as a whole. That is reported
/// by its folder, and the rest is saved, also the next time.
#[test]
fn a_nested_repository_with_a_file_git_refuses_stays_out() {
    for refused in ["web/git~1", "web/notes.txt"] {
        let sc = Scenario::new(Options {
            hook: true,
            ..Options::default()
        });
        let rules = b"*.txt working-tree-encoding=UTF-16\n";
        sc.write("web/.gitattributes", rules);
        sc.write("web/app.ts", b"one\n");
        sc.write(refused, b"not UTF-16");
        git_in(&sc.ws.join("web"), &["init", "-q", "-b", "main"]);
        for text in ["edited\n", "edited again\n"] {
            sc.write("README.md", text.as_bytes());
            let before = sc.main();
            let report = sc.publish(Selection::AllDirty);
            assert_eq!(changes(&sc, &before, "main"), ["M README.md"], "{refused}");
            let [left] = report.rejected_paths.as_slice() else {
                panic!("{refused}: {report:?}");
            };
            assert_eq!(
                (left.path.as_str(), left.reason, left.kept_saved_version),
                ("web", RejectReason::Unsupported, false)
            );
        }

        fs::remove_file(sc.ws.join(refused)).unwrap();
        let before = sc.main();
        let report = sc.publish(Selection::AllDirty);
        assert!(report.rejected_paths.is_empty(), "{refused}: {report:?}");
        assert_eq!(
            changes(&sc, &before, "main"),
            ["A web/.gitattributes", "A web/app.ts"]
        );
    }
}

/// A file in an ignored folder that `git rm --cached` took out of the index is
/// ignored as a new one is, though `main` holds it: what it holds now is not
/// published, and the rest is. So it is in a nested repository.
#[test]
fn a_file_taken_out_of_the_index_in_an_ignored_folder_is_not_published() {
    for by_name in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            seed: ["private/a.md", "web/app.ts", "web/out/a.md"]
                .map(|path| (path, b"one\n".to_vec()))
                .to_vec(),
            ..Options::default()
        });
        sc.write(".gitignore", b"private/\n");
        ig(&sc.ws, &["rm", "-q", "-r", "--cached", "private", "web"]);
        sc.write("web/.gitignore", b"out/\n");
        git_in(&sc.ws.join("web"), &["init", "-q", "-b", "main"]);
        for path in ["private/a.md", "web/out/a.md"] {
            sc.write(path, b"for this folder only\n");
        }
        sc.write("README.md", b"edited\n");
        let before = sc.main();
        let report = if by_name {
            sc.publish_paths(&[".gitignore", "README.md", "private", "web"])
        } else {
            sc.publish(Selection::AllDirty)
        };
        assert_eq!(
            changes(&sc, &before, "main"),
            ["A .gitignore", "M README.md", "A web/.gitignore"],
            "{report:?}"
        );
        let reported: Vec<_> = report
            .rejected_paths
            .iter()
            .map(|entry| (entry.path.as_str(), entry.reason))
            .collect();
        let ignored = vec![("private", RejectReason::Ignored)];
        assert_eq!(reported, if by_name { ignored } else { vec![] });
        assert!(!sc.anywhere_on_remote("for this folder only"));
        assert_eq!(
            sc.disk("private/a.md").as_deref(),
            Some("for this folder only\n")
        );
    }
}

/// What keeps the checkout behind `main`, as the log names it.
fn held_back_by(sc: &Scenario) -> Option<String> {
    let ctx = sc.ctx(true);
    let publisher = crate::publish::Publisher::new(&ctx, Duration::ZERO);
    let (from, to) = (sc.head(), sc.main());
    let changed = crate::tree_merge::changed_paths(&publisher.git, &from, &to).unwrap();
    publisher.in_the_way(&from, &to, &changed).unwrap()
}

/// A saved file became a folder with a new file in it, and `main` deleted the
/// saved one or has a folder there too. A refresh never deletes the new file,
/// also when the agent staged it or it is ignored: the checkout stays where it
/// is until the next save.
#[test]
fn a_refresh_keeps_the_new_files_of_a_folder_that_took_a_files_place() {
    let deleted = [("notes", None)];
    let a_folder_too = [("notes", None), ("notes/theirs.md", Some(&b"theirs\n"[..]))];
    for theirs in [&deleted[..], &a_folder_too[..]] {
        for mine in ["new", "staged", "ignored"] {
            let sc = Scenario::new(Options {
                seed: vec![("notes", b"one\n".to_vec())],
                ..Options::default()
            });
            fs::remove_file(sc.ws.join("notes")).unwrap();
            sc.write("notes/mine.md", b"for this folder only\n");
            match mine {
                "staged" => drop(ig(&sc.ws, &["add", "-A"])),
                "ignored" => sc.write(".gitignore", b"mine.md\n"),
                _ => {}
            }
            sc.push_other(theirs, "the same file");
            let disk = || sc.disk("notes/mine.md");
            let report = refresh(&sc.ctx(true)).expect("a refresh");
            assert!(!report.checkout_moved, "{mine}: {report:?}");
            assert_eq!(held_back_by(&sc).as_deref(), Some("notes"), "{mine}");
            assert_eq!(disk().as_deref(), Some("for this folder only\n"), "{mine}");

            let saved = sc.publish(Selection::AllDirty);
            assert!(saved.checkout_moved, "{mine}: {saved:?}");
            assert_eq!(sc.disk("notes/theirs.md").is_some(), theirs.len() > 1);
            assert!(
                disk().is_some() || sc.anywhere_on_remote("for this folder only"),
                "{mine}: {saved:?}"
            );
        }
    }
}

/// Work that is staged in a folder which `main` made a file, a new file or an
/// edit, stays in the same way.
#[test]
fn a_refresh_keeps_what_is_staged_in_a_folder_that_main_made_a_file() {
    for path in ["docs/new.md", "docs/x.md"] {
        let sc = Scenario::new(Options {
            seed: vec![("docs/x.md", b"x\n".to_vec())],
            ..Options::default()
        });
        sc.write(path, b"for this folder only\n");
        ig(&sc.ws, &["add", path]);
        fs::remove_dir_all(sc.other.join("docs")).unwrap();
        sc.push_other(&[("docs", Some(b"made there\n"))], "a file for a folder");
        let report = refresh(&sc.ctx(true)).expect("a refresh");
        assert!(!report.checkout_moved, "{path}: {report:?}");
        assert_eq!(held_back_by(&sc).as_deref(), Some("docs"), "{path}");
        assert_eq!(sc.disk(path).as_deref(), Some("for this folder only\n"));

        let saved = sc.publish(Selection::AllDirty);
        assert!(
            sc.anywhere_on_remote("for this folder only"),
            "{path}: {saved:?}"
        );
    }
}

/// An ignored file that took a saved folder's name, or an ignored folder that
/// took a saved file's, is in no save, so a refresh never deletes it for what
/// `main` has there: the checkout stays where it is until each is moved away.
/// Ignored files left in a folder that `main` replaced with a file still go.
#[test]
fn a_refresh_never_deletes_what_took_a_saved_paths_place() {
    let mine = ["drafts", "private/old/a.md"];
    for last in mine {
        let sc = Scenario::new(Options {
            seed: ["drafts/x", "lib/a.txt", "private/old"]
                .map(|path| (path, b"one\n".to_vec()))
                .to_vec(),
            ..Options::default()
        });
        sc.write(".gitignore", b"drafts\nprivate/\n*.log\n");
        sc.write("lib/run.log", b"ignored\n");
        fs::remove_dir_all(sc.ws.join("drafts")).unwrap();
        fs::remove_file(sc.ws.join("private/old")).unwrap();
        for path in mine {
            sc.write(path, b"for this folder only\n");
        }
        // As the route does it: first the checkout follows `main` if it can.
        let refreshed = || {
            ensure_git_checkout(&sc.config, None).expect("a checkout");
            refresh(&sc.ctx(true)).expect("a refresh")
        };
        let theirs: &[u8] = b"changed there\n";
        // Also before the removals are saved, as long as `HEAD` has the folder.
        sc.push_other(&[("drafts/y", Some(theirs))], "more in the folder");
        let report = refreshed();
        assert!(!report.checkout_moved, "{report:?}");
        assert_eq!(sc.disk("drafts").as_deref(), Some("for this folder only\n"));

        sc.push_other(
            &[("drafts/x", Some(theirs)), ("private/old", Some(theirs))],
            "the same paths",
        );
        let saved = sc.publish(Selection::AllDirty);
        assert_eq!(saved.conflicted_paths, ["drafts/x", "private/old"]);
        assert!(!saved.checkout_moved, "{saved:?}");
        for path in mine {
            assert_eq!(sc.disk(path).as_deref(), Some("for this folder only\n"));
        }

        // Each of the two holds the checkout back, also alone.
        let move_away = |path: &str| {
            let (from, to) = match path {
                "drafts" => ("drafts", "private/notes"),
                _ => ("private/old", "private/mine"),
            };
            fs::rename(sc.ws.join(from), sc.ws.join(to)).unwrap();
        };
        for path in mine.into_iter().filter(|path| *path != last) {
            move_away(path);
        }
        let report = refreshed();
        assert!(!report.checkout_moved, "{last}: {report:?}");
        let name = last.trim_end_matches("/a.md");
        assert_eq!(held_back_by(&sc).as_deref(), Some(name));
        assert_eq!(sc.disk(last).as_deref(), Some("for this folder only\n"));

        move_away(last);
        fs::remove_dir_all(sc.other.join("lib")).unwrap();
        sc.push_other(&[("lib", Some(theirs))], "a file for a folder");
        let report = refreshed();
        assert!(report.checkout_moved, "{last}: {report:?}");
        for path in ["drafts/x", "lib", "private/old"] {
            assert_eq!(sc.disk(path).as_deref(), Some("changed there\n"), "{path}");
        }
    }
}

/// A link to a folder is the folder's own work, as a file is, where `main` has
/// a file of its name: it is still there after a refresh, after a save of
/// something else, and after a dismissed commit that had deleted that file
/// leaves the branch. So it is when git refuses the list for a path beside it.
#[cfg(unix)]
#[test]
fn a_link_to_a_folder_stays_where_main_has_a_file() {
    for refused in [false, true] {
        let sc = Scenario::new(Options {
            seed: vec![
                ("docs/x.md", b"x\n".to_vec()),
                ("latest", b"a file\n".to_vec()),
                ("private/a.md", b"a\n".to_vec()),
            ],
            ..Options::default()
        });
        let link = sc.ws.join("latest");
        let stays = |step: &str| {
            let target = fs::read_link(&link).unwrap_or_default();
            assert_eq!(target, Path::new("docs"), "{step}, refused={refused}");
        };
        // The dismissed commit deleted `latest`, and `private/a.md` with it.
        let hook = close_main(&sc);
        fs::remove_file(&link).unwrap();
        sc.write("private/a.md", b"a, edited\n");
        let parked = sc.publish(Selection::AllDirty);
        let reference = parked.recovery_ref.clone().expect("parked");
        fs::remove_file(hook).unwrap();
        std::os::unix::fs::symlink("docs", &link).unwrap();
        if refused {
            sc.write(".gitignore", b"private/\n");
        }
        git_in(&sc.remote, &["update-ref", "-d", &reference]);
        refresh(&sc.ctx(true)).expect("a refresh");
        assert_eq!(sc.head(), sc.main(), "the dismissed commit left the branch");
        stays("after the dismissal");

        // Here `main` gains the file, and the folder has only the link.
        ig(&sc.ws, &["checkout", "-q", "HEAD", "--", "private/a.md"]);
        sc.push_other(&[("latest", None)], "delete the file");
        refresh(&sc.ctx(true)).expect("a refresh");
        stays("after the deletion");
        let theirs: &[u8] = b"made there\n";
        sc.push_other(
            &[("latest", Some(theirs)), ("private/a.md", Some(theirs))],
            "a file again",
        );
        sc.write("private/a.md", b"a, edited\n");
        let report = refresh(&sc.ctx(true)).expect("a refresh");
        assert!(!report.checkout_moved, "refused={refused}: {report:?}");
        stays("after a refresh");
        sc.write("else.md", b"something else\n");
        sc.publish_paths(&["else.md"]);
        assert_eq!(
            sc.remote_file("else.md").as_deref(),
            Some("something else\n")
        );
        stays("after a save of something else");
    }
}

/// A link in a saved folder's place, ignored or not yet saved, also stays where
/// `main` changes a file of that folder.
#[cfg(unix)]
#[test]
fn a_link_in_a_saved_folders_place_stays_where_main_changes_the_folder() {
    for ignored in [false, true] {
        let sc = Scenario::new(Options {
            seed: vec![("docs/x.md", b"x\n".to_vec())],
            ..Options::default()
        });
        let link = sc.ws.join("docs");
        fs::remove_dir_all(&link).unwrap();
        std::os::unix::fs::symlink("elsewhere", &link).unwrap();
        if ignored {
            sc.write(".gitignore", b"docs\n");
        }
        sc.push_other(&[("docs/x.md", Some(b"made there\n"))], "an edit");
        let report = refresh(&sc.ctx(true)).expect("a refresh");
        assert!(!report.checkout_moved, "ignored={ignored}: {report:?}");
        let target = fs::read_link(&link).unwrap_or_default();
        assert_eq!(target, Path::new("elsewhere"), "ignored={ignored}");
    }
}

/// A refresh reads such paths too. The checkout moves to `main` when the
/// folder already holds what `main` changed: a file in an ignored folder, and
/// a new link to a folder. When an edit holds the checkout back, neither a
/// link in a folder's place nor an ignored folder where `main` gained a file
/// is an error.
#[cfg(unix)]
#[test]
fn a_refresh_reads_a_path_in_an_ignored_folder_or_behind_a_link() {
    let sc = Scenario::new(Options {
        hook: true,
        seed: vec![
            ("docs/x.md", b"x\n".to_vec()),
            ("private/a.md", b"a\n".to_vec()),
        ],
        ..Options::default()
    });
    sc.push_other(
        &[(".gitignore", Some(b"private/\nout/\n"))],
        "ignore two folders",
    );
    assert!(refresh(&sc.ctx(true)).unwrap().checkout_moved);
    let edited: &[u8] = b"a, edited\n";
    sc.write("private/a.md", edited);
    for folder in [&sc.ws, &sc.other] {
        std::os::unix::fs::symlink("docs", folder.join("latest")).unwrap();
    }
    sc.push_other(&[("private/a.md", Some(edited))], "the same changes");
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    assert!(report.checkout_moved, "{report:?}");
    assert_eq!((sc.head(), sc.status()), (sc.main(), String::new()));

    fs::remove_dir_all(sc.ws.join("docs")).unwrap();
    std::os::unix::fs::symlink("nowhere", sc.ws.join("docs")).unwrap();
    sc.write("out/new.bin", b"ignored\n");
    sc.write("doc.md", b"edited here\n");
    let theirs: &[u8] = b"made there\n";
    sc.push_other(
        &["doc.md", "docs/x.md", "out"].map(|path| (path, Some(theirs))),
        "in their way",
    );
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    assert!(!report.checkout_moved, "{report:?}");
    assert!(fs::read_link(sc.ws.join("docs")).is_ok());
    assert_eq!(sc.disk("out/new.bin").as_deref(), Some("ignored\n"));
    assert_eq!(sc.disk("doc.md").as_deref(), Some("edited here\n"));
}

/// An ignored file that equals `main`'s is not staged when an edit holds the
/// checkout back: the next save would take what it holds by then.
#[test]
fn a_refresh_stages_no_ignored_file() {
    let sc = Scenario::new(Options::default());
    sc.write(".gitignore", b"private/\n");
    assert!(sc.publish(Selection::AllDirty).checkout_moved);
    let theirs: &[u8] = b"made there\n";
    sc.push_other_entries(
        &["doc.md", "private/new.md"].map(|path| (path, Some(theirs))),
        "an ignored file, and one that is edited here",
    );
    sc.write("private/new.md", theirs);
    sc.write("doc.md", b"edited here\n");
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    assert!(!report.checkout_moved, "{report:?}");
    assert!(!sc.status().contains("private"), "{}", sc.status());

    fs::write(sc.ws.join("doc.md"), theirs).unwrap();
    let report = refresh(&sc.ctx(true)).expect("a refresh");
    assert!(report.checkout_moved, "{report:?}");
}

/// Copies kept aside (an Undo's, a turn folder's) take such paths too. A path
/// that is nowhere is no reason to keep none. An ignored file that is new, also
/// one staged by force or one that took a folder's name, is refused, and so is
/// one taken out of git, so that no copy of it is ever pushed.
#[cfg(unix)]
#[test]
fn a_kept_copy_takes_a_path_in_an_ignored_folder_or_behind_a_link() {
    let sc = Scenario::new(Options {
        seed: vec![
            ("docs/x.md", b"x\n".to_vec()),
            ("notes.txt", b"n\n".to_vec()),
            ("private/a.md", b"a\n".to_vec()),
        ],
        ..Options::default()
    });
    sc.write(".gitignore", b"notes.txt\nprivate/\n");
    ig(&sc.ws, &["rm", "-q", "--cached", "notes.txt"]);
    sc.write("notes.txt", b"n, edited\n");
    sc.write("private/a.md", b"a, edited\n");
    sc.write("private/new.md", b"for this folder only\n");
    sc.write("private/staged.md", b"staged\n");
    ig(&sc.ws, &["add", "-f", "private/staged.md"]);
    sc.write("README.md", b"edited\n");
    fs::remove_dir_all(sc.ws.join("docs")).unwrap();
    std::os::unix::fs::symlink("nowhere", sc.ws.join("docs")).unwrap();
    let keep = |paths: &[&str]| {
        let paths: Vec<String> = paths.iter().map(|path| path.to_string()).collect();
        crate::git::keep_worktree_copies(&sc.config, &sc.ws, &paths)
    };
    let paths = ["README.md", "docs/x.md", "private/a.md", "private/gone.md"];
    let kept = keep(&paths).unwrap().expect("a kept copy");
    let listed = ig(
        &sc.ws,
        &["diff", "--no-renames", "--name-status", "HEAD", &kept.rev],
    );
    assert_eq!(listed, "M\tREADME.md\nD\tdocs/x.md\nM\tprivate/a.md");
    let refs = sc.local_refs("refs/instafy/");
    sc.write("private/[a].md", b"for this folder only\n");
    for path in [
        "notes.txt",
        "private/new.md",
        "private/staged.md",
        "private/[a].md",
    ] {
        assert!(keep(&["private/a.md", path]).is_err(), "{path}");
    }
    sc.write(".gitignore", b"private\n");
    fs::remove_dir_all(sc.ws.join("private")).unwrap();
    sc.write("private", b"for this folder only\n");
    assert!(keep(&["README.md", "private"]).is_err());
    assert!(keep(&["README.md", "private", "private/a.md"]).is_err());
    assert_eq!(sc.local_refs("refs/instafy/"), refs);
}

// ---------------------------------------------------------------------------
// Static rules for the publish modules.
// ---------------------------------------------------------------------------

/// The production code of a module: its comments removed, then every
/// `#[cfg(test)]` module (inline, or declared with `;`, behind any further
/// attributes such as `#[path]`) wherever it sits in the file. The rest of
/// the file is kept, string literals included.
fn production_source(source: &str) -> String {
    test_modules(source).0
}

/// `source` without its comments and its `#[cfg(test)]` modules, and each
/// removed module's name with its `#[path]` (if any). The marker counts only
/// in code: not in a comment or a string or character literal.
fn test_modules(source: &str) -> (String, Vec<(String, Option<String>)>) {
    const MARKER: &str = "#[cfg(test)]";
    let (uncommented, masked) = mask_source(source);
    let mut kept = String::new();
    let mut modules = Vec::new();
    let mut position = 0;
    while let Some(found) = masked[position..].find(MARKER) {
        let start = position + found;
        let after = start + MARKER.len();
        kept.push_str(&uncommented[position..start]);
        match test_module_item(&masked[after..], &uncommented[after..]) {
            Some((end, name, path)) => {
                modules.push((name, path));
                position = after + end;
            }
            None => {
                kept.push_str(MARKER);
                position = after;
            }
        }
    }
    kept.push_str(&uncommented[position..]);
    (kept, modules)
}

/// `source` with every comment blanked, and a copy that also has the
/// contents of every string and character literal blanked. Blanking keeps
/// each byte's offset (each blanked byte becomes a space, newlines stay),
/// so an offset in one is the same place in the other.
fn mask_source(source: &str) -> (String, String) {
    let bytes = source.as_bytes();
    let mut uncommented = bytes.to_vec();
    let mut masked = bytes.to_vec();
    let blank = |out: &mut Vec<u8>, from: usize, to: usize| {
        for byte in &mut out[from..to] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    };
    let is_ident = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied();
        if byte == b'/' && next == Some(b'/') {
            let end = index + source[index..].find('\n').unwrap_or(bytes.len() - index);
            blank(&mut uncommented, index, end);
            blank(&mut masked, index, end);
            index = end;
            continue;
        }
        if byte == b'/' && next == Some(b'*') {
            let mut depth = 0usize;
            let mut end = index;
            while end < bytes.len() {
                if bytes[end] == b'/' && bytes.get(end + 1) == Some(&b'*') {
                    depth += 1;
                    end += 2;
                } else if bytes[end] == b'*' && bytes.get(end + 1) == Some(&b'/') {
                    depth -= 1;
                    end += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    end += 1;
                }
            }
            blank(&mut uncommented, index, end);
            blank(&mut masked, index, end);
            index = end;
            continue;
        }
        let raw_start = byte == b'r'
            && (index == 0
                || !is_ident(bytes[index - 1])
                || (bytes[index - 1] == b'b' && (index < 2 || !is_ident(bytes[index - 2]))));
        if raw_start && matches!(next, Some(b'"') | Some(b'#')) {
            let hashes = bytes[index + 1..]
                .iter()
                .take_while(|byte| **byte == b'#')
                .count();
            if bytes.get(index + 1 + hashes) == Some(&b'"') {
                let terminator = format!("\"{}", "#".repeat(hashes));
                let body = index + 2 + hashes;
                let close = body
                    + source[body..]
                        .find(&terminator)
                        .unwrap_or(bytes.len() - body);
                blank(&mut masked, body, close);
                index = (close + terminator.len()).min(bytes.len());
                continue;
            }
        }
        if byte == b'"' {
            let mut end = index + 1;
            while end < bytes.len() && bytes[end] != b'"' {
                end += if bytes[end] == b'\\' { 2 } else { 1 };
            }
            let end = end.min(bytes.len());
            blank(&mut masked, index + 1, end);
            index = end + 1;
            continue;
        }
        if byte == b'\'' {
            let close = if next == Some(b'\\') {
                source[index + 2..]
                    .find('\'')
                    .map(|offset| index + 2 + offset)
            } else {
                source[index + 1..].chars().next().and_then(|character| {
                    let after = index + 1 + character.len_utf8();
                    (bytes.get(after) == Some(&b'\'')).then_some(after)
                })
            };
            if let Some(close) = close {
                blank(&mut masked, index + 1, close);
                index = close + 1;
                continue;
            }
        }
        index += 1;
    }
    (
        String::from_utf8(uncommented).expect("blanking keeps UTF-8"),
        String::from_utf8(masked).expect("blanking keeps UTF-8"),
    )
}

/// When `text` (code after a `#[cfg(test)]`, with comments and literals
/// blanked) is, after whitespace and further attributes,
/// `[pub[(…)]] mod <name>;` or `… mod <name> { … }`: the offset just past
/// that item, the module's name and its `#[path]` (read from `original`,
/// the same text with its literals).
fn test_module_item(text: &str, original: &str) -> Option<(usize, String, Option<String>)> {
    let skip_space = |index: usize| {
        index
            + text[index..]
                .find(|c: char| !c.is_whitespace())
                .unwrap_or(text.len() - index)
    };
    let mut index = skip_space(0);
    let mut path = None;
    while text[index..].starts_with("#[") {
        let end = matching_close(text, index + 1)?;
        let attribute = original[index + 2..end - 1].trim();
        if let Some(value) = attribute.strip_prefix("path") {
            path = Some(
                value
                    .trim()
                    .trim_start_matches('=')
                    .trim()
                    .trim_matches('"')
                    .to_string(),
            );
        }
        index = skip_space(end);
    }
    if text[index..].starts_with("pub") {
        index = skip_space(index + 3);
        if text[index..].starts_with('(') {
            index = skip_space(index + text[index..].find(')')? + 1);
        }
    }
    let after_mod = text[index..].strip_prefix("mod")?;
    if !after_mod.starts_with(char::is_whitespace) {
        return None;
    }
    index = skip_space(index + 3);
    let name_length = text[index..]
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(text.len() - index);
    if name_length == 0 {
        return None;
    }
    let name = text[index..index + name_length].to_string();
    index = skip_space(index + name_length);
    let end = match text.as_bytes().get(index)? {
        b';' => index + 1,
        b'{' => matching_close(text, index)?,
        _ => return None,
    };
    Some((end, name, path))
}

/// The offset just past the bracket that closes the `{` or `[` at `open`,
/// skipping comments and string and character literals.
fn matching_close(text: &str, open: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let (opening, closing) = match bytes.get(open)? {
        b'{' => (b'{', b'}'),
        b'[' => (b'[', b']'),
        _ => return None,
    };
    let is_ident = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut depth = 0usize;
    let mut index = open;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied();
        if byte == b'/' && next == Some(b'/') {
            index += text[index..].find('\n').unwrap_or(text.len() - index);
            continue;
        }
        if byte == b'/' && next == Some(b'*') {
            index += 2 + text[index + 2..].find("*/")? + 2;
            continue;
        }
        let raw_start = byte == b'r'
            && (index == 0
                || !is_ident(bytes[index - 1])
                || (bytes[index - 1] == b'b' && (index < 2 || !is_ident(bytes[index - 2]))));
        if raw_start && matches!(next, Some(b'"') | Some(b'#')) {
            let hashes = bytes[index + 1..]
                .iter()
                .take_while(|byte| **byte == b'#')
                .count();
            if bytes.get(index + 1 + hashes) == Some(&b'"') {
                let terminator = format!("\"{}", "#".repeat(hashes));
                let body = index + 2 + hashes;
                index = body + text[body..].find(&terminator)? + terminator.len();
                continue;
            }
        }
        if byte == b'"' {
            index += 1;
            while *bytes.get(index)? != b'"' {
                index += if bytes[index] == b'\\' { 2 } else { 1 };
            }
            index += 1;
            continue;
        }
        if byte == b'\'' {
            if next == Some(b'\\') {
                index += 2 + text[index + 2..].find('\'')? + 1;
                continue;
            }
            let character = text[index + 1..].chars().next()?;
            let after = index + 1 + character.len_utf8();
            if bytes.get(after) == Some(&b'\'') {
                index = after + 1;
                continue;
            }
            // A lifetime.
            index += 1;
            continue;
        }
        if byte == opening {
            depth += 1;
        } else if byte == closing {
            depth -= 1;
            if depth == 0 {
                return Some(index + 1);
            }
        }
        index += 1;
    }
    None
}

const PUBLISH_MODULES: &[(&str, &str)] = &[
    ("publish.rs", include_str!("publish.rs")),
    ("push.rs", include_str!("push.rs")),
    ("recovery.rs", include_str!("recovery.rs")),
    ("recovery_view.rs", include_str!("recovery_view.rs")),
    ("tree_merge.rs", include_str!("tree_merge.rs")),
    ("working_state.rs", include_str!("working_state.rs")),
    ("publish_policy.rs", include_str!("publish_policy.rs")),
    ("workspace_git.rs", include_str!("workspace_git.rs")),
];

/// Modules under `src/` written before these rules: the command builder
/// itself, other process spawners, HTTP plumbing and test harnesses. Every
/// other module, including any added later in any folder, must follow the
/// rules.
const MODULES_BEFORE_THE_RULES: &[&str] = &[
    "apply.rs",
    "apply_idempotency.rs",
    "auth.rs",
    "browser.rs",
    "browser_approval.rs",
    "browser_approval_tests.rs",
    "browser_collaboration.rs",
    "browser_screencast.rs",
    "browser_screencast/input.rs",
    "browser_screencast/protocol.rs",
    "browser_screencast/stream.rs",
    "browser_screencast/transport.rs",
    "browser_webrtc.rs",
    "config.rs",
    "error.rs",
    "git.rs",
    "git_tokens.rs",
    "jwks.rs",
    "lib.rs",
    "main.rs",
    "paths.rs",
    "publish_tests.rs",
    "routes.rs",
    "safe_fs.rs",
    "server.rs",
    "test_support.rs",
    "untrusted_git.rs",
    "workspace_fs.rs",
    "workspace_lock.rs",
];

/// The one module that builds git commands from `server_git_command`.
const COMMAND_BUILDER: &str = "workspace_git.rs";

/// Ways the production code of module `name` could start a process other
/// than through `WorkspaceGit`: naming a `Command` type at all (however it
/// is imported or renamed), any `process::` item other than a spawned
/// process's results, its handle and the signals that stop it at a
/// deadline, calling `server_git_command` itself (only `WorkspaceGit` does,
/// once), or naming the git program.
fn spawn_rule_violations(name: &str, source: &str) -> Vec<String> {
    // Results of a git that was spawned, its handle, and the signals that stop
    // it at a deadline (`rustix::process`); none of them can start a process.
    const PROCESS_ITEMS: &[&str] = &[
        "Output",
        "ExitStatus",
        "Stdio",
        "ExitStatusExt",
        "Child",
        "kill_process",
        "Pid",
        "Signal",
    ];
    let code = production_source(source);
    let mut violations = Vec::new();
    for identifier in code
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
    {
        if matches!(identifier, "Command" | "CommandExt") {
            violations.push(format!("{name} names a process type ({identifier})"));
        }
    }
    for (index, _) in code.match_indices("process::") {
        let rest = &code[index + "process::".len()..];
        let items: Vec<&str> = match rest.strip_prefix('{') {
            Some(group) => group[..group.find('}').unwrap_or(group.len())]
                .split(',')
                .map(|item| item.trim().split(' ').next().unwrap_or_default())
                .filter(|item| !item.is_empty())
                .collect(),
            None => vec![rest
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .next()
                .unwrap_or_default()],
        };
        for item in items {
            if !PROCESS_ITEMS.contains(&item) {
                violations.push(format!("{name} uses std::process::{item}"));
            }
        }
    }
    if name == COMMAND_BUILDER {
        let calls = code.matches("server_git_command(").count();
        if calls != 1 {
            violations.push(format!(
                "{name} calls server_git_command {calls} times instead of once"
            ));
        }
    } else if code.contains("server_git_command") {
        violations.push(format!("{name} uses server_git_command directly"));
    }
    if code.contains("\"git\"") {
        violations.push(format!("{name} names the git program"));
    }
    violations
}

/// Uses of git newer than 2.34, of a forced update of a remote ref, or of a
/// reset onto one, in the production code of module `name`.
fn force_rule_violations(name: &str, source: &str) -> Vec<String> {
    let code = production_source(source);
    let mut violations = Vec::new();
    for forbidden in [
        "\"merge-tree\"",
        "--write-tree",
        "--object-id",
        "--empty=",
        "\"rebase\"",
        "\"--force\"",
        "\"-f\"",
        "\"--hard\"",
        "\"--mixed\"",
        "\"--force-if-includes\"",
        "\"--mirror\"",
    ] {
        if code.contains(forbidden) {
            violations.push(format!("{name} uses {forbidden}"));
        }
    }
    // The only lease form is create-only (`<ref>:` with no value) or
    // pinned to an exact listed id when deleting a recovery ref.
    for (index, _) in code.match_indices("--force-with-lease=") {
        let tail = &code[index..code.len().min(index + 60)];
        if !(tail.starts_with("--force-with-lease={reference}:\"")
            || tail.starts_with("--force-with-lease={destination}:{rev}\""))
        {
            violations.push(format!("{name}: unexpected lease form {tail}"));
        }
    }
    violations
}

/// Every git process in the publish modules is built by
/// `server_git_command` through `WorkspaceGit`, never spawned directly.
#[test]
fn publish_modules_spawn_git_only_through_server_git_command() {
    for (name, source) in PUBLISH_MODULES {
        let violations = spawn_rule_violations(name, source);
        assert!(violations.is_empty(), "{violations:#?}");
    }
    let workspace_git = production_source(include_str!("workspace_git.rs"));
    assert_eq!(
        workspace_git.matches("server_git_command()").count(),
        1,
        "WorkspaceGit must build its one command from server_git_command"
    );
}

/// Nothing in the publish modules needs git newer than 2.34, rewrites a
/// remote ref, or resets onto one.
#[test]
fn publish_modules_use_only_git_2_34_and_never_force() {
    for (name, source) in PUBLISH_MODULES {
        let violations = force_rule_violations(name, source);
        assert!(violations.is_empty(), "{violations:#?}");
    }
}

/// The same rules hold for every module under `src/` that is not listed in
/// [`MODULES_BEFORE_THE_RULES`], so a new module is checked without anyone
/// remembering to list it. Test modules (`tests.rs`, `*_tests.rs`) are not
/// production code.
#[test]
fn every_module_written_after_the_rules_follows_them() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut modules = Vec::new();
    let mut folders = vec![src.clone()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                let relative = path.strip_prefix(&src).unwrap();
                let name = relative
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/");
                modules.push((name, path));
            }
        }
    }
    let names: Vec<&str> = modules.iter().map(|(name, _)| name.as_str()).collect();
    for (name, _) in PUBLISH_MODULES {
        assert!(names.contains(name), "{name} was not found under src/");
    }
    for name in MODULES_BEFORE_THE_RULES {
        assert!(
            names.contains(name),
            "{name} no longer exists: remove it from MODULES_BEFORE_THE_RULES"
        );
    }

    // Every module a parent declares under `#[cfg(test)]`, as the file it
    // names: `<dir>/<name>.rs` (or `<dir>/<name>/mod.rs`), or its `#[path]`.
    let mut test_files = Vec::new();
    for (name, path) in &modules {
        let file = name.rsplit('/').next().unwrap_or_default();
        let folder = &name[..name.len() - file.len()];
        let children = match file {
            "lib.rs" | "main.rs" | "mod.rs" => folder.to_string(),
            _ => format!("{folder}{}/", file.trim_end_matches(".rs")),
        };
        for (module, attribute) in test_modules(&fs::read_to_string(path).unwrap()).1 {
            match attribute {
                Some(target) => test_files.push(format!("{folder}{target}")),
                None => {
                    test_files.push(format!("{children}{module}.rs"));
                    test_files.push(format!("{children}{module}/mod.rs"));
                }
            }
        }
    }

    let mut checked = 0;
    for (name, path) in &modules {
        let file = name.rsplit('/').next().unwrap_or_default();
        if file == "tests.rs" || file.ends_with("_tests.rs") {
            // Skipped as test code only when a parent compiles it for
            // tests alone.
            assert!(
                test_files.contains(name),
                "{name} is named as test code but no parent declares it under #[cfg(test)]"
            );
            continue;
        }
        if MODULES_BEFORE_THE_RULES.contains(&name.as_str()) {
            continue;
        }
        let source = fs::read_to_string(path).unwrap();
        let mut violations = spawn_rule_violations(name, &source);
        violations.extend(force_rule_violations(name, &source));
        assert!(violations.is_empty(), "{violations:#?}");
        checked += 1;
    }
    assert!(
        checked >= PUBLISH_MODULES.len(),
        "checked {checked} modules"
    );
}

/// The rules catch a module that starts git itself, in each way the
/// checks look for.
#[test]
fn the_spawn_rule_catches_a_module_that_runs_git_itself() {
    for source in [
        "fn run() { let _ = std::process::Command::new(\"git\").arg(\"status\").output(); }\n",
        "use std::process::Command as Git;\nfn run() { let _ = Git::new(PROGRAM).output(); }\n",
        "use std::process::{Child, Command};\n",
        "use std::process::*;\nfn run() { let _ = Builder::new(PROGRAM); }\n",
        "fn run() { let _ = tokio::process::Command::new(PROGRAM); }\n",
        "use std::os::unix::process::CommandExt;\n",
        "fn run() { let _ = std::process::exit(1); }\n",
        "fn run() { let _ = crate::git::server_git_command().arg(\"status\").output(); }\n",
        "fn run() { let _ = crate::git::GitProcess::new(\"git\"); }\n",
        // An aliased process module: only the `Command` name gives it away.
        "use std::process as p;\nfn run() { let _ = p::Command::new(PROGRAM).output(); }\n",
        "use tokio::process as tp;\nfn run() { let _ = tp::Command::new(PROGRAM); }\n",
        // Production code after a test module declared near the top, the
        // way a `mod.rs` lists its submodules.
        "mod cache;\n#[cfg(test)]\nmod tests;\nfn run() { let _ = std::process::Command::new(PROGRAM); }\n",
        "#[cfg(test)]\n#[path = \"cache_tests.rs\"]\nmod tests;\nfn run() { let _ = Command::new(PROGRAM); }\n",
        // A comment or a literal that ends with the marker hides nothing.
        "/// Kept apart from the code built under #[cfg(test)]\nmod wire {\n    pub fn run() { let _ = std::process::Command::new(\"git\"); }\n}\n",
        "fn f() {} // #[cfg(test)]\nmod wire { pub fn run() { let _ = Command::new(PROGRAM); } }\n",
        "/* #[cfg(test)] */\nmod wire { pub fn run() { let _ = Command::new(PROGRAM); } }\n",
        "const NOTE: &str = r#\"x #[cfg(test)]\nmod fake {\"#;\nmod wire { pub fn run() { let _ = Command::new(PROGRAM); } }\n",
        // A string holding the marker and the start of a module, closed
        // by a later string: only masking strings keeps `wire` checked.
        "const A: &str = \"#[cfg(test)] mod fake {\";\nmod wire { pub fn run() { let _ = Command::new(PROGRAM); } }\nconst B: &str = \"}\";\n",
        // Production code after an inline test module whose literals hold
        // braces.
        "#[cfg(test)]\nmod tests {\n    fn t() { let _ = \"}\"; let _ = '{'; let _ = r#\"}\"#; }\n}\nfn run() { let _ = Command::new(PROGRAM); }\n",
    ] {
        assert!(
            !spawn_rule_violations("new_module.rs", source).is_empty(),
            "not caught: {source}"
        );
    }
    for source in [
        "fn run(git: &WorkspaceGit<'_>) { let _ = git.run(&[\"status\"]); }\n",
        "use std::process::{Output, Stdio};\n",
        "// std::process::Command::new(\"git\") is never used here.\n",
        "fn run() {}\n#[cfg(test)]\nmod tests {\n    use std::process::Command;\n}\n",
        "#[cfg(test)]\nmod tests {\n    mod inner { fn t() { let _ = std::process::Command::new(\"git\"); } }\n    fn u<'a>(x: &'a str) -> char { let _ = x; '}' }\n}\nfn run(git: &WorkspaceGit<'_>) { let _ = git.run(&[\"status\"]); }\n",
        "mod cache;\n#[cfg(test)]\nmod tests;\nfn run(git: &WorkspaceGit<'_>) { let _ = git.run(&[\"status\"]); }\n",
    ] {
        assert_eq!(
            spawn_rule_violations("new_module.rs", source),
            Vec::<String>::new(),
            "{source}"
        );
    }
    // Only the command builder may call server_git_command, and only once.
    let builder = "fn spawn() { let command = server_git_command(); }\n";
    assert!(spawn_rule_violations(COMMAND_BUILDER, builder).is_empty());
    assert!(!spawn_rule_violations(COMMAND_BUILDER, &builder.repeat(2)).is_empty());
    assert!(!spawn_rule_violations(COMMAND_BUILDER, "fn spawn() {}\n").is_empty());

    assert!(!force_rule_violations(
        "new_module.rs",
        "fn push() { let _ = [\"push\", \"--force\"]; }\n"
    )
    .is_empty());
    assert!(!force_rule_violations(
        "hosted/mod.rs",
        "mod cache;\n#[cfg(test)]\nmod tests;\npub fn f() { let _ = [\"fetch\", \"--force\"]; }\n"
    )
    .is_empty());
    assert!(!force_rule_violations(
        "new_module.rs",
        "fn push(r: &str) { let _ = format!(\"--force-with-lease={r}\"); }\n"
    )
    .is_empty());
}

/// What keeps or moves a working copy: the checkout handle, the per-space
/// folder and its locks, receipts and staging, the checkout refresh and
/// local commits, the runtime publish over a checkout, and the
/// single-tenant routes themselves.
const WORKING_COPY_NAMES: &[&str] = &[
    "AppState",
    "EmbeddedGitDirGuard",
    "PublishContext",
    "WorkspaceDir",
    "abort_apply_idempotency_claim",
    "apply_changes_transactional",
    "apply_changes_transactional_file",
    "claim_apply_idempotency",
    "cleanup_origin_staging",
    "commit_apply_locally",
    "complete_apply_idempotency_claim",
    "ensure_git_checkout",
    "ensure_workspace_ready",
    "instafy_git_dir",
    "list_dirty_files",
    "lookup_apply_idempotency",
    "push_existing_head",
    "revert_paths",
    "try_acquire_workspace_apply_lock",
    "workspace_fs",
    "workspace_lock",
];

/// Uses of working-copy machinery in the production code of a gateway
/// module: any name in [`WORKING_COPY_NAMES`], a checkout `WorkspaceGit`
/// (`WorkspaceGit::new`; the gateway opens bare mirrors only), the runtime
/// recovery module, or the single-tenant router.
fn working_copy_violations(name: &str, source: &str) -> Vec<String> {
    let code = production_source(source);
    let mut violations = Vec::new();
    for identifier in code
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
    {
        if WORKING_COPY_NAMES.contains(&identifier) {
            violations.push(format!("{name} names {identifier}"));
        }
    }
    let compact: String = code.split_whitespace().collect();
    for path in [
        "WorkspaceGit::new(",
        "crate::recovery::",
        "crate::recovery::{",
        "crate::routes::router",
        "crate::routes::{router",
        "crate::publish::publish(",
        "crate::publish::refresh(",
        "crate::publish::flush(",
        "crate::publish::revert_commit(",
    ] {
        if compact.contains(path) {
            violations.push(format!("{name} uses {path}"));
        }
    }
    violations
}

/// The gateway keeps no working copy: no production module under
/// `src/hosted/` reaches the checkout machinery single-tenant origins use.
#[test]
fn the_gateway_never_reaches_working_copy_machinery() {
    let hosted = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/hosted");
    let mut checked = 0;
    for entry in fs::read_dir(&hosted).unwrap() {
        let path = entry.unwrap().path();
        let file = path.file_name().unwrap().to_string_lossy().into_owned();
        if !file.ends_with(".rs") || file == "tests.rs" || file.ends_with("_tests.rs") {
            continue;
        }
        let name = format!("hosted/{file}");
        let violations = working_copy_violations(&name, &fs::read_to_string(&path).unwrap());
        assert!(violations.is_empty(), "{violations:#?}");
        checked += 1;
    }
    assert!(checked >= 10, "checked {checked} gateway modules");

    // The rule catches each kind of use.
    for source in [
        "use crate::git::ensure_git_checkout;\n",
        "fn f(root: &Path) { let _ = crate::workspace_git::WorkspaceGit::new(root, None); }\n",
        "fn f(root: &Path) { let _ = WorkspaceGit :: new (root, None); }\n",
        "use crate::recovery::{park, RecoveryKind};\n",
        "fn f(s: AppState) -> Router { crate::routes::router(s) }\n",
        "use crate::routes::{router as single};\n",
        "use crate::workspace_lock::try_acquire_workspace_apply_lock;\n",
        "use crate::apply::{apply_changes_transactional, ApplyManifest};\n",
        "fn f(dir: &WorkspaceDir) {}\n",
        "fn f(c: &PublishContext) { let _ = crate::publish::publish(c, r); }\n",
    ] {
        assert!(
            !working_copy_violations("hosted/new.rs", source).is_empty(),
            "not caught: {source}"
        );
    }
    for source in [
        "use crate::recovery_view::{parse_rev, RecoveryRef};\n",
        "fn f(dir: &Path) { let _ = WorkspaceGit::bare(dir, None); }\n",
        "use crate::publish::parse_raw_changes;\n",
        "use crate::routes::{mime_type_for_path, FileContentResponse};\n",
        "pub(crate) use routes::{router, HostedState};\n",
        "#[cfg(test)]\nmod tests {\n    use crate::git::ensure_git_checkout;\n}\n",
    ] {
        assert!(
            working_copy_violations("hosted/new.rs", source).is_empty(),
            "flagged: {source}"
        );
    }
}

// ---------------------------------------------------------------------------
// The HTTP routes on a single-tenant origin.
// ---------------------------------------------------------------------------

async fn serve(sc: &Scenario) -> (String, tokio::task::JoinHandle<()>) {
    serve_config(sc.config.clone(), sc.ws.clone()).await
}

async fn serve_config(
    config: ServerConfig,
    workspace: PathBuf,
) -> (String, tokio::task::JoinHandle<()>) {
    let client = reqwest::Client::new();
    let config = std::sync::Arc::new(config);
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let state = crate::routes::AppState::new(config, validator, client, workspace, None)
        .expect("app state");
    let app = crate::routes::router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{address}"), handle)
}

/// Undo of a change no save took (a turn's edits a Stop left unsaved): the
/// files go back as `HEAD` has them, and what the revert undoes is kept on
/// an `undone` recovery ref the next publish pushes, so History lists it
/// under Unsaved work. The process hosting the origin is told which files
/// changed, so it can picture the site again. A revert that does not ask to
/// keep keeps nothing, as before.
#[tokio::test(flavor = "multi_thread")]
async fn a_revert_keeps_what_it_undoes_when_asked() {
    let sc = Scenario::new(Options::default());
    let told = std::sync::Arc::new(std::sync::Mutex::new(
        Vec::<crate::routes::FilesReverted>::new(),
    ));
    let client = reqwest::Client::new();
    let config = std::sync::Arc::new(sc.config.clone());
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let mut state =
        crate::routes::AppState::new(config, validator, client.clone(), sc.ws.clone(), None)
            .expect("app state");
    let sink = told.clone();
    state.files_reverted = Some(std::sync::Arc::new(move |reverted| {
        sink.lock().unwrap().push(reverted);
    }));
    let app = crate::routes::router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    sc.write("README.md", b"one\nBEFORE YOU GO\ntwo\n");
    sc.write("notes/plan.md", b"made by the stopped turn\n");
    let response = client
        .post(format!("{base}/git/revert"))
        .json(&serde_json::json!({ "paths": ["README.md", "notes/plan.md"], "keep": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["reverted"], serde_json::json!(["README.md"]), "{body}");
    assert_eq!(
        body["removed"],
        serde_json::json!(["notes/plan.md"]),
        "{body}"
    );
    // The files are as the saved version has them, and nothing is staged.
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("notes/plan.md"), None);
    assert_eq!(sc.status(), "");
    // What the revert undid is kept, locally until the next publish.
    let kept = body["kept"]["ref"].as_str().expect("kept ref");
    assert!(
        kept.starts_with(&format!("{LOCAL_RECOVERY_ROOT}/")),
        "{kept}"
    );
    assert!(kept.contains("-undone-"), "{kept}");
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{kept}:README.md")]),
        "one\nBEFORE YOU GO\ntwo"
    );
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{kept}:notes/plan.md")]),
        "made by the stopped turn"
    );
    assert_eq!(
        *told.lock().unwrap(),
        vec![crate::routes::FilesReverted {
            project_id: sc.config.project_id,
            workspace_root: sc.ws.clone(),
            paths: vec!["README.md".to_string(), "notes/plan.md".to_string()],
        }]
    );
    // The next save pushes it, where History lists it.
    sc.write("other.md", b"a later turn\n");
    sc.publish_paths(&["other.md"]);
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert!(pushed[0].0.contains("-undone-"), "{pushed:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].0, "README.md").as_deref(),
        Some("one\nBEFORE YOU GO\ntwo\n")
    );
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));

    // Without `keep`, nothing is kept.
    sc.write("doc.md", b"an unsaved edit\n");
    let response = client
        .post(format!("{base}/git/revert"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    let body: serde_json::Value = response.json().await.unwrap();
    assert!(body["kept"].is_null(), "{body}");
    assert_eq!(
        sc.disk("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n")
    );
    assert_eq!(sc.local_refs(&format!("{LOCAL_RECOVERY_ROOT}/")).len(), 0);
    // Nothing to keep when the files already read as `HEAD` has them.
    let response = client
        .post(format!("{base}/git/revert"))
        .json(&serde_json::json!({ "paths": ["doc.md"], "keep": true }))
        .send()
        .await
        .unwrap();
    let body: serde_json::Value = response.json().await.unwrap();
    assert!(body["kept"].is_null(), "{body}");
    server.abort();
}

/// Undo of a stopped turn's unsaved change sends what the turn left in each
/// file (`expected`, its report's blob ids). The revert puts back only work
/// the files still hold as the turn left it: a file changed since (a later
/// turn, a person's own edit) refuses the whole revert, and nothing moves;
/// a file that reads as `HEAD` has it is left alone. With `keep`, a file a
/// save never keeps is refused, not put back unkept.
#[tokio::test(flavor = "multi_thread")]
async fn a_revert_puts_back_only_what_the_turn_left() {
    let sc = Scenario::new(Options::default());
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let blob = crate::workspace_git::blob_oid;
    let turn_readme = b"one\nBEFORE YOU GO\ntwo\n".as_slice();
    let turn_plan = b"made by the stopped turn\n".as_slice();
    let left = serde_json::json!({
        "README.md": blob(turn_readme),
        "notes/plan.md": blob(turn_plan),
    });
    let revert = |body: serde_json::Value| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let response = client
                .post(format!("{base}/git/revert"))
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = response.status();
            (status, response.json::<serde_json::Value>().await.unwrap())
        }
    };

    // A later turn changed README.md after the stopped one: nothing moves.
    sc.write("README.md", b"one\nBEFORE YOU GO\ntwo\nA LATER TURN\n");
    sc.write("notes/plan.md", turn_plan);
    let (status, body) = revert(serde_json::json!({
        "paths": ["README.md", "notes/plan.md"],
        "keep": true,
        "expected": left,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "head_moved", "{body}");
    assert_eq!(body["paths"], serde_json::json!(["README.md"]), "{body}");
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\nBEFORE YOU GO\ntwo\nA LATER TURN\n")
    );
    assert_eq!(
        sc.disk("notes/plan.md").as_deref(),
        Some("made by the stopped turn\n")
    );
    assert_eq!(sc.local_refs(&format!("{LOCAL_RECOVERY_ROOT}/")).len(), 0);

    // As the turn left them: both go back, and what they held is kept.
    sc.write("README.md", turn_readme);
    let (status, body) = revert(serde_json::json!({
        "paths": ["README.md", "notes/plan.md"],
        "keep": true,
        "expected": left,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["reverted"], serde_json::json!(["README.md"]), "{body}");
    assert_eq!(
        body["removed"],
        serde_json::json!(["notes/plan.md"]),
        "{body}"
    );
    assert!(body["kept"]["ref"].as_str().is_some(), "{body}");
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("notes/plan.md"), None);

    // Asked again, the files read as `HEAD` has them: nothing is left of
    // the change, so nothing is put back or kept.
    let (status, body) = revert(serde_json::json!({
        "paths": ["README.md", "notes/plan.md"],
        "keep": true,
        "expected": left,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["reverted"], serde_json::json!([]), "{body}");
    assert_eq!(body["removed"], serde_json::json!([]), "{body}");
    assert!(body["kept"].is_null(), "{body}");

    // A secret file is never put back unkept.
    sc.write("site/.env", b"TOKEN=from-the-turn\n");
    let (status, body) = revert(serde_json::json!({
        "paths": ["site/.env"],
        "keep": true,
        "expected": { "site/.env": blob(b"TOKEN=from-the-turn\n") },
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["code"], "excluded_path", "{body}");
    assert_eq!(
        sc.disk("site/.env").as_deref(),
        Some("TOKEN=from-the-turn\n")
    );

    // `expected` names every path of the revert.
    sc.write("README.md", turn_readme);
    let (status, _) = revert(serde_json::json!({
        "paths": ["README.md", "doc.md"],
        "expected": { "README.md": blob(turn_readme) },
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\nBEFORE YOU GO\ntwo\n")
    );
    server.abort();
}

/// The chat's next turn puts a stopped turn's unsaved change back before it
/// changes anything, through the process hosting the origin and without a
/// request: what the change's own Undo does. The files that still hold what
/// the turn left go back as `HEAD` has them, what they held is kept on an
/// `undone` recovery ref, and the process is told which files changed. A
/// file the person changed since refuses the whole of it, and nothing moves;
/// a file a save never keeps is left as it is.
#[tokio::test(flavor = "multi_thread")]
async fn the_hosting_process_puts_a_stopped_turns_unsaved_change_back() {
    let sc = Scenario::new(Options::default());
    let told = std::sync::Arc::new(std::sync::Mutex::new(
        Vec::<crate::routes::FilesReverted>::new(),
    ));
    let client = reqwest::Client::new();
    let config = std::sync::Arc::new(sc.config.clone());
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let mut state = crate::routes::AppState::new(config, validator, client, sc.ws.clone(), None)
        .expect("app state");
    let sink = told.clone();
    state.files_reverted = Some(std::sync::Arc::new(move |reverted| {
        sink.lock().unwrap().push(reverted);
    }));
    let blob = crate::workspace_git::blob_oid;
    let turn_readme = b"one\nBEFORE YOU GO\ntwo\n".as_slice();
    let turn_plan = b"made by the stopped turn\n".as_slice();
    let left = std::collections::BTreeMap::from([
        ("README.md".to_string(), Some(blob(turn_readme))),
        ("notes/plan.md".to_string(), Some(blob(turn_plan))),
        // A secret file the turn wrote: no save keeps it, so it stays.
        (
            "site/.env".to_string(),
            Some(blob(b"TOKEN=from-the-turn\n")),
        ),
    ]);
    sc.write("notes/plan.md", turn_plan);
    sc.write("site/.env", b"TOKEN=from-the-turn\n");

    // The person changed README.md after the Stop: nothing moves.
    sc.write("README.md", b"one\nBEFORE YOU GO\ntwo\nMY OWN LINE\n");
    let refused = crate::routes::put_back_unsaved(&state, left.clone())
        .await
        .expect_err("a file changed since the turn left it");
    assert!(
        matches!(
            &refused,
            crate::error::OriginError::ConflictPaths { code: "head_moved", paths, .. }
                if paths == &["README.md".to_string()]
        ),
        "{refused:?}"
    );
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\nBEFORE YOU GO\ntwo\nMY OWN LINE\n")
    );
    assert_eq!(
        sc.disk("notes/plan.md").as_deref(),
        Some("made by the stopped turn\n")
    );
    assert_eq!(sc.local_refs(&format!("{LOCAL_RECOVERY_ROOT}/")).len(), 0);
    assert!(told.lock().unwrap().is_empty());

    // As the turn left them: both go back, and what they held is kept.
    sc.write("README.md", turn_readme);
    let summary = crate::routes::put_back_unsaved(&state, left.clone())
        .await
        .expect("put back");
    assert_eq!(summary.reverted, ["README.md"]);
    assert_eq!(summary.removed, ["notes/plan.md"]);
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("notes/plan.md"), None);
    assert_eq!(
        sc.disk("site/.env").as_deref(),
        Some("TOKEN=from-the-turn\n")
    );
    let kept = sc.local_refs(&format!("{LOCAL_RECOVERY_ROOT}/"));
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert!(kept[0].0.contains("-undone-"), "{kept:?}");
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{}:README.md", kept[0].0)]),
        "one\nBEFORE YOU GO\ntwo"
    );
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{}:notes/plan.md", kept[0].0)]),
        "made by the stopped turn"
    );
    assert_eq!(
        *told.lock().unwrap(),
        vec![crate::routes::FilesReverted {
            project_id: sc.config.project_id,
            workspace_root: sc.ws.clone(),
            paths: vec!["README.md".to_string(), "notes/plan.md".to_string()],
        }]
    );

    // The next turn's save holds only its own change, and pushes what was
    // kept to where History lists it.
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nTHE NEXT TURN\n");
    sc.publish_paths(&["README.md"]);
    assert_eq!(
        sc.remote_file("README.md").as_deref(),
        Some("one\ntwo\nthree\nfour\nfive\nTHE NEXT TURN\n")
    );
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].0, "README.md").as_deref(),
        Some("one\nBEFORE YOU GO\ntwo\n")
    );

    // Asked again, no file holds the change any more: nothing moves.
    let summary = crate::routes::put_back_unsaved(&state, left)
        .await
        .expect("nothing left to put back");
    assert!(summary.reverted.is_empty() && summary.removed.is_empty());
    assert_eq!(told.lock().unwrap().len(), 1);
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\ntwo\nthree\nfour\nfive\nTHE NEXT TURN\n")
    );
}

/// A Claude Code turn that worked in a folder of its own
/// (docs/Local-Engine-Turns.md 11.23). The process hosting the origin keeps
/// the turn's copies of files the working folder changed meanwhile on a
/// `conflict` recovery ref, from the turn's folder, leaving the working
/// folder as it is; and it puts a turn's changes into the working folder
/// unsaved, each only while the folder still holds what the turn began from.
/// The origin's own `.instafy/` and a secret file never reach either.
#[tokio::test(flavor = "multi_thread")]
async fn the_hosting_process_keeps_and_puts_a_turn_folders_changes() {
    let sc = Scenario::new(Options::default());
    let client = reqwest::Client::new();
    let config = std::sync::Arc::new(sc.config.clone());
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let state = crate::routes::AppState::new(config, validator, client, sc.ws.clone(), None)
        .expect("app state");
    let blob = crate::workspace_git::blob_oid;
    let turn = tempfile::tempdir().expect("turn folder");
    write(turn.path(), "README.md", b"one\nTHE TURN'S\nthree\n");
    write(turn.path(), "notes/new.md", b"made by the turn\n");
    write(turn.path(), "site/.env", b"TOKEN=from-the-turn\n");

    // Kept from the turn's folder: the working folder stays as it is.
    let kept = crate::routes::keep_turn_folder_copies(
        &state,
        turn.path().to_path_buf(),
        vec![
            "README.md".to_string(),
            "notes/new.md".to_string(),
            ".instafy/agent/x".to_string(),
            "site/.env".to_string(),
        ],
    )
    .await
    .expect("keep")
    .expect("something to keep");
    assert_eq!(kept.kind, crate::recovery::RecoveryKind::Conflict);
    assert!(kept.reference.contains("-conflict-"), "{kept:?}");
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("notes/new.md"), None);
    assert_eq!(
        ig(&sc.ws, &["show", &format!("{}:README.md", kept.reference)]),
        "one\nTHE TURN'S\nthree"
    );
    assert_eq!(
        ig(
            &sc.ws,
            &["show", &format!("{}:notes/new.md", kept.reference)]
        ),
        "made by the turn"
    );
    let kept_paths = ig(&sc.ws, &["ls-tree", "-r", "--name-only", &kept.reference]);
    assert!(kept_paths.contains("notes/new.md"), "{kept_paths}");
    assert!(
        !kept_paths.contains("site/.env"),
        "a secret file is never kept: {kept_paths}"
    );
    assert!(!kept_paths.contains(".instafy"), "{kept_paths}");
    // Tracked files and HEAD stay as they were; older git also lists the untracked `.instafy/`.
    assert_eq!(
        ig(&sc.ws, &["status", "--porcelain", "--untracked-files=no"]),
        "",
        "nothing moved"
    );

    // Put in unsaved, while the folder holds what the turn began from. What
    // can run there stays so.
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt as _;
    #[cfg(unix)]
    fs::set_permissions(sc.ws.join("README.md"), fs::Permissions::from_mode(0o755)).unwrap();
    let put = crate::routes::put_turn_changes_unsaved(
        &state,
        vec![
            (
                "README.md".to_string(),
                Some(b"one\nTHE TURN'S\nthree\n".to_vec()),
            ),
            (
                "notes/new.md".to_string(),
                Some(b"made by the turn\n".to_vec()),
            ),
            (".instafy/agent/x".to_string(), Some(b"no\n".to_vec())),
        ],
        std::collections::BTreeMap::from([
            ("README.md".to_string(), Some(blob(README.as_bytes()))),
            ("notes/new.md".to_string(), None),
        ]),
    )
    .await
    .expect("put");
    assert_eq!(put.put, ["README.md", "notes/new.md"]);
    assert!(put.changed.is_empty(), "{put:?}");
    #[cfg(unix)]
    {
        let mode = fs::metadata(sc.ws.join("README.md")).unwrap().permissions();
        assert_eq!(mode.mode() & 0o111, 0o111);
    }
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\nTHE TURN'S\nthree\n")
    );
    assert_eq!(
        sc.disk("notes/new.md").as_deref(),
        Some("made by the turn\n")
    );
    assert_eq!(sc.disk(".instafy/agent/x"), None);

    // A file the folder changed since is left alone; a removal goes in.
    sc.write("README.md", b"the person's own\n");
    let put = crate::routes::put_turn_changes_unsaved(
        &state,
        vec![
            ("README.md".to_string(), Some(b"again\n".to_vec())),
            ("notes/new.md".to_string(), None),
        ],
        std::collections::BTreeMap::from([
            ("README.md".to_string(), Some(blob(README.as_bytes()))),
            (
                "notes/new.md".to_string(),
                Some(blob(b"made by the turn\n")),
            ),
        ]),
    )
    .await
    .expect("put");
    assert_eq!(put.put, ["notes/new.md"]);
    assert_eq!(put.changed, ["README.md"]);
    assert_eq!(sc.disk("README.md").as_deref(), Some("the person's own\n"));
    assert_eq!(sc.disk("notes/new.md"), None);

    // So is one that changes while the others go in.
    let edited = "z-edited-as-a-turn-is-put-in.md";
    sc.write(edited, b"old\n");
    let path = sc.ws.join(edited);
    crate::exchange::second_hand::acts_at(edited, move |moment| {
        if moment == 0 {
            fs::write(&path, b"the person's own\n").unwrap();
        }
    });
    let put = crate::routes::put_turn_changes_unsaved(
        &state,
        vec![
            ("notes/new.md".to_string(), Some(b"again\n".to_vec())),
            (edited.to_string(), Some(b"again\n".to_vec())),
        ],
        std::collections::BTreeMap::from([
            ("notes/new.md".to_string(), None),
            (edited.to_string(), Some(blob(b"old\n"))),
        ]),
    )
    .await
    .expect("put");
    assert_eq!(put.put, ["notes/new.md"]);
    assert_eq!(put.changed, [edited]);
    assert_eq!(sc.disk(edited).as_deref(), Some("the person's own\n"));
    assert_eq!(sc.disk("notes/new.md").as_deref(), Some("again\n"));
}

/// Undo of a saved change: the saved revert lands on canonical `main` from
/// another origin, and `/git/revert {saved}` brings this checkout to it, so
/// the page this machine serves loses the change at once. The checkout
/// moves as a read-only refresh moves it: every local edit stays, a local
/// edit in the way of the move keeps the checkout where it is, and nothing
/// is pushed. The files the move changed are told to the process hosting
/// the origin, which pictures their sites again.
#[tokio::test(flavor = "multi_thread")]
async fn a_saved_undo_brings_the_folder_to_the_new_saved_version() {
    let sc = Scenario::new(Options::default());
    let told = std::sync::Arc::new(std::sync::Mutex::new(
        Vec::<crate::routes::FilesReverted>::new(),
    ));
    let client = reqwest::Client::new();
    let config = std::sync::Arc::new(sc.config.clone());
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let mut state =
        crate::routes::AppState::new(config, validator, client.clone(), sc.ws.clone(), None)
            .expect("app state");
    let sink = told.clone();
    state.files_reverted = Some(std::sync::Arc::new(move |reverted| {
        sink.lock().unwrap().push(reverted);
    }));
    let app = crate::routes::router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let revert = |body: serde_json::Value| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let response = client
                .post(format!("{base}/git/revert"))
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = response.status();
            (status, response.json::<serde_json::Value>().await.unwrap())
        }
    };

    // A turn's change is saved from this folder.
    sc.write("README.md", b"one\ntwo\nBEFORE YOU GO\nthree\nfour\nfive\n");
    sc.write("site/new.md", b"a page the turn made\n");
    let change = sc
        .publish_paths(&["README.md", "site/new.md"])
        .rev
        .expect("saved");
    // Another chat's turn is still editing another file here.
    sc.write("notes.md", b"a running turn's edit\n");
    // The saved Undo lands on canonical from another origin.
    let undone = sc.push_other(
        &[
            ("README.md", Some(README.as_bytes())),
            ("site/new.md", None),
        ],
        "Revert",
    );
    assert_eq!(sc.head(), change);

    // `saved` goes with neither `keep` nor `expected`.
    let (status, _) = revert(serde_json::json!({
        "paths": ["README.md"], "saved": undone, "keep": true,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);

    let (status, body) = revert(serde_json::json!({
        "paths": ["README.md", "site/new.md"],
        "saved": undone,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["moved"], true, "{body}");
    assert_eq!(body["reverted"], serde_json::json!(["README.md"]), "{body}");
    assert_eq!(
        body["removed"],
        serde_json::json!(["site/new.md"]),
        "{body}"
    );
    assert_eq!(sc.head(), undone);
    assert_eq!(sc.disk("README.md").as_deref(), Some(README));
    assert_eq!(sc.disk("site/new.md"), None);
    // The running turn's edit stays, and nothing was pushed.
    assert_eq!(
        sc.disk("notes.md").as_deref(),
        Some("a running turn's edit\n")
    );
    assert_eq!(sc.main(), undone);
    assert_eq!(
        *told.lock().unwrap(),
        vec![crate::routes::FilesReverted {
            project_id: sc.config.project_id,
            workspace_root: sc.ws.clone(),
            paths: vec!["README.md".to_string(), "site/new.md".to_string()],
        }]
    );

    // A local edit in the way of the move: the checkout stays where it is
    // and the edit is kept.
    sc.write("README.md", b"one\ntwo\nAGAIN\nthree\nfour\nfive\n");
    let again = sc.publish_paths(&["README.md"]).rev.expect("saved again");
    sc.write(
        "README.md",
        b"one\ntwo\nAGAIN\nthree\nfour\nfive\nsomeone's edit\n",
    );
    let undone_again = sc.push_other(&[("README.md", Some(README.as_bytes()))], "Revert again");
    let (status, body) = revert(serde_json::json!({
        "paths": ["README.md"],
        "saved": undone_again,
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["moved"], false, "{body}");
    assert_eq!(body["reverted"], serde_json::json!([]), "{body}");
    assert_eq!(sc.head(), again);
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("one\ntwo\nAGAIN\nthree\nfour\nfive\nsomeone's edit\n")
    );
    assert_eq!(told.lock().unwrap().len(), 1);
    server.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_route_reports_conflicts_refusals_and_refresh() {
    let sc = Scenario::new(Options::default());
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();

    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.write("feature.rs", b"fn feature() {}\n");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "user",
    );
    let response = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["README.md", "feature.rs"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["gitSyncStatus"], "partial");
    assert_eq!(body["conflictedPaths"], serde_json::json!(["README.md"]));
    assert!(body["recoveryRef"].as_str().unwrap().contains("-conflict-"));
    assert_eq!(body["rev"].as_str(), Some(sc.main().as_str()));
    assert!(body["baseRev"].is_string());

    let hook = sc.remote.join("hooks").join("pre-receive");
    install_script(&hook, "#!/bin/sh\necho 'closed' >&2\nexit 1\n");
    sc.write("x.rs", b"fn x() {}\n");
    let response = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["x.rs"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::CONFLICT);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "not_saved");
    assert_eq!(body["gitSyncStatus"], "unpublished");
    assert!(body["error"].as_str().unwrap().starts_with("Not saved"));
    assert!(body["recoveryRef"]
        .as_str()
        .unwrap()
        .contains("-unpublished-"));
    fs::remove_file(&hook).unwrap();

    let response = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "mode": "refresh" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["gitSyncStatus"], "published", "{body}");
    assert_eq!(sc.remote_file("x.rs").as_deref(), Some("fn x() {}\n"));

    let response = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "mode": "refresh", "paths": ["x.rs"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);

    sc.write("left.txt", b"left over\n");
    let response = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["unpushedRefs"], 0, "{body}");
    assert_eq!(body["recoveryRefs"].as_array().unwrap().len(), 1, "{body}");
    assert!(sc.remote_file("left.txt").is_none());
    server.abort();
}

/// A single-tenant origin behind a stub controller, as a turn's runtime saves
/// to it: `writer` is an fs.write token under one workspace lease, `other`
/// one under another lease. `state` is the state its routes share.
struct SaveOrigin {
    controller: StubController,
    base: String,
    server: tokio::task::JoinHandle<()>,
    state: crate::routes::AppState,
    writer: String,
    other: String,
}

impl SaveOrigin {
    async fn start(sc: &Scenario) -> Self {
        let lease_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let runtime_id = Uuid::new_v4();
        let controller =
            StubController::start(sc.config.project_id, lease_id, user_id, runtime_id).await;
        let mut config = sc.config.clone();
        config.skip_auth = false;
        config.controller_base_url = Url::parse(&controller.base).unwrap();
        config.jwks_url =
            Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
        config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
        let writer = controller.origin_token(&config, lease_id, user_id, runtime_id);
        let other = controller.origin_token(&config, Uuid::new_v4(), user_id, runtime_id);
        let client = reqwest::Client::new();
        let config = std::sync::Arc::new(config);
        let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
        let state = crate::routes::AppState::new(config, validator, client, sc.ws.clone(), None)
            .expect("app state");
        let app = crate::routes::router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            controller,
            base,
            server,
            state,
            writer,
            other,
        }
    }

    /// `POST /git/sync` with `body`, as `token`'s holder: its status and body.
    async fn sync(
        &self,
        client: &reqwest::Client,
        token: &str,
        body: serde_json::Value,
    ) -> (reqwest::StatusCode, serde_json::Value) {
        let response = client
            .post(format!("{}/git/sync", self.base))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = response.status();
        (
            status,
            response.json().await.unwrap_or(serde_json::Value::Null),
        )
    }

    /// `/git/sync/status` for the save `save_id`, as `token`'s holder asks
    /// it: its status and body.
    async fn answer_again(
        &self,
        client: &reqwest::Client,
        token: &str,
        save_id: &str,
    ) -> (reqwest::StatusCode, serde_json::Value) {
        let response = client
            .post(format!("{}/git/sync/status", self.base))
            .bearer_auth(token)
            .json(&serde_json::json!({ "saveId": save_id }))
            .send()
            .await
            .unwrap();
        let status = response.status();
        (
            status,
            response.json().await.unwrap_or(serde_json::Value::Null),
        )
    }

    fn stop(self) {
        self.server.abort();
        self.controller.server.abort();
    }
}

/// A caller that stopped waiting for a save (a turn's runtime, under load)
/// asks for its answer again: `/git/sync/status` answers as that save did, a
/// save that kept nothing on `main` included, and gives another lease's
/// caller nothing. Asking changes nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_saves_answer_is_given_again_to_its_own_lease_only() {
    let sc = Scenario::new(Options::default());
    let origin = SaveOrigin::start(&sc).await;
    let client = reqwest::Client::new();

    let (status, body) = origin
        .answer_again(&client, &origin.writer, "notes-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], crate::routes::NO_SYNC_ANSWER_CODE, "{body}");

    sc.write("notes.md", b"saved\n");
    let (status, saved) = origin
        .sync(
            &client,
            &origin.writer,
            serde_json::json!({
                "paths": ["notes.md"],
                "message": "Save the notes",
                "saveId": "notes-save",
            }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{saved}");
    assert_eq!(saved["gitSyncStatus"], "published", "{saved}");
    let main = sc.main();
    let (status, again) = origin
        .answer_again(&client, &origin.writer, "notes-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{again}");
    assert_eq!(again, saved);
    assert_eq!(sc.main(), main, "asking published nothing");
    let (status, body) = origin
        .answer_again(&client, &origin.other, "notes-save")
        .await;
    assert_ne!(status, reqwest::StatusCode::OK, "{body}");
    assert!(body.get("rev").is_none(), "{body}");

    let hook = sc.remote.join("hooks").join("pre-receive");
    install_script(&hook, "#!/bin/sh\necho 'closed' >&2\nexit 1\n");
    sc.write("x.rs", b"fn x() {}\n");
    let (status, refused) = origin
        .sync(
            &client,
            &origin.writer,
            serde_json::json!({ "paths": ["x.rs"], "saveId": "code-save" }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "not_saved", "{refused}");
    fs::remove_file(&hook).unwrap();
    let (status, again) = origin
        .answer_again(&client, &origin.writer, "code-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{again}");
    assert_eq!(again, refused);
    assert!(sc.remote_file("x.rs").is_none(), "asking published nothing");
    // Each save keeps its own answer.
    let (status, again) = origin
        .answer_again(&client, &origin.writer, "notes-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{again}");
    assert_eq!(again, saved);
    origin.stop();
}

/// A save whose caller gave up before its publish began (here it waits for
/// its git credential) published nothing, and asking for its answer says so:
/// never what an earlier save or refresh under the same lease answered, which
/// a job that saves again under a renewed lease would otherwise read as its
/// own (saved, at another save's version).
#[tokio::test(flavor = "multi_thread")]
async fn a_save_given_up_before_its_publish_has_no_answer_of_another() {
    let sc = Scenario::new(Options::default());
    let origin = SaveOrigin::start(&sc).await;
    let client = reqwest::Client::new();

    sc.write("notes.md", b"saved\n");
    let (status, first) = origin
        .sync(
            &client,
            &origin.writer,
            serde_json::json!({ "paths": ["notes.md"], "saveId": "first-save" }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{first}");
    let (status, refreshed) = origin
        .sync(
            &client,
            &origin.writer,
            serde_json::json!({ "mode": "refresh" }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{refreshed}");

    *origin.controller.git_write_delay.lock().unwrap() = Some(Duration::from_secs(3));
    sc.write("page.html", b"<p>later</p>\n");
    let main = sc.main();
    let gave_up = client
        .post(format!("{}/git/sync", origin.base))
        .bearer_auth(&origin.writer)
        .json(&serde_json::json!({ "paths": ["page.html"], "saveId": "later-save" }))
        .timeout(Duration::from_secs(1))
        .send()
        .await;
    assert!(
        gave_up.as_ref().is_err_and(reqwest::Error::is_timeout),
        "{gave_up:?}"
    );
    // Past the credential's wait: a publish that still ran would be done.
    tokio::time::sleep(Duration::from_secs(4)).await;

    let (status, body) = origin
        .answer_again(&client, &origin.writer, "later-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], crate::routes::NO_SYNC_ANSWER_CODE, "{body}");
    assert_eq!(
        sc.main(),
        main,
        "the save that was given up published nothing"
    );
    assert!(sc.remote_file("page.html").is_none());
    let (status, again) = origin
        .answer_again(&client, &origin.writer, "first-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{again}");
    assert_eq!(again, first);
    origin.stop();
}

/// A save still publishing when its caller gave up is waited for, and its
/// own answer comes as it ends. Once a save has answered, asking again
/// answers at once, also while something else (another save, an apply)
/// holds the workspace for longer than the asker waits.
#[tokio::test(flavor = "multi_thread")]
async fn a_saves_answer_waits_for_that_save_alone() {
    let sc = Scenario::new(Options::default());
    let origin = SaveOrigin::start(&sc).await;
    let client = reqwest::Client::new();

    let hook = sc.remote.join("hooks").join("pre-receive");
    install_script(&hook, "#!/bin/sh\nsleep 3\nexit 0\n");
    sc.write("notes.md", b"slow\n");
    let gave_up = client
        .post(format!("{}/git/sync", origin.base))
        .bearer_auth(&origin.writer)
        .json(&serde_json::json!({ "paths": ["notes.md"], "saveId": "slow-save" }))
        .timeout(Duration::from_secs(1))
        .send()
        .await;
    assert!(
        gave_up.as_ref().is_err_and(reqwest::Error::is_timeout),
        "{gave_up:?}"
    );
    let (status, answered) = origin
        .answer_again(&client, &origin.writer, "slow-save")
        .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{answered}");
    assert_eq!(answered["gitSyncStatus"], "published", "{answered}");
    assert_eq!(answered["rev"], sc.main(), "{answered}");
    assert_eq!(sc.remote_file("notes.md").as_deref(), Some("slow\n"));
    fs::remove_file(&hook).unwrap();

    let held = crate::routes::project_apply_lock(&origin.state, sc.config.project_id).await;
    let _held = held.lock_owned().await;
    let asked = Instant::now();
    let response = client
        .post(format!("{}/git/sync/status", origin.base))
        .bearer_auth(&origin.writer)
        .json(&serde_json::json!({ "saveId": "slow-save" }))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .expect("an answer while another holds the workspace");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let again: serde_json::Value = response.json().await.unwrap();
    assert_eq!(again, answered);
    assert!(
        asked.elapsed() < Duration::from_secs(5),
        "{:?}",
        asked.elapsed()
    );
    origin.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn revert_route_reverts_through_the_publish() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\ntwo\nthree\nfour\nfive\nadded\n");
    let saved = sc.publish_paths(&["README.md"]);
    let commit = saved.rev.unwrap();
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{base}/git/revert-commit"))
        .json(&serde_json::json!({ "commit": commit }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["gitSyncStatus"], "published", "{body}");
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));
    server.abort();
}

/// Desktop History pages: `skip`, up to 50 rows, `hasMore`, each row's
/// first parent and parent count, and who made it (a person's pseudonym,
/// Instafy, or someone else), in the checkout's `git log` order.
#[tokio::test(flavor = "multi_thread")]
async fn history_route_pages_a_checkout_with_parents_and_actors() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let seed = sc.head();
    sc.write("a.md", b"a\n");
    sc.agent_commit(&["a.md"], "agent work");
    sc.write("b.md", b"b\n");
    let report = publish(
        &sc.ctx(true),
        PublishRequest {
            selection: Selection::Paths(vec!["b.md".to_string()]),
            message: "Save version".to_string(),
            author: Some(GitIdentity::new("Ada Lovelace", PSEUDONYM)),
            budget: Duration::from_secs(30),
        },
    )
    .expect("publish");
    assert_eq!(report.git_sync_status, SyncStatus::Published);
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let get = |query: &str| {
        let url = format!("{base}/git/history{query}");
        let client = client.clone();
        async move {
            let response = client.get(url).send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            response.json::<serde_json::Value>().await.unwrap()
        }
    };

    let page = get("?limit=2").await;
    assert_eq!(page["hasMore"], true, "{page}");
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["subject"], "Save version");
    assert_eq!(entries[0]["authorEmail"], PSEUDONYM);
    assert_eq!(entries[0]["actor"], "user");
    assert_eq!(entries[0]["parentCount"], 1);
    assert_eq!(entries[0]["firstParent"], entries[1]["commit"]);
    assert_eq!(entries[1]["subject"], "agent work");
    assert_eq!(entries[1]["actor"], "external");

    let rest = get("?limit=2&skip=2").await;
    assert_eq!(rest["hasMore"], false, "{rest}");
    let rest = rest["entries"].as_array().unwrap();
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0]["commit"], seed.as_str());
    assert_eq!(rest[0]["parentCount"], 0);
    assert!(rest[0].get("firstParent").is_none(), "{rest:?}");
    // The seed commit's identity is an `@instafy.dev` service address.
    assert_eq!(rest[0]["actor"], "service");

    // The default page is 8 rows and a page is never longer than 50.
    for _ in 0..60 {
        sc.push_other(
            &[("count.md", Some(Uuid::new_v4().to_string().as_bytes()))],
            "more",
        );
    }
    sc.publish(Selection::None);
    assert_eq!(get("").await["entries"].as_array().unwrap().len(), 8);
    let capped = get("?limit=500").await;
    assert_eq!(capped["entries"].as_array().unwrap().len(), 50);
    assert_eq!(capped["hasMore"], true);
    server.abort();
}

/// The review of a saved version says whether it is a merge.
#[tokio::test(flavor = "multi_thread")]
async fn history_review_counts_the_parents_of_a_version() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    sc.write("mine.md", b"mine\n");
    sc.agent_commit(&["mine.md"], "local work");
    sc.push_other(&[("theirs.md", Some(b"theirs\n"))], "saved elsewhere");
    let report = sc.publish(Selection::None);
    let merge = report.rev.expect("a merge was published");
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let second = git_in(&sc.remote, &["rev-parse", &format!("{merge}^2")]);
    for (commit, parents) in [(merge.clone(), 2), (second, 1)] {
        let body: serde_json::Value = client
            .get(format!("{base}/git/history/review"))
            .query(&[("commit", commit.as_str())])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(body["parentCount"], parents, "{commit}: {body}");
    }
    server.abort();
}

/// The review's `commit` is a version id, full or abbreviated, in either
/// case. Anything else (an option such as `--output=<file>`, a name or a
/// revision expression) is answered with an error and never reaches git:
/// no file is written. `list_commit_files` refuses such a value itself.
#[tokio::test(flavor = "multi_thread")]
async fn history_review_takes_a_version_id_never_an_option() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let review = |commit: String| {
        let request = client
            .get(format!("{base}/git/history/review"))
            .query(&[("commit", commit)]);
        async move {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            response.json::<serde_json::Value>().await.unwrap()
        }
    };
    let written = sc.root.join("written-by-review.txt");
    for commit in [
        format!("--output={}", written.display()),
        "HEAD".to_string(),
        format!("{}^", sc.main()),
        "-p".to_string(),
    ] {
        let body = review(commit.clone()).await;
        assert_eq!(body["supported"], true, "{commit}: {body}");
        assert_eq!(body["entries"], serde_json::json!([]), "{commit}: {body}");
        assert!(body["error"].is_string(), "{commit}: {body}");
        assert!(body.get("parentCount").is_none(), "{commit}: {body}");
    }
    assert!(!written.exists(), "git wrote {written:?}");

    let head = sc.main();
    for commit in [
        head.clone(),
        head[..12].to_string(),
        head.to_ascii_uppercase(),
    ] {
        let body = review(commit.clone()).await;
        assert!(body.get("error").is_none(), "{commit}: {body}");
        assert_eq!(body["parentCount"], 0, "{commit}: {body}");
        let paths: Vec<&str> = body["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["path"].as_str())
            .collect();
        assert_eq!(
            paths,
            ["README.md", "doc.md", "logo.bin"],
            "{commit}: {body}"
        );
    }

    let option = format!("--output={}", written.display());
    assert!(crate::git::list_commit_files(&sc.ws, &option, None).is_err());
    assert!(!written.exists(), "git wrote {written:?}");
    server.abort();
}

/// Commit `files` (None deletes) and `links` (symlinks) on top of canonical
/// `main` in the other clone and push the commit to `reference` only.
fn push_to_ref(
    sc: &Scenario,
    files: &[(&str, Option<&[u8]>)],
    links: &[(&str, &str)],
    message: &str,
    reference: &str,
) -> String {
    git_in(&sc.other, &["fetch", "-q", "origin", "main"]);
    git_in(&sc.other, &["checkout", "-q", "--detach", "origin/main"]);
    for (path, contents) in files {
        match contents {
            Some(bytes) => write(&sc.other, path, bytes),
            None if sc.other.join(path).is_dir() => {
                fs::remove_dir_all(sc.other.join(path)).unwrap()
            }
            None => fs::remove_file(sc.other.join(path)).unwrap(),
        }
    }
    for (path, target) in links {
        std::os::unix::fs::symlink(target, sc.other.join(path)).unwrap();
    }
    // Ignored files too: work kept elsewhere may hold them.
    git_in(&sc.other, &["add", "-A", "-f"]);
    git_in(&sc.other, &["commit", "-q", "-m", message]);
    git_in(
        &sc.other,
        &["push", "-q", "origin", &format!("HEAD:{reference}")],
    );
    let commit = git_in(&sc.other, &["rev-parse", "HEAD"]);
    git_in(&sc.other, &["checkout", "-q", "-f", "main"]);
    git_in(&sc.other, &["clean", "-q", "-fd"]);
    commit
}

fn recovery_ref_name(sc: &Scenario, name: &str) -> String {
    format!(
        "refs/instafy/recovery/{}/{name}",
        sc.config.origin_id.as_hyphenated()
    )
}

/// A reserved path that a version holds (pushed by another client) is never
/// served, and never reported absent: 404 `unsupported_entry`, as on the
/// hosted gateway. One the version does not hold is 404 `not_found`.
#[tokio::test(flavor = "multi_thread")]
async fn a_reserved_path_a_version_holds_is_an_unsupported_entry() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[
            (".instafy/x", Some(b"metadata\n")),
            ("notes.md", Some(b"notes\n")),
        ],
        &[],
        "Unsaved edits",
        &reference,
    );
    assert_eq!(
        sc.recovery_file(&reference, ".instafy/x").as_deref(),
        Some("metadata\n")
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    for (route, path, code) in [
        ("files", ".instafy/x", "unsupported_entry"),
        ("raw", ".instafy/x", "unsupported_entry"),
        ("files", ".instafy", "unsupported_entry"),
        ("files", ".instafy/absent", "not_found"),
    ] {
        let response = client
            .get(format!("{base}/{route}/{path}"))
            .query(&[("ref", reference.as_str())])
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND,
            "{route} {path}"
        );
        assert_eq!(
            response
                .headers()
                .get("x-instafy-rev")
                .and_then(|value| value.to_str().ok()),
            Some(commit.as_str()),
            "{route} {path}"
        );
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["code"], code, "{route} {path}: {body}");
    }
    server.abort();
}

/// `?ref=` reads serve exactly what the recovery ref's commit holds
/// (never the folder), report the ref's tip in `X-Instafy-Rev` (also
/// on a 404) and the blob in `X-Instafy-Blob`; `?rev=` reads serve a commit
/// the checkout or canonical `main` holds, never one only a recovery ref
/// reaches.
#[tokio::test(flavor = "multi_thread")]
async fn reads_at_a_ref_or_rev_serve_the_commit_not_the_folder() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let seed = sc.head();
    let unsaved = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let kept = push_to_ref(
        &sc,
        &[
            ("README.md", Some(b"kept readme\n")),
            ("kept.md", Some(b"kept\n")),
            ("dir/a.txt", Some(b"a\n")),
        ],
        &[("link", "README.md")],
        "unsaved work",
        &unsaved,
    );
    let tagged = recovery_ref_name(&sc, "20261005T120000Z-unsaved-tagged");
    git_in(&sc.other, &["tag", "-a", "-m", "note", "kept-tag", &kept]);
    git_in(
        &sc.other,
        &[
            "push",
            "-q",
            "origin",
            &format!("refs/tags/kept-tag:{tagged}"),
        ],
    );
    let tag = git_in(&sc.other, &["rev-parse", "kept-tag"]);
    // The folder has its own edit; reads at a version never show it.
    sc.write("README.md", b"edited in the folder\n");

    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let get = |path: &str, query: Vec<(&str, String)>| {
        let request = client.get(format!("{base}{path}")).query(&query);
        async move { request.send().await.unwrap() }
    };
    let header = |response: &reqwest::Response, name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };

    let response = get("/files/README.md", vec![("ref", unsaved.clone())]).await;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        header(&response, "x-instafy-rev").as_deref(),
        Some(kept.as_str())
    );
    assert_eq!(
        header(&response, "x-instafy-blob"),
        Some(crate::workspace_git::blob_oid(b"kept readme\n"))
    );
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["content_base64"], "a2VwdCByZWFkbWUK");
    assert!(body["modified"].is_null());

    let response = get("/raw/kept.md", vec![("ref", unsaved.clone())]).await;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        header(&response, "x-instafy-rev").as_deref(),
        Some(kept.as_str())
    );
    assert!(header(&response, "content-security-policy").is_some());
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"kept\n");

    let response = get("/entries", vec![("ref", unsaved.clone())]).await;
    assert_eq!(
        header(&response, "x-instafy-rev").as_deref(),
        Some(kept.as_str())
    );
    let listing: serde_json::Value = response.json().await.unwrap();
    let names: Vec<&str> = listing
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec!["dir", "doc.md", "kept.md", "logo.bin", "README.md"]
    );
    let dir = &listing[0];
    assert_eq!(dir["kind"], "directory");
    assert_eq!(dir["hasChildren"], true);
    let readme = listing
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == "README.md")
        .unwrap();
    assert_eq!(
        readme["blobOid"].as_str(),
        Some(crate::workspace_git::blob_oid(b"kept readme\n").as_str())
    );
    let nested: serde_json::Value = get(
        "/entries",
        vec![("path", "dir".to_string()), ("ref", unsaved.clone())],
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(nested[0]["path"], "dir/a.txt");

    // Coded 404s, each naming the commit it looked at.
    for (path, code) in [
        ("/files/missing.md", "not_found"),
        ("/raw/dir/missing.txt", "not_found"),
        ("/files/link", "unsupported_entry"),
        ("/files/dir", "unsupported_entry"),
        ("/files/.instafy/x", "not_found"),
    ] {
        let response = get(path, vec![("ref", unsaved.clone())]).await;
        assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND, "{path}");
        assert_eq!(
            header(&response, "x-instafy-rev").as_deref(),
            Some(kept.as_str()),
            "{path}"
        );
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["code"], code, "{path}: {body}");
    }
    let response = get(
        "/entries",
        vec![("path", "link".to_string()), ("ref", unsaved.clone())],
    )
    .await;
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(
        response.json::<serde_json::Value>().await.unwrap()["code"],
        "unsupported_entry"
    );

    // An annotated tag ref reports its own id, which the list shows.
    let response = get("/files/kept.md", vec![("ref", tagged.clone())]).await;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        header(&response, "x-instafy-rev").as_deref(),
        Some(tag.as_str())
    );

    // A ref that does not resolve, or that is not a recovery ref, or a read
    // naming both: no version was read.
    for (query, status, code) in [
        (
            vec![(
                "ref",
                recovery_ref_name(&sc, "20261005T120000Z-unsaved-gone"),
            )],
            404,
            "rev_not_found",
        ),
        (
            vec![("ref", "refs/heads/main".to_string())],
            400,
            "invalid_ref",
        ),
        // The retired gateway salvage namespace is not unsaved work.
        (
            vec![(
                "ref",
                "refs/instafy/salvage/gateway/node-1-0123abcd".to_string(),
            )],
            400,
            "invalid_ref",
        ),
        (
            vec![("ref", unsaved.clone()), ("rev", seed.clone())],
            400,
            "invalid_ref",
        ),
        (vec![("rev", "main".to_string())], 400, "invalid_rev"),
        (vec![("rev", "0".repeat(40))], 404, "rev_not_found"),
        // A recovery commit is read through its ref only.
        (vec![("rev", kept.clone())], 404, "rev_not_found"),
    ] {
        let response = get("/files/README.md", query.clone()).await;
        assert_eq!(response.status().as_u16(), status, "{query:?}");
        assert!(header(&response, "x-instafy-rev").is_none(), "{query:?}");
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["code"], code, "{query:?}: {body}");
    }

    // `?rev=`: a commit on the checkout's branch, and a newer canonical
    // commit the branch has not moved to yet (canonical `main` is fetched).
    let response = get("/files/README.md", vec![("rev", seed.clone())]).await;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        header(&response, "x-instafy-rev").as_deref(),
        Some(seed.as_str())
    );
    let newer = sc.push_other(
        &[("README.md", Some(b"saved elsewhere\n"))],
        "saved elsewhere",
    );
    let response = get("/files/README.md", vec![("rev", newer.clone())]).await;
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["content_base64"], "c2F2ZWQgZWxzZXdoZXJlCg==");
    assert_eq!(sc.head(), seed, "the folder's branch did not move");
    assert_eq!(
        sc.disk("README.md").as_deref(),
        Some("edited in the folder\n")
    );
    // No fetch ref is left behind, and no local ref is named after a
    // recovery ref.
    assert!(sc.local_refs("refs/instafy/fetched").is_empty());
    assert!(sc.local_refs("refs/instafy/recovery").is_empty());

    // Without `rev` or `ref`, reads show the folder as before.
    let body: serde_json::Value = get("/files/README.md", vec![]).await.json().await.unwrap();
    assert_eq!(body["content_base64"], "ZWRpdGVkIGluIHRoZSBmb2xkZXIK");
    server.abort();
}

/// A diff or review of unsaved work (`ref=`) fetches the ref first, so the
/// commits it compares need not be here yet.
#[tokio::test(flavor = "multi_thread")]
async fn diffs_and_reviews_of_unsaved_work_fetch_the_ref() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let seed = sc.head();
    let reference = recovery_ref_name(&sc, "20261005T130000Z-conflict-0123456789ab");
    let kept = push_to_ref(
        &sc,
        &[("kept.md", Some(b"kept line\n"))],
        &[],
        "conflicting work",
        &reference,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let diff: serde_json::Value = client
        .get(format!("{base}/git/diff"))
        .query(&[
            ("path", "kept.md"),
            ("commit", kept.as_str()),
            ("base", seed.as_str()),
            ("ref", reference.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(diff["error"].is_null(), "{diff}");
    assert!(
        diff["diff"].as_str().unwrap().contains("+kept line"),
        "{diff}"
    );

    let review: serde_json::Value = client
        .get(format!("{base}/git/history/review"))
        .query(&[("commit", kept.as_str()), ("ref", reference.as_str())])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(review["error"].is_null(), "{review}");
    assert_eq!(review["entries"][0]["path"], "kept.md", "{review}");
    assert_eq!(review["parentCount"], 1);

    let gone = recovery_ref_name(&sc, "20261005T130000Z-conflict-gone");
    let response = client
        .get(format!("{base}/git/diff"))
        .query(&[("path", "kept.md"), ("ref", gone.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(
        response.json::<serde_json::Value>().await.unwrap()["code"],
        "rev_not_found"
    );
    server.abort();
}

async fn post_json(
    client: &reqwest::Client,
    url: String,
    body: serde_json::Value,
) -> (reqwest::StatusCode, serde_json::Value) {
    let response = client.post(url).json(&body).send().await.unwrap();
    let status = response.status();
    (
        status,
        response.json().await.unwrap_or(serde_json::Value::Null),
    )
}

/// The unsaved-work list on a Desktop checkout: every recovery ref of
/// canonical, with its kind, paths, origin and merge base with the folder's
/// branch; a restored ref that stays names the restore commit.
#[tokio::test(flavor = "multi_thread")]
async fn recovery_list_describes_unsaved_work() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let seed = sc.head();
    let unsaved = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let unsaved_commit = push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "Unsaved edits\n\nInstafy-Recovery-Kind: unsaved\nInstafy-Path: notes.md",
        &unsaved,
    );
    // Work a restore cannot all bring back: its ref stays.
    let stays = recovery_ref_name(&sc, "20261005T121500Z-unsaved-0123456789ac");
    let stays_commit = push_to_ref(
        &sc,
        &[
            ("restored.md", Some(b"restored\n")),
            (".env", Some(b"TOKEN=1\n")),
        ],
        &[],
        "Unsaved edits\n\nInstafy-Recovery-Kind: unsaved\nInstafy-Path: restored.md",
        &stays,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let list = || {
        let client = client.clone();
        let url = format!("{base}/git/recovery");
        async move {
            let response = client.get(url).send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            response.json::<serde_json::Value>().await.unwrap()["entries"]
                .as_array()
                .unwrap()
                .clone()
        }
    };
    let entries = list().await;
    assert_eq!(entries.len(), 2, "{entries:?}");
    let by_ref = |entries: &[serde_json::Value], reference: &str| {
        entries
            .iter()
            .find(|entry| entry["ref"] == reference)
            .cloned()
            .unwrap_or_else(|| panic!("{reference} not listed in {entries:?}"))
    };
    let item = by_ref(&entries, &unsaved);
    assert_eq!(item["rev"], unsaved_commit.as_str());
    assert_eq!(item["kind"], "unsaved");
    assert_eq!(item["paths"], serde_json::json!(["notes.md"]));
    assert_eq!(item["base"], seed.as_str());
    assert_eq!(item["origin"], sc.config.origin_id.to_string());
    assert!(item.get("dismissible").is_none(), "{item}");
    assert!(item.get("restoredRev").is_none(), "{item}");

    // Restoring work whose secret cannot come back keeps its ref, and the
    // list now says it was restored; a second restore has nothing left to
    // do.
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": stays, "rev": stays_commit }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    assert!(body.get("marked").is_none(), "{body}");
    let restored = body["rev"].as_str().unwrap().to_string();
    assert_eq!(restored, sc.main());
    assert_eq!(sc.remote_file("restored.md").as_deref(), Some("restored\n"));
    assert_eq!(sc.remote_refs(&stays).len(), 1);
    let item = by_ref(&list().await, &stays);
    assert_eq!(item["restoredRev"], restored.as_str(), "{item}");
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": stays }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], false, "{body}");
    assert_eq!(body["rev"], restored.as_str());

    // A trailer naming the ref in a commit the origin did not make is not
    // a restore.
    sc.push_other(
        &[("x.md", Some(b"x\n"))],
        &format!("Claim\n\nInstafy-Restored-From: {unsaved}"),
    );
    sc.publish(Selection::None);
    assert!(by_ref(&list().await, &unsaved).get("restoredRev").is_none());
    server.abort();
}

/// Only a restore marks unsaved work restored. The origin commits every
/// save as itself, so a trailer in a save's message, the restore message
/// sent as a save, or a commit with the restore subject and more text never
/// counts: saves drop the trailer, and only the exact restore message does.
#[tokio::test(flavor = "multi_thread")]
async fn a_save_message_never_marks_unsaved_work_restored() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    // A ref a restore keeps (its secret cannot come back), so the list
    // still names it after a real restore.
    let stays = recovery_ref_name(&sc, "20261005T114500Z-unsaved-0123456789aa");
    let stays_commit = push_to_ref(
        &sc,
        &[
            ("restored.md", Some(b"restored\n")),
            (".env", Some(b"TOKEN=1\n")),
        ],
        &[],
        "Unsaved edits with a secret",
        &stays,
    );
    let unsaved = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "Unsaved edits",
        &unsaved,
    );
    let other = recovery_ref_name(&sc, "20261005T121500Z-unsaved-0123456789ac");
    push_to_ref(
        &sc,
        &[("other.md", Some(b"other\n"))],
        &[],
        "Unsaved edits",
        &other,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let list = || {
        let client = client.clone();
        let url = format!("{base}/git/recovery");
        async move {
            let response = client.get(url).send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            response.json::<serde_json::Value>().await.unwrap()["entries"]
                .as_array()
                .unwrap()
                .clone()
        }
    };
    let restored_rev = |entries: &[serde_json::Value], reference: &str| {
        entries
            .iter()
            .find(|entry| entry["ref"] == reference)
            .unwrap_or_else(|| panic!("{reference} not listed in {entries:?}"))
            .get("restoredRev")
            .cloned()
    };

    // A save whose message carries the trailer.
    sc.write("unrelated.md", b"tidy\n");
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({
            "paths": ["unrelated.md"],
            "message": format!(
                "Tidy\n\nInstafy-Resolved-By: assistant\nInstafy-Restored-From: {stays}"
            ),
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    let saved = git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]);
    assert!(!saved.contains("Restored-From"), "{saved}");
    assert!(saved.contains("Instafy-Resolved-By: assistant"), "{saved}");
    // Saves whose whole message is the restore message, in any letter case.
    sc.write("another.md", b"another\n");
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({
            "message": format!("Restore unsaved work\n\ninstafy-restored-from: {unsaved}\n"),
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    sc.write("unrelated.md", b"tidy again\n");
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({
            "paths": ["unrelated.md"],
            "message": format!("Restore unsaved work\n\nInstafy-Restored-From: {unsaved}\n"),
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    // Prose that only starts with `Instafy-` is not a trailer: it stays.
    sc.write("unrelated.md", b"tidy with prose\n");
    let prose = "Instafy-style buttons on the landing page\n\nInstafy-hosted docs are linked now";
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({ "paths": ["unrelated.md"], "message": prose }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    let saved = git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]);
    assert_eq!(saved.trim_end(), prose);
    // Trailers the origin or the gateway trusts, hidden behind control
    // characters or in another letter case, through a save and an apply.
    sc.write("unrelated.md", b"tidy a third time\n");
    let hidden = format!(
        "Tidy\n\n\u{1}Instafy-Restored-From: {stays}\n\
         \t\u{1b}INSTAFY-APPLY-KEY: imp:forged\nInstafy-Apply-Fingerprint: abc\n\
         Instafy-Resolved-By: assistant\n"
    );
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({ "paths": ["unrelated.md"], "message": hidden }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    let saved = git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]);
    assert_eq!(saved.trim_end(), "Tidy\n\nInstafy-Resolved-By: assistant");
    let response = client
        .post(format!("{base}/apply-json"))
        .json(&serde_json::json!({
            "manifest": {
                "projectId": sc.config.project_id,
                "files": [{ "path": "applied.md", "size": 8 }],
                "deletes": [],
                "autoCommitAfterApply": true,
                "commitMessage": hidden,
            },
            "archiveBase64": apply_archive("applied.md", b"applied\n"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let applied = ig(&sc.ws, &["log", "-1", "--format=%B", "HEAD"]);
    assert_eq!(applied.trim_end(), "Tidy\n\nInstafy-Resolved-By: assistant");
    let (status, body) =
        post_json(&client, format!("{base}/git/sync"), serde_json::json!({})).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    let messages = git_in(&sc.remote, &["log", "--format=%B", "main"]);
    let lowered = messages.to_ascii_lowercase();
    for trailer in ["restored-from", "apply-key", "apply-fingerprint"] {
        assert!(!lowered.contains(trailer), "{trailer}: {messages}");
    }
    // A commit by the origin's own identity with the restore subject and
    // more than the one trailer.
    git_in(&sc.other, &["pull", "-q", "--ff-only", "origin", "main"]);
    git_in(
        &sc.other,
        &[
            "-c",
            "user.name=Instafy Origin",
            "-c",
            "user.email=origin@instafy.dev",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            &format!(
                "Restore unsaved work\n\nInstafy-Restored-From: {other}\nInstafy-Resolved-By: assistant"
            ),
        ],
    );
    git_in(&sc.other, &["push", "-q", "origin", "main"]);
    sc.publish(Selection::None);

    let entries = list().await;
    for reference in [stays.as_str(), unsaved.as_str(), other.as_str()] {
        assert_eq!(restored_rev(&entries, reference), None, "{reference}");
    }
    assert!(sc.remote_file("restored.md").is_none());
    assert!(sc.remote_file("notes.md").is_none());

    // A real restore still counts.
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": stays, "rev": stays_commit }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    let entries = list().await;
    assert_eq!(
        restored_rev(&entries, &stays),
        Some(serde_json::Value::String(sc.main()))
    );
    server.abort();
}

/// The publish drops the same trailers from its own message, whoever calls
/// it: a Desktop save never relies on the route alone.
#[test]
fn a_publish_drops_origin_trailers_from_its_message() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    sc.write("notes.md", b"notes\n");
    let report = publish(
        &sc.ctx(true),
        PublishRequest {
            selection: Selection::Paths(vec!["notes.md".to_string()]),
            message: format!("Restore unsaved work\n\nInstafy-Restored-From: {reference}\n"),
            author: None,
            budget: Duration::from_secs(30),
        },
    )
    .expect("publish");
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    let saved = git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]);
    assert_eq!(saved, "Restore unsaved work");
}

/// Restore on a Desktop checkout: the work lands on `main` as one commit
/// committed by the origin with an `Instafy-Restored-From` trailer, the
/// recovery ref is removed once all of it is restored or kept on request
/// (so it cannot be restored twice), a ref whose work could not all come
/// back stays, and a moved ref, a conflict or an unsaved edit in the way
/// refuses it.
#[tokio::test(flavor = "multi_thread")]
async fn restore_route_restores_unsaved_work_once() {
    let sc = Scenario::new(Options {
        desktop: true,
        seed: vec![(".gitignore", b"*.log\n".to_vec())],
        ..Options::default()
    });
    let unsaved = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let unsaved_commit = push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "Unsaved edits",
        &unsaved,
    );
    let refused = recovery_ref_name(&sc, "20261005T121500Z-unsaved-0123456789ac");
    let refused_commit = push_to_ref(
        &sc,
        &[
            ("kept.md", Some(b"kept\n")),
            (".env", Some(b"TOKEN=1\n")),
            ("debug.log", Some(b"log\n")),
            ("chat-upload-1-x.png", Some(b"png\n")),
        ],
        &[],
        "Unsaved edits with a secret",
        &refused,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let restore =
        |body: serde_json::Value| post_json(&client, format!("{base}/git/recovery/restore"), body);

    // A ref that moved since the list was read is refused.
    let (status, body) = restore(serde_json::json!({ "ref": unsaved, "rev": sc.main() })).await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "recovery_ref_moved");
    assert_eq!(body["rev"], unsaved_commit.as_str());

    // Work that cannot all come back (a secret, an ignored file) is
    // restored as far as it can be, and its ref stays for the person to
    // review or remove: nothing they did not choose to leave out is lost.
    let (status, body) =
        restore(serde_json::json!({ "ref": refused, "rev": refused_commit })).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    assert_eq!(body["gitSyncStatus"], "published");
    assert_eq!(
        body["notRestored"],
        serde_json::json!([
            { "path": ".env", "reason": "secret" },
            { "path": "chat-upload-1-x.png", "reason": "attachment" },
            { "path": "debug.log", "reason": "ignored" },
        ])
    );
    assert_eq!(sc.remote_file("kept.md").as_deref(), Some("kept\n"));
    assert!(sc.remote_file(".env").is_none());
    assert!(sc.remote_file("debug.log").is_none());
    assert_eq!(sc.remote_refs(&refused).len(), 1);
    // Restoring it again finds nothing more to bring back, adds no version
    // (its restore commit is on `main`), and keeps it.
    let main = sc.main();
    let (status, body) =
        restore(serde_json::json!({ "ref": refused, "rev": refused_commit })).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], false, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    assert_eq!(sc.main(), main);
    assert_eq!(sc.remote_refs(&refused).len(), 1);

    let (status, body) =
        restore(serde_json::json!({ "ref": unsaved, "rev": unsaved_commit })).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true);
    assert_eq!(body["refDeleted"], true);
    assert_eq!(body["gitSyncStatus"], "published");
    assert_eq!(body["notRestored"], serde_json::json!([]));
    assert_eq!(sc.remote_file("notes.md").as_deref(), Some("notes\n"));
    assert_eq!(sc.disk("notes.md").as_deref(), Some("notes\n"));
    assert!(sc.remote_refs(&unsaved).is_empty());
    let head = git_in(&sc.remote, &["log", "-1", "--format=%cn <%ce>%n%B", "main"]);
    assert!(
        head.starts_with("Instafy Origin <origin@instafy.dev>\nRestore unsaved work\n"),
        "{head}"
    );
    assert!(
        head.contains(&format!("Instafy-Restored-From: {unsaved}")),
        "{head}"
    );

    // It cannot be restored twice.
    let (status, body) =
        restore(serde_json::json!({ "ref": unsaved, "rev": unsaved_commit })).await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "recovery_ref_moved");
    let (status, body) = restore(serde_json::json!({ "ref": unsaved })).await;
    assert_eq!(status, reqwest::StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["code"], "rev_not_found");

    // Work that changed a line the saved version changed too.
    let conflicted = recovery_ref_name(&sc, "20261005T130000Z-conflict-0123456789ab");
    let conflict_commit = push_to_ref(
        &sc,
        &[
            (
                "README.md",
                Some(b"one\ntwo by the agent\nthree\nfour\nfive\n"),
            ),
            ("other.md", Some(b"other\n")),
        ],
        &[],
        "agent work",
        &conflicted,
    );
    sc.push_other(
        &[(
            "README.md",
            Some(b"one\ntwo by a person\nthree\nfour\nfive\n"),
        )],
        "saved",
    );
    sc.publish(Selection::None);
    let (status, body) = restore(serde_json::json!({ "ref": conflicted })).await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "restore_conflict");
    assert_eq!(body["paths"], serde_json::json!(["README.md"]));
    assert_eq!(body["head"], sc.head().as_str());
    // Keeping the saved version of the conflicted file restores the rest.
    let (status, body) = restore(serde_json::json!({
        "ref": conflicted,
        "rev": conflict_commit,
        "keep": ["README.md"],
    }))
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true);
    assert_eq!(
        body["notRestored"],
        serde_json::json!([{ "path": "README.md", "reason": "kept" }])
    );
    // Everything left out was left out on request: the ref goes.
    assert_eq!(body["refDeleted"], true, "{body}");
    assert!(sc.remote_refs(&conflicted).is_empty());
    assert_eq!(sc.remote_file("other.md").as_deref(), Some("other\n"));
    assert!(sc
        .remote_file("README.md")
        .unwrap()
        .contains("two by a person"));

    // An unsaved edit of a file the restore changes stays, and refuses it.
    let edits = recovery_ref_name(&sc, "20261005T140000Z-unsaved-fedcba987654");
    push_to_ref(
        &sc,
        &[("doc.md", Some(b"restored doc\n"))],
        &[],
        "doc",
        &edits,
    );
    sc.write("doc.md", b"typed in the folder\n");
    let (status, body) = restore(serde_json::json!({ "ref": edits })).await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "dirty_paths");
    assert_eq!(body["paths"], serde_json::json!(["doc.md"]));
    assert_eq!(sc.disk("doc.md").as_deref(), Some("typed in the folder\n"));
    assert_eq!(sc.remote_refs(&edits).len(), 1);

    let (status, body) = restore(serde_json::json!({ "ref": "refs/heads/main" })).await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "invalid_ref");
    server.abort();
}

/// A restore that reaches `main` only in part (the repository policy
/// refused one of its files) keeps the recovery ref: what was refused is
/// still only there. (A restore that does not reach `main` at all keeps it
/// too; see `a_restore_counts_only_once_main_has_it`.)
#[tokio::test(flavor = "multi_thread")]
async fn a_partly_published_restore_keeps_its_ref() {
    let sc = Scenario::new(Options {
        desktop: true,
        hook: true,
        hook_env: vec![("GIT_DENY_PATHS", "*.zip")],
        ..Options::default()
    });
    // Stored on canonical without the hook, as an older client could have.
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    git_in(&sc.other, &["fetch", "-q", "origin", "main"]);
    git_in(&sc.other, &["checkout", "-q", "--detach", "origin/main"]);
    write(&sc.other, "ok.md", b"ok\n");
    write(&sc.other, "data.zip", b"PK fake archive\n");
    git_in(&sc.other, &["add", "-A"]);
    git_in(&sc.other, &["commit", "-q", "-m", "Unsaved edits"]);
    let commit = git_in(&sc.other, &["rev-parse", "HEAD"]);
    git_in(
        &sc.remote,
        &[
            "fetch",
            "-q",
            sc.other.to_str().unwrap(),
            &format!("{commit}:{reference}"),
        ],
    );
    git_in(&sc.other, &["checkout", "-q", "-f", "main"]);
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();

    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": commit }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["gitSyncStatus"], "partial", "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    assert_eq!(sc.remote_file("ok.md").as_deref(), Some("ok\n"));
    assert!(sc.remote_file("data.zip").is_none());
    assert_eq!(sc.remote_refs(&reference).len(), 1);
    assert_eq!(
        sc.recovery_file(&reference, "data.zip").as_deref(),
        Some("PK fake archive\n")
    );
    server.abort();
}

/// A restore whose publish did not reach `main` is not restored yet: the
/// ref stays, the list shows no `restoredRev` until canonical `main` has
/// the restore commit, and the retry that publishes it reports
/// `committed: true` (it made the new version reach `main`).
#[tokio::test(flavor = "multi_thread")]
async fn a_restore_counts_only_once_main_has_it() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "Unsaved edits",
        &reference,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let restore = || {
        post_json(
            &client,
            format!("{base}/git/recovery/restore"),
            serde_json::json!({ "ref": reference, "rev": commit }),
        )
    };

    let hook = close_main(&sc);
    let main_before = sc.main();
    let (status, body) = restore().await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_saved", "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], false, "{body}");
    assert_eq!(sc.main(), main_before);
    assert_eq!(sc.remote_refs(&reference).len(), 1);

    let listed: serde_json::Value = client
        .get(format!("{base}/git/recovery"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["ref"] == reference.as_str())
        .cloned()
        .unwrap_or_else(|| panic!("{reference} not listed in {listed}"));
    assert!(entry.get("restoredRev").is_none(), "{entry}");

    // Once `main` takes pushes again, the retry publishes the restore.
    fs::remove_file(hook).unwrap();
    let (status, body) = restore().await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["gitSyncStatus"], "published", "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], true, "{body}");
    assert_eq!(body["rev"], sc.main().as_str());
    assert_eq!(sc.remote_file("notes.md").as_deref(), Some("notes\n"));
    let head = git_in(&sc.remote, &["log", "-1", "--format=%B", "main"]);
    assert!(head.starts_with("Restore unsaved work\n"), "{head}");
    // The retry published the first call's commit; it wrote no second one.
    assert_eq!(
        git_in(
            &sc.remote,
            &["rev-list", "--count", &format!("{main_before}..main")]
        ),
        "1"
    );
    server.abort();
}

/// Restoring the `unpublished` entry of this checkout's own save that
/// could not reach `main` publishes that save: `main` takes the work, so
/// the answer is `committed: true` (a new version), and the ref, which the
/// publish retired because its commits are on `main` now, is reported as
/// removed. The save itself is the new version: no empty restore commit
/// lands on top of it.
#[tokio::test(flavor = "multi_thread")]
async fn restoring_this_checkouts_own_unpublished_save_reports_the_new_version() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let hook = close_main(&sc);
    let main_before = sc.main();
    sc.write("draft.md", b"draft\n");
    let (status, body) = post_json(
        &client,
        format!("{base}/git/sync"),
        serde_json::json!({ "paths": ["draft.md"] }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "not_saved", "{body}");
    fs::remove_file(hook).unwrap();

    let listed: serde_json::Value = client
        .get(format!("{base}/git/recovery"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1, "{listed}");
    assert_eq!(entries[0]["kind"], "unpublished", "{listed}");
    let reference = entries[0]["ref"].as_str().unwrap().to_string();
    let rev = entries[0]["rev"].as_str().unwrap().to_string();

    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": rev }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["gitSyncStatus"], "published", "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(body["refDeleted"], true, "{body}");
    assert_eq!(body["rev"], sc.main().as_str(), "{body}");
    assert_ne!(sc.main(), main_before);
    assert_eq!(
        git_in(
            &sc.remote,
            &["log", "--format=%s", &format!("{main_before}..main")]
        ),
        "Save workspace changes"
    );
    assert_eq!(sc.remote_file("draft.md").as_deref(), Some("draft\n"));
    assert!(sc.remote_refs("refs/instafy/recovery").is_empty());
    let listed: serde_json::Value = client
        .get(format!("{base}/git/recovery"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["entries"], serde_json::json!([]), "{listed}");
    server.abort();
}

/// A restore's `keep` list is bounded: past the bound the request is
/// refused before anything is fetched or restored, so no list can hold the
/// project's apply lock for long. Within it, entries are matched by path.
#[tokio::test(flavor = "multi_thread")]
async fn a_restore_keep_list_is_bounded() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[("docs/a.md", Some(b"a\n")), ("docs2/b.md", Some(b"b\n"))],
        &[],
        "Unsaved edits",
        &reference,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let too_many: Vec<String> = (0..=crate::publish::MAX_RESTORE_KEEP_PATHS)
        .map(|index| format!("kept/{index}.md"))
        .collect();
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": commit, "keep": too_many }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(sc.remote_refs(&reference).len(), 1);
    assert!(sc.remote_file("docs/a.md").is_none());

    // At the bound it goes ahead; `docs` keeps `docs/a.md`, not `docs2/`
    // (`main` has no `docs`, so the keep chose no version of it).
    let mut keep: Vec<String> = (1..crate::publish::MAX_RESTORE_KEEP_PATHS)
        .map(|index| format!("kept/{index}.md"))
        .collect();
    keep.push("docs".to_string());
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": commit, "keep": keep }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(
        body["notRestored"],
        serde_json::json!([{ "path": "docs/a.md", "reason": "nothing_to_keep" }])
    );
    assert_eq!(sc.remote_file("docs2/b.md").as_deref(), Some("b\n"));
    assert!(sc.remote_file("docs/a.md").is_none());
    server.abort();
}

/// A restore never replaces a file of the folder that `HEAD` does not
/// track, ignored or excluded ones included: `git status` does not list
/// them, and `read-tree -m -u` replaces them without asking. A local file at
/// a path the restore writes (ignored by `.gitignore`, or excluded through
/// the checkout's `info/exclude`), a local file where it makes a folder,
/// and local files inside a folder it turns into a file are 409
/// `dirty_paths`; they, `main` and the refs stay as they were. A new file
/// next to local ones is restored, and leaves them alone.
#[tokio::test(flavor = "multi_thread")]
async fn a_restore_never_replaces_files_head_does_not_track() {
    let sc = Scenario::new(Options {
        desktop: true,
        seed: vec![
            (".gitignore", b"*.log\n".to_vec()),
            ("logs/keep.md", b"keep\n".to_vec()),
        ],
        ..Options::default()
    });
    let mut refs = Vec::new();
    for (index, files) in [
        // Stops ignoring logs and brings its own `app.log`.
        vec![
            (".gitignore", Some(&b"# nothing ignored\n"[..])),
            ("app.log", Some(&b"work log\n"[..])),
        ],
        // Agent settings, which the folder excludes through `info/exclude`.
        vec![(".codex/config.toml", Some(&b"agent = true\n"[..]))],
        // `logs` becomes a file.
        vec![("logs", None), ("logs", Some(&b"a file now\n"[..]))],
        // A folder where the folder holds an ignored file.
        vec![
            (".gitignore", Some(&b"# nothing ignored\n"[..])),
            ("trace.log/inner.md", Some(&b"inner\n"[..])),
        ],
    ]
    .into_iter()
    .enumerate()
    {
        let reference =
            recovery_ref_name(&sc, &format!("20261005T12000{index}Z-unsaved-0123456789ab"));
        let commit = push_to_ref(&sc, &files, &[], "Unsaved edits", &reference);
        git_in(&sc.other, &["clean", "-q", "-fdx"]);
        refs.push((reference, commit));
    }
    sc.write("app.log", b"the person's own log\n");
    sc.write(".codex/config.toml", b"mine = true\n");
    sc.write(".codex/other.toml", b"other = true\n");
    sc.write("logs/local.log", b"a local log\n");
    sc.write("trace.log", b"a local trace\n");
    assert_eq!(sc.status(), "", "every local file is ignored or excluded");
    let main = sc.main();
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();

    for ((reference, commit), in_the_way) in
        refs.iter()
            .zip(["app.log", ".codex/config.toml", "logs", "trace.log"])
    {
        let (status, body) = post_json(
            &client,
            format!("{base}/git/recovery/restore"),
            serde_json::json!({ "ref": reference, "rev": commit }),
        )
        .await;
        assert_eq!(
            status,
            reqwest::StatusCode::CONFLICT,
            "{in_the_way}: {body}"
        );
        assert_eq!(body["code"], "dirty_paths", "{in_the_way}: {body}");
        assert_eq!(body["paths"], serde_json::json!([in_the_way]), "{body}");
        assert_eq!(sc.main(), main, "{in_the_way}");
        assert_eq!(sc.remote_refs(reference).len(), 1, "{in_the_way}");
    }
    assert_eq!(
        sc.disk("app.log").as_deref(),
        Some("the person's own log\n")
    );
    assert_eq!(
        sc.disk(".codex/config.toml").as_deref(),
        Some("mine = true\n")
    );
    assert_eq!(sc.disk("logs/local.log").as_deref(), Some("a local log\n"));
    assert_eq!(sc.disk("logs/keep.md").as_deref(), Some("keep\n"));
    assert_eq!(sc.disk("trace.log").as_deref(), Some("a local trace\n"));

    // With the person's copy moved away, the settings come back; the other
    // local file in that folder stays.
    fs::remove_file(sc.ws.join(".codex/config.toml")).unwrap();
    let (reference, commit) = &refs[1];
    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": commit }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], true, "{body}");
    assert_eq!(
        sc.disk(".codex/config.toml").as_deref(),
        Some("agent = true\n")
    );
    assert_eq!(
        sc.disk(".codex/other.toml").as_deref(),
        Some("other = true\n")
    );
    server.abort();
}

/// Work that `main` started to ignore after it was kept cannot be restored
/// here. The restore says so and keeps the ref, the only copy of that work
/// on canonical, so the person can still review or remove it. No empty
/// restore commit is made: `main` stays where it was and the entry stays
/// pending.
#[tokio::test(flavor = "multi_thread")]
async fn restoring_work_main_now_ignores_keeps_its_ref() {
    let sc = Scenario::new(Options {
        desktop: true,
        hook: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[("notes/plan.md", Some(b"the plan\n"))],
        &[],
        "Unsaved edits\n\nInstafy-Recovery-Kind: unsaved\nInstafy-Path: notes/plan.md",
        &reference,
    );
    sc.push_other(&[(".gitignore", Some(b"notes/\n"))], "ignore notes");
    sc.publish(Selection::None);
    assert_eq!(sc.disk(".gitignore").as_deref(), Some("notes/\n"));
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let main_before = sc.main();

    let (status, body) = post_json(
        &client,
        format!("{base}/git/recovery/restore"),
        serde_json::json!({ "ref": reference, "rev": commit }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(body["committed"], false, "{body}");
    assert_eq!(
        body["notRestored"],
        serde_json::json!([{ "path": "notes/plan.md", "reason": "ignored" }])
    );
    assert_eq!(body["refDeleted"], false, "{body}");
    assert_eq!(body["rev"], main_before.as_str(), "{body}");
    assert_eq!(sc.main(), main_before);
    assert_eq!(sc.remote_refs(&reference).len(), 1);
    assert!(sc.remote_file("notes/plan.md").is_none());

    // Still listed (pending), and still readable at the ref.
    let listed: serde_json::Value = client
        .get(format!("{base}/git/recovery"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry = listed["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["ref"] == reference.as_str())
        .cloned()
        .unwrap_or_else(|| panic!("{reference} not listed in {listed}"));
    assert!(entry.get("restoredRev").is_none(), "{entry}");
    let response = client
        .get(format!("{base}/files/notes/plan.md"))
        .query(&[("ref", reference.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    server.abort();
}

/// Dismiss removes a recovery ref for everyone only while it still names
/// what the person saw.
#[tokio::test(flavor = "multi_thread")]
async fn dismiss_route_removes_unsaved_work_under_a_lease() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "edits",
        &reference,
    );
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let dismiss =
        |body: serde_json::Value| post_json(&client, format!("{base}/git/recovery/dismiss"), body);

    let (status, body) = dismiss(serde_json::json!({ "ref": reference, "rev": sc.main() })).await;
    assert_eq!(status, reqwest::StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "recovery_ref_moved");
    assert_eq!(sc.remote_refs(&reference).len(), 1);

    let (status, body) = dismiss(serde_json::json!({ "ref": reference, "rev": commit })).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(
        body,
        serde_json::json!({ "dismissed": true, "missing": false })
    );
    assert!(sc.remote_refs(&reference).is_empty());

    let (status, body) = dismiss(serde_json::json!({ "ref": reference, "rev": commit })).await;
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(
        body,
        serde_json::json!({ "dismissed": false, "missing": true })
    );

    for (body, code) in [
        (
            serde_json::json!({ "ref": "refs/heads/main", "rev": commit }),
            "invalid_ref",
        ),
        (serde_json::json!({ "ref": reference }), "invalid_rev"),
        (
            serde_json::json!({ "ref": reference, "rev": "main" }),
            "invalid_rev",
        ),
    ] {
        let (status, answer) = dismiss(body.clone()).await;
        assert_eq!(status, reqwest::StatusCode::BAD_REQUEST, "{body}: {answer}");
        assert_eq!(answer["code"], code, "{body}: {answer}");
    }
    server.abort();
}

/// Without a canonical repository there is no unsaved work to list: the
/// list answers 404, which clients read as "not supported here", like an
/// origin without the route.
#[tokio::test(flavor = "multi_thread")]
async fn unsaved_work_without_a_canonical_repository_is_unsupported() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let mut config = sc.config.clone();
    config.git_remote_url = None;
    config.git_remote_base_url = None;
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let response = reqwest::Client::new()
        .get(format!("{base}/git/recovery"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "not_supported", "{body}");
    assert!(body.get("entries").is_none(), "{body}");
    server.abort();
}

/// A path the shard refuses never keeps the rest of a stop's work local:
/// the recovery commit is pushed without it, so a drain sees nothing
/// unpushed.
#[test]
fn policy_refused_path_in_parked_work_is_left_out_and_the_rest_pushed() {
    let sc = Scenario::new(Options {
        hook: true,
        hook_env: vec![("GIT_DENY_PATHS", "*.zip")],
        ..Options::default()
    });
    sc.write("bundle.zip", b"PK fake archive\n");
    sc.write("notes.md", b"keep me\n");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(report.unpushed_refs, 0, "{report:?}");
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].0, "notes.md").as_deref(),
        Some("keep me\n")
    );
    assert!(sc.recovery_file(&pushed[0].0, "bundle.zip").is_none());
    assert_eq!(
        sc.local_refs(crate::recovery::LOCAL_RECOVERY_REJECTED_ROOT)
            .len(),
        1,
        "the refused copy stays local"
    );
    assert!(sc.ws.join("bundle.zip").exists());
}

/// More refused paths than a push is retried for still leave a stop's copy
/// in one push: the shard names them all and the copy leaves them all out.
#[test]
fn many_refused_paths_in_parked_work_are_left_out_at_once() {
    let sc = Scenario::new(Options {
        hook: true,
        hook_env: vec![("GIT_DENY_PATHS", "*.zip")],
        ..Options::default()
    });
    for index in 0..12 {
        sc.write(&format!("assets/a{index}.zip"), b"PK fake archive\n");
    }
    sc.write("notes.md", b"keep me\n");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(report.unpushed_refs, 0, "{report:?}");
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].0, "notes.md").as_deref(),
        Some("keep me\n")
    );
    for index in 0..12 {
        assert!(sc
            .recovery_file(&pushed[0].0, &format!("assets/a{index}.zip"))
            .is_none());
    }
    assert_eq!(
        sc.local_refs(crate::recovery::LOCAL_RECOVERY_REJECTED_ROOT)
            .len(),
        1,
        "one refusal named every path"
    );
}

/// r4.1: a flush with a clean tree still pushes every never-pushed local
/// recovery ref, here the one a stop without network left behind.
#[test]
fn flush_with_a_clean_tree_pushes_a_never_pushed_local_ref() {
    let sc = Scenario::new(Options::default());
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nleft over\n");
    let offline = flush(&sc.ctx(false), false).unwrap();
    assert_eq!(offline.unpushed_refs, 1, "{offline:?}");
    let name = offline.recovery_refs[0].name.clone();
    assert_eq!(offline.unpushed_ref_names, vec![name.clone()]);

    ig(&sc.ws, &["checkout", "--", "doc.md"]);
    assert!(sc.status().is_empty(), "{}", sc.status());
    let report = flush(&sc.ctx(true), false).unwrap();
    assert!(report.recovery_refs.is_empty(), "{report:?}");
    assert!(report.publish.is_none(), "{report:?}");
    assert_eq!(report.unpushed_refs, 0);
    assert!(report.unpushed_ref_names.is_empty());
    let canonical = format!("refs/instafy/recovery/{}/{name}", sc.config.origin_id);
    assert_eq!(sc.remote_refs(&canonical).len(), 1);
    assert!(sc
        .recovery_file(&canonical, "doc.md")
        .unwrap()
        .contains("left over"));
    assert_eq!(
        sc.remote_file("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n"),
        "parked work never reaches main"
    );
}

/// A Desktop folder belongs to the user: the flush route refuses it and
/// leaves the folder exactly as it is.
#[tokio::test(flavor = "multi_thread")]
async fn flush_route_refuses_a_desktop_folder() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let (base, server) = serve(&sc).await;
    let response = reqwest::Client::new()
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(sc.local_refs("refs/instafy/").is_empty());
    assert!(sc.remote_refs("refs/instafy/").is_empty());
    assert_eq!(
        sc.disk("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\nunsaved\n")
    );
    server.abort();
}

/// What the stand-in controller saw from the origin.
#[derive(Default)]
struct ControllerCalls {
    /// (bearer, requested scopes) of every git token request.
    git_tokens: Vec<(String, Vec<String>)>,
    lease_checks: Vec<String>,
}

struct StubController {
    base: String,
    calls: std::sync::Arc<std::sync::Mutex<ControllerCalls>>,
    refuse_git_write: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Answer the next git.write request only after this long.
    git_write_delay: std::sync::Arc<std::sync::Mutex<Option<Duration>>>,
    encoding_key: jsonwebtoken::EncodingKey,
    server: tokio::task::JoinHandle<()>,
}

const MACHINE_TOKEN: &str = "runtime-machine-token";

impl StubController {
    /// A controller that publishes a JWKS, answers the origin's workspace
    /// lease check for `lease`, and mints git.write only for the exact
    /// fs.write bearer `bearer()` returns; a machine credential never gets
    /// git.write, as on the real controller.
    async fn start(project_id: Uuid, lease_id: Uuid, user_id: Uuid, runtime_id: Uuid) -> Self {
        use axum::extract::{Json as AxumJson, State};
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::{get, post};
        use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
        use base64::Engine as _;
        use ring::rand::SystemRandom;
        use ring::signature::{Ed25519KeyPair, KeyPair as _};

        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let jwks = serde_json::json!({
            "keys": [{
                "kty": "OKP",
                "crv": "Ed25519",
                "alg": "EdDSA",
                "use": "sig",
                "kid": "stub-key",
                "x": URL_SAFE_NO_PAD.encode(key_pair.public_key().as_ref()),
            }]
        });
        let pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            STANDARD.encode(pkcs8.as_ref())
        );
        let encoding_key = jsonwebtoken::EncodingKey::from_ed_pem(pem.as_bytes()).unwrap();

        #[derive(Clone)]
        struct Stub {
            jwks: serde_json::Value,
            lease: serde_json::Value,
            calls: std::sync::Arc<std::sync::Mutex<ControllerCalls>>,
            refuse_git_write: std::sync::Arc<std::sync::atomic::AtomicBool>,
            git_write_delay: std::sync::Arc<std::sync::Mutex<Option<Duration>>>,
        }
        fn bearer(headers: &HeaderMap) -> String {
            headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("Bearer "))
                .unwrap_or_default()
                .to_string()
        }

        let calls = std::sync::Arc::new(std::sync::Mutex::new(ControllerCalls::default()));
        let refuse_git_write = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let git_write_delay = std::sync::Arc::new(std::sync::Mutex::new(None));
        let stub = Stub {
            jwks,
            lease: serde_json::json!({
                "lease": {
                    "leaseId": lease_id,
                    "projectId": project_id,
                    "userId": user_id,
                    "runtimeId": runtime_id,
                    "expiresAt": (chrono::Utc::now() + chrono::Duration::minutes(5)).to_rfc3339(),
                }
            }),
            calls: calls.clone(),
            refuse_git_write: refuse_git_write.clone(),
            git_write_delay: git_write_delay.clone(),
        };
        let app = axum::Router::new()
            .route(
                "/.well-known/jwks.json",
                get(|State(stub): State<Stub>| async move { AxumJson(stub.jwks) }),
            )
            .route(
                "/projects/:project_id/lease",
                get(|State(stub): State<Stub>, headers: HeaderMap| async move {
                    let bearer = bearer(&headers);
                    stub.calls.lock().unwrap().lease_checks.push(bearer.clone());
                    if bearer == MACHINE_TOKEN || bearer.is_empty() {
                        return Err(StatusCode::UNAUTHORIZED);
                    }
                    Ok(AxumJson(stub.lease))
                }),
            )
            .route(
                "/projects/:project_id/git/access_token",
                post(
                    |State(stub): State<Stub>,
                     headers: HeaderMap,
                     AxumJson(body): AxumJson<serde_json::Value>| async move {
                        let bearer = bearer(&headers);
                        let scopes: Vec<String> = body["scopes"]
                            .as_array()
                            .map(|scopes| {
                                scopes
                                    .iter()
                                    .filter_map(|scope| scope.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default();
                        let write = scopes.iter().any(|scope| scope == "git.write");
                        stub.calls
                            .lock()
                            .unwrap()
                            .git_tokens
                            .push((bearer.clone(), scopes));
                        if write && bearer == MACHINE_TOKEN {
                            return Err(StatusCode::FORBIDDEN);
                        }
                        let delay = if write {
                            stub.git_write_delay.lock().unwrap().take()
                        } else {
                            None
                        };
                        if let Some(delay) = delay {
                            tokio::time::sleep(delay).await;
                        }
                        if write
                            && stub
                                .refuse_git_write
                                .load(std::sync::atomic::Ordering::SeqCst)
                        {
                            return Err(StatusCode::UNAUTHORIZED);
                        }
                        Ok(AxumJson(serde_json::json!({
                            "token": "minted-git-token",
                            "expiresIn": 60,
                        })))
                    },
                ),
            )
            .with_state(stub);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        StubController {
            base,
            calls,
            refuse_git_write,
            git_write_delay,
            encoding_key,
            server,
        }
    }

    /// The save-only permission the controller's own stop path issues when
    /// nobody holds a workspace lease: scope `workspace.flush`, bound to the
    /// runtime generation (`lease_id` is the runtime lease), in the space
    /// owner's name.
    fn save_grant_token(
        &self,
        config: &ServerConfig,
        owner: Uuid,
        runtime_id: Uuid,
        runtime_lease_id: Uuid,
    ) -> String {
        let now = chrono::Utc::now().timestamp();
        let header = jsonwebtoken::Header {
            kid: Some("stub-key".to_string()),
            ..jsonwebtoken::Header::new(jsonwebtoken::Algorithm::EdDSA)
        };
        jsonwebtoken::encode(
            &header,
            &serde_json::json!({
                "aud": config.origin_id.to_string(),
                "sub": owner.to_string(),
                "project_id": config.project_id.to_string(),
                "origin_id": config.origin_id.to_string(),
                "runtime_id": runtime_id.to_string(),
                "protocol": "http",
                "scopes": [crate::routes::PRE_STOP_SAVE_SCOPE],
                "lease_id": runtime_lease_id.to_string(),
                "iat": now,
                "exp": now + 60,
            }),
            &self.encoding_key,
        )
        .unwrap()
    }

    /// The save-only grant the controller issues to a running write job for
    /// the working folder's rolling save: scope `workspace.persist`, bound to
    /// the job's run and runtime generation, for this origin.
    fn persist_grant(
        &self,
        config: &ServerConfig,
        user: Uuid,
        runtime_id: Uuid,
        runtime_lease_id: Uuid,
    ) -> String {
        let now = chrono::Utc::now().timestamp();
        let header = jsonwebtoken::Header {
            kid: Some("stub-key".to_string()),
            ..jsonwebtoken::Header::new(jsonwebtoken::Algorithm::EdDSA)
        };
        jsonwebtoken::encode(
            &header,
            &serde_json::json!({
                "aud": config.origin_id.to_string(),
                "sub": user.to_string(),
                "project_id": config.project_id.to_string(),
                "origin_id": config.origin_id.to_string(),
                "runtime_id": runtime_id.to_string(),
                "run_id": Uuid::new_v4().to_string(),
                "protocol": "http",
                "scopes": [crate::routes::WORKSPACE_PERSIST_SCOPE],
                "lease_id": runtime_lease_id.to_string(),
                "iat": now,
                "exp": now + 60,
            }),
            &self.encoding_key,
        )
        .unwrap()
    }

    /// The short-lived fs.write origin token the controller mints for the
    /// workspace lease holder before a stop.
    fn origin_token(
        &self,
        config: &ServerConfig,
        lease_id: Uuid,
        user_id: Uuid,
        runtime_id: Uuid,
    ) -> String {
        self.origin_token_with(config, lease_id, user_id, runtime_id, serde_json::json!({}))
    }

    /// [`Self::origin_token`] with `extra` claims added (an author, a run).
    fn origin_token_with(
        &self,
        config: &ServerConfig,
        lease_id: Uuid,
        user_id: Uuid,
        runtime_id: Uuid,
        extra: serde_json::Value,
    ) -> String {
        let now = chrono::Utc::now().timestamp();
        let header = jsonwebtoken::Header {
            kid: Some("stub-key".to_string()),
            ..jsonwebtoken::Header::new(jsonwebtoken::Algorithm::EdDSA)
        };
        let mut claims = serde_json::json!({
            "aud": config.origin_id.to_string(),
            "sub": user_id.to_string(),
            "project_id": config.project_id.to_string(),
            "origin_id": config.origin_id.to_string(),
            "runtime_id": runtime_id.to_string(),
            "protocol": "http",
            "scopes": ["fs.write"],
            "lease_id": lease_id.to_string(),
            "iat": now,
            "exp": now + 60,
        });
        for (key, value) in extra.as_object().expect("extra claims are an object") {
            claims[key] = value.clone();
        }
        jsonwebtoken::encode(&header, &claims, &self.encoding_key).unwrap()
    }
}

/// r3 test 8 in its r4.1 form: the controller's pre-stop flush through the
/// origin's real mint path. The origin checks the caller's workspace lease,
/// exchanges that exact fs.write token for git.write (its machine credential
/// is never offered, and the controller would refuse it), parks the
/// unfinished turn instead of publishing it, and pushes the parked ref. When
/// the controller refuses git.write, the work stays on a local ref that the
/// next refresh pushes.
#[tokio::test(flavor = "multi_thread")]
async fn flush_route_gets_git_write_only_through_the_callers_token() {
    let sc = Scenario::new(Options::default());
    let lease_id = Uuid::new_v4();
    let user_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let controller =
        StubController::start(sc.config.project_id, lease_id, user_id, runtime_id).await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let token = controller.origin_token(&config, lease_id, user_id, runtime_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();

    let unauthenticated = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), reqwest::StatusCode::UNAUTHORIZED);
    let machine = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(MACHINE_TOKEN)
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(machine.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(sc.local_refs("refs/instafy/").is_empty());

    // Mid-turn: the turn's commit and its unsaved edit go to a recovery ref.
    sc.write("half.rs", b"fn half() {\n");
    let half = sc.agent_commit(&["half.rs"], "half done");
    sc.write("notes.md", b"scratch\n");
    let main_before = sc.main();
    let response = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(&token)
        .json(&serde_json::json!({ "turnActive": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["unpushedRefs"], 0, "{body}");
    assert_eq!(body["unpushedRefNames"], serde_json::json!([]), "{body}");
    assert_eq!(body["parkedCommits"], 1, "{body}");
    assert_eq!(sc.main(), main_before, "nothing of the turn reached main");
    assert!(!git_output(
        &sc.remote,
        &["merge-base", "--is-ancestor", &half, "main"],
        None
    )
    .status
    .success());
    let parked = body["recoveryRefs"][0]["reference"].as_str().unwrap();
    assert!(parked.starts_with(&format!("refs/instafy/recovery/{}/", sc.config.origin_id)));
    assert_eq!(
        sc.recovery_file(parked, "half.rs").as_deref(),
        Some("fn half() {\n")
    );
    assert_eq!(
        sc.recovery_file(parked, "notes.md").as_deref(),
        Some("scratch\n")
    );
    {
        let calls = controller.calls.lock().unwrap();
        assert!(calls.lease_checks.iter().all(|bearer| bearer == &token));
        let writes: Vec<&String> = calls
            .git_tokens
            .iter()
            .filter(|(_, scopes)| scopes.iter().any(|scope| scope == "git.write"))
            .map(|(bearer, _)| bearer)
            .collect();
        assert_eq!(
            writes,
            vec![&token],
            "git.write is minted only with the caller's token"
        );
    }

    // The controller refuses git.write (the holder lost access): the work
    // stays on a local ref, and the next refresh with access pushes it.
    controller
        .refuse_git_write
        .store(true, std::sync::atomic::Ordering::SeqCst);
    sc.write("later.md", b"written after the turn\n");
    let response = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(&token)
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["unpushedRefs"], 1, "{body}");
    let name = body["unpushedRefNames"][0].as_str().unwrap().to_string();
    let canonical = format!("refs/instafy/recovery/{}/{name}", sc.config.origin_id);
    assert!(sc.remote_refs(&canonical).is_empty());
    assert_eq!(
        sc.local_refs(&format!("{LOCAL_RECOVERY_ROOT}/{name}"))
            .len(),
        1
    );
    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(refreshed.unpushed_refs, 0, "{refreshed:?}");
    assert_eq!(sc.remote_refs(&canonical).len(), 1);
    assert_eq!(
        sc.recovery_file(&canonical, "later.md").as_deref(),
        Some("written after the turn\n")
    );
    assert!(sc.remote_file("later.md").is_none());
    {
        let calls = controller.calls.lock().unwrap();
        assert!(
            calls
                .git_tokens
                .iter()
                .all(|(bearer, scopes)| bearer != MACHINE_TOKEN
                    || !scopes.iter().any(|scope| scope == "git.write")),
            "the machine credential was offered for git.write"
        );
    }
    server.abort();
    controller.server.abort();
}

/// The two pre-turn routes share the refresh. Each turn still fetches,
/// even on a reused checkout with no local edits.
#[test]
fn turn_refresh_fetches_heads_and_recovery_once_per_turn() {
    let sc = Scenario::new(Options::default());
    let log = sc.root.join("turn-fetches.log");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in *' fetch '*) printf '%s\\n' \"$*\" >> '{}';; esac",
            log.display()
        ),
    );
    // A persisted checkout may point at an earlier, now missing endpoint.
    ig(
        &sc.ws,
        &["remote", "set-url", "origin", "file:///missing/old-origin"],
    );
    ig(&sc.ws, &["checkout", "-q", "-b", "other"]);
    for can_write in [false, true] {
        let text = if can_write { "writer\n" } else { "reader\n" };
        sc.push_other(&[("notes.md", Some(text.as_bytes()))], "remote moved");
        let tag = if can_write { "second" } else { "first" };
        git_in(&sc.remote, &["tag", tag, "main"]);
        let report = crate::publish::refresh_workspace(&sc.ctx(can_write)).unwrap();
        assert_eq!(
            report.rev.as_deref(),
            Some(sc.main().as_str()),
            "{report:?}"
        );
        assert_eq!(sc.head(), sc.main());
        assert_eq!(ig(&sc.ws, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(ig(&sc.ws, &["rev-parse", "--verify", tag]), sc.main());
        let fetched = fs::read_to_string(sc.ws.join(".instafy/.git/FETCH_HEAD")).unwrap();
        assert!(fetched.lines().any(|line| line.starts_with(&sc.main())));
        assert_eq!(sc.disk("notes.md").as_deref(), Some(text));
        let calls = fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().count(), 1, "{calls}");
        assert!(calls.contains("+refs/heads/*:refs/remotes/origin/*"));
        assert!(calls.contains("+refs/instafy/recovery/*:refs/instafy/recovery/*"));
        fs::write(&log, "").unwrap();
    }
}

#[test]
fn turn_refresh_checks_ancestry_only_when_commit_ids_differ() {
    let sc = Scenario::new(Options::default());
    let tip = sc.head();
    let _wrapper = GitWrapper::install(
        &sc.root,
        "case \" $* \" in *' merge-base --is-ancestor '*) echo 'ancestry failed' >&2; exit 128;; esac",
    );
    for can_write in [false, true] {
        let report = crate::publish::refresh_workspace(&sc.ctx(can_write)).unwrap();
        assert_eq!(report.rev.as_ref(), Some(&tip));
        assert!(report.checkout_moved);
    }
    sc.write("local.rs", b"fn local() {}\n");
    let ahead = sc.agent_commit(&["local.rs"], "local work");
    let error = crate::publish::refresh_workspace(&sc.ctx(true)).unwrap_err();
    assert!(error.to_string().contains("ancestry failed"), "{error}");
    assert_eq!(sc.head(), ahead);
    assert_eq!(sc.main(), tip);
}

#[test]
fn turn_refresh_reads_pushed_markers_and_mirrors_together() {
    let mut sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    // A replacement origin must look under the previous origin's ID.
    let old = sc.config.origin_id;
    sc.config.origin_id = Uuid::new_v4();
    let log = sc.root.join("marker-probes");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            r#"case " $* " in
                *' for-each-ref '*' refs/instafy/recovery '*|*' for-each-ref '*' {LOCAL_RECOVERY_PUSHED_ROOT} '*)
                    echo probe >> '{}' ;;
            esac"#,
            log.display()
        ),
    );
    crate::publish::refresh_workspace(&sc.ctx(false)).unwrap();
    assert_eq!(fs::read_to_string(&log).unwrap(), "probe\n");
    assert_eq!(sc.head(), local);
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).len(), 1);
    // A same-named ref under the new origin does not keep the old one alive.
    let other = reference.replace(&old.to_string(), &sc.config.origin_id.to_string());
    let rev = git_in(&sc.remote, &["rev-parse", &reference]);
    git_in(&sc.remote, &["update-ref", &other, &rev]);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    crate::publish::refresh_workspace(&sc.ctx(false)).unwrap();
    assert_eq!(sc.head(), sc.main());
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT).len(), 1);
}

#[test]
fn turn_refresh_marker_read_failure_blocks_publication_until_retry() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    {
        let _wrapper = GitWrapper::install(
            &sc.root,
            "case \" $* \" in *' for-each-ref '*' refs/instafy/recovery '*) exit 128;; esac",
        );
        let error = crate::publish::refresh_workspace(&sc.ctx(true)).unwrap_err();
        assert!(
            matches!(error, crate::error::OriginError::WithReport { code, .. }
            if code == crate::publish::DISMISSAL_NOT_APPLIED_CODE)
        );
    }
    assert_eq!(sc.head(), local);
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).len(), 1);
    assert!(!on_main(&sc, &local));
    crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    assert_eq!(sc.head(), sc.main());
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());
    assert!(!on_main(&sc, &local));
}

#[test]
fn turn_refresh_resolves_the_existing_tree_once() {
    let sc = Scenario::new(Options::default());
    let tip = sc.head();
    let log = sc.root.join("trees.log");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in *' rev-parse --verify --end-of-options {tip}^{{tree}} '*) echo tree >> '{}';; esac",
            log.display()
        ),
    );
    for can_write in [false, true] {
        let report = crate::publish::refresh_workspace(&sc.ctx(can_write)).unwrap();
        assert_eq!(report.rev.as_ref(), Some(&tip));
        assert_eq!(report.local_rev.as_ref(), Some(&tip));
        assert_eq!(fs::read_to_string(&log).unwrap(), "tree\n");
        fs::write(&log, "").unwrap();
    }
}

// The first pending list returns empty. Simulate an outside writer
// parking a real unsaved edit immediately after Git reads that list.
fn park_after_empty_listing(sc: &Scenario) -> (GitWrapper, String, String, String) {
    sc.write("doc.md", b"save this edit\n");
    let parked = flush(&sc.ctx(false), false).unwrap();
    assert_eq!(parked.unpushed_refs, 1);
    let (reference, rev) = sc.local_refs(LOCAL_RECOVERY_ROOT).pop().unwrap();
    ig(&sc.ws, &["update-ref", "-d", &reference, &rev]);
    ig(&sc.ws, &["checkout", "--", "doc.md"]);
    let log = sc.root.join("late-ref");
    let wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            r#"case " $* " in
                *' for-each-ref '*' {LOCAL_RECOVERY_ROOT} '*)
                    if test ! -f '{log}'; then
                        git "$@" || exit 1
                        git --git-dir .instafy/.git update-ref '{reference}' '{rev}' || exit 1
                        touch '{log}'
                        exit 0
                    fi ;;
            esac"#,
            log = log.display()
        ),
    );
    let canonical = format!(
        "refs/instafy/recovery/{}/{}",
        sc.config.origin_id, parked.recovery_refs[0].name
    );
    (wrapper, reference, rev, canonical)
}

#[test]
fn turn_refresh_counts_parked_work_that_arrives_after_an_empty_listing() {
    let sc = Scenario::new(Options::default());
    let (wrapper, reference, rev, canonical) = park_after_empty_listing(&sc);
    let report = crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    drop(wrapper);
    assert_eq!(report.unpushed_refs, 1);
    assert!(sc.remote_refs("refs/instafy/").is_empty());
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_ROOT), vec![(reference, rev)]);

    let next = crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    assert_eq!(next.unpushed_refs, 0);
    assert_eq!(
        sc.recovery_file(&canonical, "doc.md").as_deref(),
        Some("save this edit\n")
    );
}

#[test]
fn turn_refresh_empty_push_shortcut_does_not_apply_to_a_stop() {
    let sc = Scenario::new(Options::default());
    let (wrapper, _, _, canonical) = park_after_empty_listing(&sc);
    let report = flush(&sc.ctx(true), false).unwrap();
    drop(wrapper);
    assert_eq!(report.unpushed_refs, 0);
    assert_eq!(
        sc.recovery_file(&canonical, "doc.md").as_deref(),
        Some("save this edit\n")
    );
}

#[test]
fn turn_refresh_fetches_again_after_a_fresh_or_incomplete_checkout() {
    let sc = Scenario::new(Options::default());
    let log = sc.root.join("turn-fetches.log");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            "case \" $* \" in *' fetch '*) echo fetch >> '{}';; *' symbolic-ref '*|*' checkout main '*) exit 1;; esac",
            log.display()
        ),
    );
    let mut config = sc.config.clone();
    config.workspace_root = sc.root.join("fresh");
    fs::create_dir_all(&config.workspace_root).unwrap();
    let ctx = PublishContext {
        config: &config,
        workspace_root: &config.workspace_root,
        token: None,
        can_write: false,
    };
    // The fresh checkout goes through. The next one fails after its combined
    // fetch, so the publisher must obtain a fresh snapshot itself.
    for _ in 0..2 {
        let report = crate::publish::refresh_workspace(&ctx).unwrap();
        assert_eq!(report.rev.as_deref(), Some(sc.main().as_str()));
        assert_eq!(fs::read_to_string(&log).unwrap(), "fetch\nfetch\n");
        fs::write(&log, "").unwrap();
    }
}

#[test]
fn turn_refresh_keeps_a_conflicting_edit_and_retires_dismissed_work() {
    let sc = Scenario::new(Options::default());
    let (dismissed, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    assert!(!on_main(&sc, &dismissed));
    assert!(sc.remote_file("x.rs").is_none());
    assert!(sc.disk("x.rs").is_none());

    sc.write("README.md", b"unsaved\n");
    sc.push_other(&[("README.md", Some(b"remote\n"))], "competing update");
    let report = crate::publish::refresh_workspace(&sc.ctx(false)).unwrap();
    assert_eq!(sc.disk("README.md").as_deref(), Some("unsaved\n"));
    assert_eq!(sc.remote_file("README.md").as_deref(), Some("remote\n"));
    assert_eq!(report.rev.as_deref(), Some(sc.main().as_str()));
    assert!(!report.checkout_moved);
}

#[test]
fn turn_refresh_checks_dismissals_after_recovery_and_checkout_errors() {
    let sc = Scenario::new(Options::default());
    let (dismissed, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    let first = sc.root.join("first-attempt");
    let _wrapper = GitWrapper::install(
        &sc.root,
        &format!(
            r#"case " $* " in
                *' fetch '*'refs/instafy/recovery/'*) if [ ! -f '{0}' ]; then : > '{0}'; exit 1; fi;;
                *' symbolic-ref '*|*' checkout main '*) exit 1;;
            esac"#,
            first.display()
        ),
    );
    crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    assert!(first.exists());
    assert!(!on_main(&sc, &dismissed));
    assert!(sc.disk("x.rs").is_none());
}

#[test]
fn turn_refresh_retries_plain_checkout_and_keeps_offline_work() {
    let sc = Scenario::new(Options::default());
    sc.push_other(&[("new.md", Some(b"appended\n"))], "remote moved");
    {
        let _wrapper = GitWrapper::install(
            &sc.root,
            "case \" $* \" in *' fetch '*'refs/instafy/recovery/'*) exit 1;; esac",
        );
        let report = crate::publish::refresh_workspace(&sc.ctx(false)).unwrap();
        assert_eq!(report.rev.as_deref(), Some(sc.main().as_str()));
        assert_eq!(sc.disk("new.md").as_deref(), Some("appended\n"));
    }
    sc.write("local.rs", b"fn saved() {}\n");
    let local = sc.agent_commit(&["local.rs"], "offline");
    let log = sc.root.join("offline-fetches.log");
    let offline = without_remote(&sc, || {
        let _wrapper = GitWrapper::install(
            &sc.root,
            &format!(
                "case \" $* \" in *' fetch '*) echo fetch >> '{}';; esac",
                log.display()
            ),
        );
        crate::publish::refresh_workspace(&sc.ctx(true)).unwrap()
    });
    // A total outage still costs at most the original three attempts.
    assert_eq!(fs::read_to_string(log).unwrap().lines().count(), 3);
    assert_eq!(
        offline.git_sync_status,
        SyncStatus::Unpublished,
        "{offline:?}"
    );
    assert!(offline.retryable);
    assert!(offline.unpushed_refs > 0);
    assert!(!on_main(&sc, &local));
    crate::publish::refresh_workspace(&sc.ctx(true)).unwrap();
    assert!(on_main(&sc, &local));
}

/// The read-only refresh a runtime runs before a turn it could not lease:
/// the checkout follows `main` while it holds nothing unpublished, keeps
/// unsaved edits, and never pushes.
#[test]
fn read_only_refresh_follows_main_and_never_pushes() {
    let sc = Scenario::new(Options::default());
    sc.push_other(
        &[("doc.md", Some(b"alpha\nbeta\ngamma\ndelta\nweb\n"))],
        "web edit",
    );
    sc.write("notes.md", b"unsaved\n");

    let report = refresh(&sc.ctx(false)).unwrap();
    assert_eq!(
        report.rev.as_deref(),
        Some(sc.main().as_str()),
        "{report:?}"
    );
    assert!(report.checkout_moved, "{report:?}");
    assert_eq!(sc.head(), sc.main());
    assert_eq!(
        sc.disk("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\nweb\n")
    );
    assert_eq!(sc.disk("notes.md").as_deref(), Some("unsaved\n"));
    assert!(sc.remote_file("notes.md").is_none());

    // A local commit that is not on main stays put, and nothing is pushed.
    let before = sc.main();
    sc.agent_commit(&["notes.md"], "agent: notes");
    let local = sc.head();
    sc.push_other(&[("README.md", Some(b"web readme\n"))], "web readme");
    let report = refresh(&sc.ctx(false)).unwrap();
    assert_eq!(
        report.git_sync_status,
        SyncStatus::Unpublished,
        "{report:?}"
    );
    assert!(!report.checkout_moved);
    assert_eq!(sc.head(), local);
    assert_ne!(sc.main(), before);
    assert!(sc.remote_file("notes.md").is_none());
    assert!(sc.remote_refs("refs/instafy/").is_empty());
}

/// The runtime keeps its skill pack files out of history through the
/// checkout's `info/exclude` (runtime-agent `jobs::runtime_pack_files`).
/// When `main` starts tracking the same paths (the pack was imported in full
/// from another device), the refresh moves onto it and main's copies replace
/// the excluded ones; a save before that publishes none of them.
#[test]
fn refresh_moves_onto_a_main_that_tracks_excluded_runtime_files() {
    for can_write in [false, true] {
        let sc = Scenario::new(Options::default());
        let exclude = sc.ws.join(".instafy/.git/info/exclude");
        fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        fs::write(
            &exclude,
            "/.agents/skills/pack/SKILL.md\n/.agents/skills/pack/scripts/run.mjs\n",
        )
        .unwrap();
        sc.write(".agents/skills/pack/SKILL.md", b"the runtime's copy\n");
        sc.write(".agents/skills/pack/scripts/run.mjs", b"// launcher\n");
        assert_eq!(sc.status(), "", "excluded files are in no status");

        sc.push_other(
            &[
                (".agents/skills/pack/SKILL.md", Some(b"the imported pack\n")),
                (
                    ".agents/skills/pack/scripts/run.mjs",
                    Some(b"// the pack's CLI\n"),
                ),
            ],
            "Import the pack",
        );
        let report = refresh(&sc.ctx(can_write)).unwrap();

        assert!(report.checkout_moved, "{report:?}");
        assert_eq!(sc.head(), sc.main());
        assert_eq!(
            sc.disk(".agents/skills/pack/SKILL.md").as_deref(),
            Some("the imported pack\n")
        );
        assert_eq!(
            sc.disk(".agents/skills/pack/scripts/run.mjs").as_deref(),
            Some("// the pack's CLI\n")
        );
        assert_eq!(sc.status(), "");
        assert!(!sc.anywhere_on_remote("the runtime's copy"));
    }
}

// ---------------------------------------------------------------------------
// Review fixes: a stop keeps everything locally first, dismissals hold
// whatever the branch did since, refs follow the origin that made them, and
// nothing that may not be published reaches any canonical ref.
// ---------------------------------------------------------------------------

/// An update hook on the remote that refuses only `main`, so recovery refs
/// still push. Returns the hook's path.
fn close_main(sc: &Scenario) -> PathBuf {
    let hook = sc.remote.join("hooks").join("update");
    install_script(
        &hook,
        "#!/bin/sh\nif [ \"$1\" = refs/heads/main ]; then echo 'main is closed' >&2; exit 1; fi\nexit 0\n",
    );
    hook
}

fn on_main(sc: &Scenario, commit: &str) -> bool {
    git_output(
        &sc.remote,
        &["merge-base", "--is-ancestor", commit, "main"],
        None,
    )
    .status
    .success()
}

/// Make the remote unreachable for the length of `body`.
fn without_remote<T>(sc: &Scenario, body: impl FnOnce() -> T) -> T {
    let away = sc.root.join("remote-away.git");
    fs::rename(&sc.remote, &away).unwrap();
    let result = body();
    fs::rename(&away, &sc.remote).unwrap();
    result
}

/// Saves `x.rs` while `main` refuses every push: its commit L is parked on
/// an `unpublished` ref that reaches canonical. Returns (L, canonical ref);
/// `main` accepts pushes again afterwards.
fn parked_and_pushed(sc: &Scenario) -> (String, String) {
    let hook = close_main(sc);
    sc.write("x.rs", b"fn x() {}\n");
    let refused = sc.publish_paths(&["x.rs"]);
    assert_eq!(
        refused.git_sync_status,
        SyncStatus::Unpublished,
        "{refused:?}"
    );
    let reference = refused.recovery_ref.clone().expect("parked");
    assert!(
        reference.starts_with("refs/instafy/recovery/") && reference.contains("-unpublished-"),
        "{reference}"
    );
    fs::remove_file(hook).unwrap();
    (sc.head(), reference)
}

/// A stop without write access keeps a finished commit that is not on
/// `main` on a local ref, before anything else; the next refresh publishes
/// the commit and retires the copy.
#[test]
fn flush_without_a_token_parks_finished_commits_locally() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    let commit = sc.agent_commit(&["done.rs"], "finished work");
    let report = flush(&sc.ctx(false), false).unwrap();
    assert_eq!(report.unpushed_refs, 1, "{report:?}");
    let pending = sc.local_refs(LOCAL_RECOVERY_ROOT);
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert!(pending[0].0.contains("-unpublished-"), "{pending:?}");
    assert_eq!(sc.head(), commit, "the commit stays on the branch");
    assert!(sc.remote_refs("refs/instafy/").is_empty());

    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(
        refreshed.git_sync_status,
        SyncStatus::Published,
        "{refreshed:?}"
    );
    assert!(on_main(&sc, &commit));
    assert_eq!(refreshed.unpushed_refs, 0);
    assert!(sc.local_refs(LOCAL_RECOVERY_ROOT).is_empty());
    assert!(
        sc.remote_refs("refs/instafy/recovery/").is_empty(),
        "the copy is retired once its commits are on main"
    );
}

/// A stop whose remote is unreachable keeps the finished commit and the
/// unsaved edit on local refs; a later refresh puts both on canonical.
#[test]
fn flush_without_network_keeps_finished_commits_and_edits_locally() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    let commit = sc.agent_commit(&["done.rs"], "finished work");
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let report = without_remote(&sc, || flush(&sc.ctx(true), false).unwrap());
    assert_eq!(report.unpushed_refs, 2, "{report:?}");
    let names: Vec<String> = sc
        .local_refs(LOCAL_RECOVERY_ROOT)
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    assert!(
        names.iter().any(|name| name.contains("-unpublished-")),
        "{names:?}"
    );
    assert!(
        names.iter().any(|name| name.contains("-unsaved-")),
        "{names:?}"
    );

    refresh(&sc.ctx(true)).unwrap();
    assert!(on_main(&sc, &commit));
    assert_eq!(
        sc.remote_file("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n"),
        "an unsaved edit reached main"
    );
    let unsaved: Vec<(String, String)> = sc
        .remote_refs("refs/instafy/recovery/")
        .into_iter()
        .filter(|(name, _)| name.contains("-unsaved-"))
        .collect();
    assert_eq!(unsaved.len(), 1, "{unsaved:?}");
    assert!(sc
        .recovery_file(&unsaved[0].0, "doc.md")
        .unwrap()
        .contains("unsaved"));
}

/// The process shutdown flush (no write access) keeps a finished commit on a
/// local ref. Work only this node holds is not durable, so no durable-stop
/// marker is written and eviction keeps the checkout.
#[tokio::test]
async fn hosted_shutdown_parks_finished_commits_and_writes_no_durable_marker() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    sc.agent_commit(&["done.rs"], "finished work");
    let mut server = crate::server::OriginHttpServer::new(sc.config.clone()).unwrap();
    server.stop_flushing_workspace().await.unwrap();
    let pending = sc.local_refs(LOCAL_RECOVERY_ROOT);
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert!(pending[0].0.contains("-unpublished-"));
    assert!(!sc.ws.join(crate::server::CLEAN_STOP_MARKER).exists());
}

/// A shutdown that interrupted a turn sets the turn's commits aside: the
/// next refresh does not publish them.
#[tokio::test]
async fn shutdown_during_a_turn_keeps_its_commits_off_main() {
    let sc = Scenario::new(Options::default());
    sc.write("half.rs", b"fn half() {\n");
    let half = sc.agent_commit(&["half.rs"], "half done");
    let mut server = crate::server::OriginHttpServer::new(sc.config.clone()).unwrap();
    server
        .stop_flushing_workspace_during_turn(true)
        .await
        .unwrap();
    let pending = sc.local_refs(LOCAL_RECOVERY_ROOT);
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert!(pending[0].0.contains("-unsaved-"));
    assert_ne!(sc.head(), half);
    assert_eq!(sc.disk("half.rs").as_deref(), Some("fn half() {\n"));
    refresh(&sc.ctx(true)).unwrap();
    assert!(!on_main(&sc, &half));
    assert!(sc.remote_file("half.rs").is_none());
}

/// When publishing the finished commits fails, the stop still keeps them
/// and the unsaved edit, and pushes both copies.
#[test]
fn flush_keeps_everything_when_publishing_fails() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    let commit = sc.agent_commit(&["done.rs"], "finished work");
    sc.push_other(&[("notes/plan.md", Some(b"plan\n"))], "remote moved");
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    // A git whose three-way merge fails, so the publish errors after the
    // local copies exist.
    let real_git = git_in(&sc.root, &["--exec-path"]);
    let real_git = Path::new(&real_git).join("git");
    let wrapper = sc.root.join("broken-merge-git");
    install_script(
        &wrapper,
        &format!(
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = --aggressive ]; then\n    echo 'merge broke' >&2\n    exit 1\n  fi\ndone\nexec '{}' \"$@\"\n",
            real_git.display()
        ),
    );
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(wrapper));
    let report = flush(&sc.ctx(true), false);
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    let report = report.unwrap();
    assert!(report.publish_error.is_some(), "{report:?}");
    assert!(!on_main(&sc, &commit));
    assert_eq!(report.unpushed_refs, 0, "{report:?}");
    let names: Vec<String> = sc
        .remote_refs("refs/instafy/recovery/")
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    assert!(
        names.iter().any(|name| name.contains("-unpublished-")),
        "{names:?}"
    );
    assert!(
        names.iter().any(|name| name.contains("-unsaved-")),
        "{names:?}"
    );
}

/// The shard names one refused path per push; refusing more paths than
/// there are race retries still publishes the rest and reports every one.
#[test]
fn many_paths_the_policy_refuses_never_block_the_rest() {
    let sc = Scenario::new(Options {
        hook: true,
        hook_env: vec![("GIT_DENY_PATHS", "*.zip")],
        ..Options::default()
    });
    for index in 0..6 {
        sc.write(&format!("bundle-{index}.zip"), b"PK fake archive\n");
    }
    sc.write("ok.txt", b"fine\n");
    let report = sc.publish(Selection::AllDirty);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert!(!report.retryable, "{report:?}");
    assert_eq!(sc.remote_file("ok.txt").as_deref(), Some("fine\n"));
    for index in 0..6 {
        let path = format!("bundle-{index}.zip");
        assert!(
            report
                .rejected_paths
                .iter()
                .any(|entry| entry.path == path && entry.reason == RejectReason::Policy),
            "{path} not reported: {report:?}"
        );
        assert!(!sc.path_anywhere_on_remote(&path));
        assert!(sc.ws.join(&path).exists());
    }
}

/// A dismissed `unpublished` ref whose commit is still the branch tip: the
/// commit leaves the branch and is never published.
#[test]
fn a_dismissed_unpublished_tip_is_never_published() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    refresh(&sc.ctx(true)).unwrap();
    assert!(!on_main(&sc, &local));
    assert!(sc.remote_file("x.rs").is_none());
    assert!(
        sc.disk("x.rs").is_none(),
        "the dismissed file left the checkout"
    );
    assert!(sc.remote_refs("refs/instafy/").is_empty());
    sc.write("y.rs", b"fn y() {}\n");
    sc.publish_paths(&["y.rs"]);
    assert!(sc.remote_file("x.rs").is_none());
    assert!(!on_main(&sc, &local));
}

/// Later commits on top of dismissed ones are published without them.
#[test]
fn later_commits_publish_without_the_dismissed_ones_below_them() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    sc.write("later.rs", b"fn later() {}\n");
    sc.agent_commit(&["later.rs"], "later work");
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Published, "{report:?}");
    assert_eq!(
        sc.remote_file("later.rs").as_deref(),
        Some("fn later() {}\n")
    );
    assert!(sc.remote_file("x.rs").is_none());
    assert!(!on_main(&sc, &local));
    assert!(!sc.anywhere_on_remote("fn x()"));
    assert!(sc
        .remote_log()
        .contains("Ada Agent <ada@example.com> | later work"));
}

/// Later commits that cannot be separated from dismissed ones are set aside
/// with them for a person to decide; neither reaches main.
#[test]
fn later_commits_tangled_with_dismissed_ones_are_set_aside() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    sc.write("x.rs", b"fn x() { later(); }\n");
    let later = sc.agent_commit(&["x.rs"], "later work on x");
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    sc.publish(Selection::None);
    assert!(!on_main(&sc, &local));
    assert!(!on_main(&sc, &later));
    assert!(sc.remote_file("x.rs").is_none());
    let kept: Vec<(String, String)> = sc
        .remote_refs("refs/instafy/recovery/")
        .into_iter()
        .filter(|(name, _)| name.contains("-unpublished-"))
        .collect();
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(
        sc.recovery_file(&kept[0].0, "x.rs").as_deref(),
        Some("fn x() { later(); }\n")
    );
}

/// A stop after a dismissal never publishes the dismissed work.
#[test]
fn a_stop_never_publishes_dismissed_work() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    let report = flush(&sc.ctx(true), false).unwrap();
    assert!(!on_main(&sc, &local), "{report:?}");
    assert!(sc.remote_file("x.rs").is_none());
    assert!(
        sc.remote_refs("refs/instafy/").is_empty(),
        "{:?}",
        sc.remote_refs("refs/instafy/")
    );
}

/// What a stop leaves out is what its last look at the folder left out: one
/// that looks again, after a dismissal, reports what the second look left out.
#[cfg(unix)]
#[test]
fn a_stop_that_looks_twice_reports_what_the_second_look_left_out() {
    for dismissed in [false, true] {
        let sc = Scenario::new(Options::default());
        let (_, reference) = parked_and_pushed(&sc);
        // The parked commit's file is a pipe now, which git cannot store, and
        // it is gone once the stop has fetched.
        let pipe = sc.ws.join("x.rs");
        fs::remove_file(&pipe).unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .expect("mkfifo is available on Unix");
        assert!(made.success());
        let _gone = GitWrapper::install(
            &sc.root,
            &format!(
                "case \" $* \" in *\" fetch \"*) rm -f '{}';; esac",
                pipe.display()
            ),
        );
        if dismissed {
            git_in(&sc.remote, &["update-ref", "-d", &reference]);
        }
        let report = flush(&sc.ctx(true), false).unwrap();
        let left_out: &[&str] = if dismissed { &[] } else { &["x.rs"] };
        assert_eq!(report.left_out, left_out, "{report:?}");
    }
}

/// A later runtime on the same checkout runs with a new origin id: the refs
/// an earlier runtime pushed stay where they are, are not taken for
/// dismissed, and are retired under that earlier origin once saved.
#[test]
fn a_new_runtime_on_the_same_checkout_keeps_earlier_recovery_refs() {
    let sc = Scenario::new(Options::default());
    let hook = close_main(&sc);
    sc.write("x.rs", b"fn x() {}\n");
    let refused = sc.publish_paths(&["x.rs"]);
    assert_eq!(refused.git_sync_status, SyncStatus::Unpublished);
    let local = sc.head();
    sc.write("notes.md", b"unsaved\n");
    flush(&sc.ctx(true), false).unwrap();
    let first = format!("refs/instafy/recovery/{}/", sc.config.origin_id);
    assert_eq!(
        sc.remote_refs(&first).len(),
        2,
        "{:?}",
        sc.remote_refs(&first)
    );

    let mut next = sc.config.clone();
    next.origin_id = Uuid::new_v4();
    let ctx = PublishContext {
        config: &next,
        workspace_root: &sc.ws,
        token: None,
        can_write: true,
    };
    let refreshed = refresh(&ctx).unwrap();
    assert_eq!(refreshed.git_sync_status, SyncStatus::Unpublished);
    assert!(
        sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT).is_empty(),
        "{:?}",
        sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT)
    );
    assert_eq!(sc.head(), local, "the parked commit stays on the branch");
    assert_eq!(sc.disk("x.rs").as_deref(), Some("fn x() {}\n"));
    assert_eq!(sc.remote_refs(&first).len(), 2);
    assert!(sc
        .remote_refs(&format!("refs/instafy/recovery/{}/", next.origin_id))
        .is_empty());

    fs::remove_file(hook).unwrap();
    let saved = refresh(&ctx).unwrap();
    assert_eq!(saved.git_sync_status, SyncStatus::Published, "{saved:?}");
    assert!(on_main(&sc, &local));
    let left = sc.remote_refs(&first);
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(left[0].0.contains("-unsaved-"), "{left:?}");
}

/// A secret the agent committed never reaches a canonical ref through a stop
/// without write access followed by a refresh.
#[test]
fn committed_secrets_never_reach_canonical_after_an_offline_stop() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write(".env", b"SECRET-ENV=1\n");
    sc.write("src/app.rs", b"fn app() {}\n");
    ig(&sc.ws, &["add", "-f", ".env", "src/app.rs"]);
    ig(&sc.ws, &["commit", "-q", "-m", "agent commits a secret"]);
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    flush(&sc.ctx(false), false).unwrap();
    refresh(&sc.ctx(true)).unwrap();
    assert!(
        !sc.anywhere_on_remote("SECRET-"),
        "a secret reached canonical"
    );
    assert_eq!(
        sc.remote_file("src/app.rs").as_deref(),
        Some("fn app() {}\n")
    );
    assert_eq!(sc.disk(".env").as_deref(), Some("SECRET-ENV=1\n"));
    assert_eq!(sc.remote_refs("refs/instafy/recovery/").len(), 1);
}

/// The same through a save while the remote is unreachable.
#[test]
fn committed_secrets_never_reach_canonical_after_an_offline_save() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write(".env", b"SECRET-ENV=1\n");
    sc.write("src/b.rs", b"fn b() {}\n");
    ig(&sc.ws, &["add", "-f", ".env", "src/b.rs"]);
    ig(&sc.ws, &["commit", "-q", "-m", "agent commits a secret"]);
    let offline = without_remote(&sc, || sc.publish(Selection::None));
    assert_eq!(
        offline.git_sync_status,
        SyncStatus::Unpublished,
        "{offline:?}"
    );
    refresh(&sc.ctx(true)).unwrap();
    assert!(
        !sc.anywhere_on_remote("SECRET-"),
        "a secret reached canonical"
    );
    assert_eq!(sc.remote_file("src/b.rs").as_deref(), Some("fn b() {}\n"));
    assert!(
        sc.remote_refs("refs/instafy/recovery/").is_empty(),
        "the parked copy is retired once saved"
    );
}

/// A parked copy that an older version built on top of a committed secret
/// is rebuilt on a published parent before it is pushed.
#[test]
fn a_parked_copy_on_top_of_a_secret_is_rebuilt_before_it_is_pushed() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.write(".env", b"SECRET-OLD=1\n");
    ig(&sc.ws, &["add", "-f", ".env"]);
    ig(&sc.ws, &["commit", "-q", "-m", "agent commits a secret"]);
    let head = sc.head();
    sc.write("notes.md", b"keep me\n");
    ig(&sc.ws, &["add", "notes.md"]);
    let tree = ig(&sc.ws, &["write-tree"]);
    ig(&sc.ws, &["reset", "-q", "notes.md"]);
    let git = crate::workspace_git::WorkspaceGit::new(&sc.ws, None);
    crate::recovery::store(
        &git,
        crate::recovery::RecoverySpec {
            kind: crate::recovery::RecoveryKind::Unsaved,
            tree,
            parent: Some(head.clone()),
            source: None,
            date: None,
            paths: vec!["notes.md".to_string()],
            commits: Vec::new(),
            identity: GitIdentity::new("Instafy Origin", "origin@instafy.dev"),
            origin_id: sc.config.origin_id,
        },
    )
    .unwrap()
    .expect("stored");
    // Take the secret commit off the branch so only the parked copy holds it.
    ig(&sc.ws, &["reset", "-q", "--keep", "HEAD~1"]);
    refresh(&sc.ctx(true)).unwrap();
    assert!(
        !sc.anywhere_on_remote("SECRET-"),
        "a secret reached canonical"
    );
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].0, "notes.md").as_deref(),
        Some("keep me\n")
    );
    assert_eq!(
        sc.local_refs(crate::recovery::LOCAL_RECOVERY_REJECTED_ROOT)
            .len(),
        1,
        "the original stays only as a local backup"
    );
}

/// An edit to a secret `main` tracks stays on disk only, even after `main`
/// changed that secret: a stop with write access stores no copy holding
/// it, and the copy of the other unsaved work it pushes keeps the secret as
/// the checkout saved it.
#[test]
fn a_stop_never_pushes_an_edit_to_a_secret_main_tracks() {
    let sc = Scenario::new(Options {
        seed: vec![(".env", b"A=1\nB=2\nC=3\n".to_vec())],
        ..Options::default()
    });
    sc.push_other(&[(".env", Some(b"A=1\nB=main\nC=3\n"))], "main changes B");
    sc.write(".env", b"A=1\nB=SECRET-XYZ\nC=3\n");
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert!(
        !sc.anywhere_on_remote("SECRET-XYZ"),
        "a secret reached canonical"
    );
    // A copy holding it would be rebuilt without it only at push time.
    assert!(
        sc.local_refs(crate::recovery::LOCAL_RECOVERY_REJECTED_ROOT)
            .is_empty(),
        "the stop stored a copy holding the secret"
    );
    let pushed: Vec<_> = report
        .recovery_refs
        .iter()
        .filter(|entry| entry.pushed && entry.name.contains("-unsaved-"))
        .collect();
    assert_eq!(pushed.len(), 1, "{report:?}");
    assert_eq!(
        sc.recovery_file(&pushed[0].reference, ".env").as_deref(),
        Some("A=1\nB=2\nC=3\n"),
        "the copy keeps the secret as the checkout saved it"
    );
    assert!(sc
        .recovery_file(&pushed[0].reference, "doc.md")
        .unwrap()
        .contains("unsaved"));
    assert_eq!(sc.disk(".env").as_deref(), Some("A=1\nB=SECRET-XYZ\nC=3\n"));
}

/// The hook compares a new recovery ref with `main`: a file `main` deleted
/// since the copy's parent (here one over the shard's size cap) is refused
/// although the copy never changed it. The copy takes `main`'s entry and is
/// pushed, instead of being rebuilt under the same name forever.
#[test]
fn a_copy_refused_for_a_path_only_main_changed_is_still_pushed() {
    let sc = Scenario::new(Options {
        seed: vec![("big.bin", vec![b'z'; 300])],
        ..Options::default()
    });
    sc.push_other(&[("big.bin", None)], "main drops the big file");
    install_shard_hook(&sc.remote, &[("GIT_MAX_BLOB_BYTES", "100")]);
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(report.unpushed_refs, 0, "{report:?}");
    let pushed = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(pushed.len(), 1, "{pushed:?}");
    assert!(sc
        .recovery_file(&pushed[0].0, "doc.md")
        .unwrap()
        .contains("unsaved"));
    assert!(sc.recovery_file(&pushed[0].0, "big.bin").is_none());
    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(refreshed.unpushed_refs, 0, "{refreshed:?}");
}

/// For unrelated histories, a conflict copy holds `main` plus the local
/// version of the conflicted paths: it never reads as deleting what only
/// `main` holds.
#[test]
fn unrelated_conflict_copies_never_delete_what_main_holds() {
    let sc = Scenario::new(Options {
        empty: true,
        ..Options::default()
    });
    sc.write("AGENTS.md", b"agents\n");
    sc.write("README.md", b"agent readme\n");
    sc.agent_commit(&["AGENTS.md", "README.md"], "agent bootstrap");
    write(&sc.other, "README.md", b"main readme\n");
    write(&sc.other, "LICENSE", b"license\n");
    git_in(&sc.other, &["add", "-A"]);
    git_in(&sc.other, &["commit", "-q", "-m", "first"]);
    git_in(&sc.other, &["push", "-q", "origin", "main"]);

    let report = sc.publish(Selection::None);
    assert_eq!(
        report.conflicted_paths,
        vec!["README.md".to_string()],
        "{report:?}"
    );
    let reference = report.recovery_ref.clone().expect("conflict ref");
    let deleted = git_in(
        &sc.remote,
        &[
            "diff-tree",
            "-r",
            "--name-only",
            "--diff-filter=D",
            &format!("{reference}^"),
            &reference,
        ],
    );
    assert!(deleted.is_empty(), "{deleted}");
    assert_eq!(
        sc.recovery_file(&reference, "README.md").as_deref(),
        Some("agent readme\n")
    );
    assert_eq!(
        sc.recovery_file(&reference, "LICENSE").as_deref(),
        Some("license\n")
    );
    assert_eq!(sc.remote_file("AGENTS.md").as_deref(), Some("agents\n"));
}

/// The same for parked work of an unrelated history.
#[test]
fn unrelated_parked_copies_never_delete_what_main_holds() {
    let sc = Scenario::new(Options {
        empty: true,
        ..Options::default()
    });
    sc.write("AGENTS.md", b"agents\n");
    sc.agent_commit(&["AGENTS.md"], "agent bootstrap");
    write(&sc.other, "LICENSE", b"license\n");
    git_in(&sc.other, &["add", "-A"]);
    git_in(&sc.other, &["commit", "-q", "-m", "first"]);
    git_in(&sc.other, &["push", "-q", "origin", "main"]);
    let _hook = close_main(&sc);
    let report = sc.publish(Selection::None);
    assert_eq!(
        report.git_sync_status,
        SyncStatus::Unpublished,
        "{report:?}"
    );
    let reference = report.recovery_ref.clone().expect("parked");
    let deleted = git_in(
        &sc.remote,
        &[
            "diff-tree",
            "-r",
            "--name-only",
            "--diff-filter=D",
            &format!("{reference}^"),
            &reference,
        ],
    );
    assert!(deleted.is_empty(), "{deleted}");
    assert_eq!(
        sc.recovery_file(&reference, "AGENTS.md").as_deref(),
        Some("agents\n")
    );
}

/// A Desktop save whose new folder meets a collaborator's file of the same
/// name keeps the user's file in their folder.
#[test]
fn a_desktop_folder_meeting_a_file_keeps_the_users_bytes() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    sc.write("a/b", b"my bytes\n");
    sc.push_other(
        &[("a", Some(b"collaborator file\n"))],
        "collaborator adds a",
    );
    let report = sc.publish_paths(&["a/b"]);
    assert!(
        report.conflicted_paths.contains(&"a/b".to_string()),
        "{report:?}"
    );
    assert_eq!(sc.disk("a/b").as_deref(), Some("my bytes\n"));
    assert_eq!(sc.remote_file("a").as_deref(), Some("collaborator file\n"));
}

/// A push the remote reports as accepted but that did not land (here a
/// hook removes recovery refs right after accepting them) keeps the ref
/// local; it is pushed for real once the remote keeps it.
#[test]
fn a_recovery_push_counts_only_when_the_remote_shows_it() {
    let sc = Scenario::new(Options::default());
    let hook = sc.remote.join("hooks").join("post-receive");
    install_script(
        &hook,
        "#!/bin/sh\nwhile read old new ref; do\n  case \"$ref\" in\n    refs/instafy/recovery/*) git update-ref -d \"$ref\" ;;\n  esac\ndone\nexit 0\n",
    );
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nleft over\n");
    let report = flush(&sc.ctx(true), false).unwrap();
    assert_eq!(report.unpushed_refs, 1, "{report:?}");
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_ROOT).len(), 1);
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());

    fs::remove_file(&hook).unwrap();
    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(refreshed.unpushed_refs, 0, "{refreshed:?}");
    assert_eq!(sc.remote_refs("refs/instafy/recovery/").len(), 1);
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).len(), 1);
}

/// `/git/sync` with the remote unreachable keeps the work on a local ref
/// and says where (503 not_saved), instead of failing the request.
#[tokio::test(flavor = "multi_thread")]
async fn sync_route_without_the_remote_keeps_the_work_and_says_where() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let (base, server) = serve(&sc).await;
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\noffline\n");
    let away = sc.root.join("remote-away.git");
    fs::rename(&sc.remote, &away).unwrap();
    let response = reqwest::Client::new()
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    fs::rename(&away, &sc.remote).unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "not_saved", "{body}");
    assert!(
        body["recoveryRef"]
            .as_str()
            .unwrap_or_default()
            .contains("-unpublished-"),
        "{body}"
    );
    assert_eq!(
        sc.disk("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\noffline\n")
    );
    server.abort();
}

/// After a pre-stop flush, a save is refused until a refresh, so the same
/// work never lands on main next to its recovery copy.
#[tokio::test(flavor = "multi_thread")]
async fn saves_after_a_flush_wait_for_the_next_refresh() {
    let sc = Scenario::new(Options::default());
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nturn work\n");
    let flushed = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(flushed.status(), reqwest::StatusCode::OK);
    let refused = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = refused.json().await.unwrap();
    assert_eq!(
        body["code"],
        crate::routes::WORKSPACE_STOPPING_CODE,
        "{body}"
    );
    assert_eq!(body["retryable"], true, "{body}");
    assert_eq!(
        sc.remote_file("doc.md").as_deref(),
        Some("alpha\nbeta\ngamma\ndelta\n")
    );
    let refreshed = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "mode": "refresh" }))
        .send()
        .await
        .unwrap();
    assert_eq!(refreshed.status(), reqwest::StatusCode::OK);
    let saved = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), reqwest::StatusCode::OK);
    assert!(sc.remote_file("doc.md").unwrap().contains("turn work"));
    server.abort();
}

fn apply_archive(path: &str, content: &[u8]) -> String {
    apply_archive_of(&[(path, content)])
}

fn apply_archive_of(files: &[(&str, &[u8])]) -> String {
    use base64::Engine as _;
    use std::io::Write as _;
    let mut writer = zip::write::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (path, content) in files {
        writer
            .start_file(*path, zip::write::FileOptions::<()>::default())
            .unwrap();
        writer.write_all(content).unwrap();
    }
    let archive = writer.finish().unwrap().into_inner();
    base64::engine::general_purpose::STANDARD.encode(archive)
}

/// A Desktop apply that commits (`autoCommitAfterApply`) stages exactly the
/// paths it names, read as names, never as patterns: removing `notes[1].md`
/// keeps a committed `notes1.md`, and writing `local[1].md` never commits
/// an ignored `local1.md` that the pattern also matches.
#[tokio::test(flavor = "multi_thread")]
async fn an_apply_commit_stages_its_paths_as_names_not_patterns() {
    let sc = Scenario::new(Options {
        desktop: true,
        seed: vec![(".gitignore", b"local1.md\n".to_vec())],
        ..Options::default()
    });
    sc.push_other(
        &[
            ("notes1.md", Some(b"keep me\n")),
            ("notes[1].md", Some(b"remove me\n")),
        ],
        "notes",
    );
    sc.publish(Selection::None);
    assert_eq!(sc.disk("notes1.md").as_deref(), Some("keep me\n"));
    sc.write("local1.md", b"mine only\n");
    let (base, server) = serve(&sc).await;
    let response = reqwest::Client::new()
        .post(format!("{base}/apply-json"))
        .json(&serde_json::json!({
            "manifest": {
                "projectId": sc.config.project_id,
                "files": [{ "path": "local[1].md", "size": 8 }],
                "deletes": ["notes[1].md"],
                "autoCommitAfterApply": true,
            },
            "archiveBase64": apply_archive("local[1].md", b"applied\n"),
        }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    let listed = ig(&sc.ws, &["ls-tree", "-r", "--name-only", "HEAD"]);
    let tracked: Vec<&str> = listed.lines().collect();
    for path in ["notes1.md", "local[1].md"] {
        assert!(tracked.contains(&path), "{path}: {tracked:?}");
    }
    for path in ["notes[1].md", "local1.md"] {
        assert!(!tracked.contains(&path), "{path}: {tracked:?}");
    }
    assert_eq!(sc.disk("notes1.md").as_deref(), Some("keep me\n"));
    assert_eq!(sc.disk("notes[1].md"), None);
    assert_eq!(sc.disk("local[1].md").as_deref(), Some("applied\n"));
    assert_eq!(sc.disk("local1.md").as_deref(), Some("mine only\n"));
    server.abort();
}

/// A Desktop apply that commits (`autoCommitAfterApply`) hands git its
/// message on stdin: a message longer than the system lets one argument be
/// lands whole, as the commit's message.
#[tokio::test(flavor = "multi_thread")]
async fn an_apply_commit_carries_a_long_message_whole() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let mut message = String::from("Import the notes\n\n");
    let mut line = 0usize;
    while message.len() < 2 * 1024 * 1024 + 1 {
        message.push_str(&format!("line {line} of the imported notes\n"));
        line += 1;
    }
    let before = ig(&sc.ws, &["rev-parse", "HEAD"]);
    let (base, server) = serve(&sc).await;
    let response = reqwest::Client::new()
        .post(format!("{base}/apply-json"))
        .json(&serde_json::json!({
            "manifest": {
                "projectId": sc.config.project_id,
                "files": [{ "path": "notes.md", "size": 6 }],
                "deletes": [],
                "autoCommitAfterApply": true,
                "commitMessage": message,
            },
            "archiveBase64": apply_archive("notes.md", b"notes\n"),
        }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    assert_eq!(
        status,
        reqwest::StatusCode::OK,
        "{}",
        &body[..body.len().min(300)]
    );
    assert_eq!(ig(&sc.ws, &["rev-parse", "HEAD~1"]), before);
    let committed = ig(&sc.ws, &["log", "-1", "--format=%B", "HEAD"]);
    assert!(
        committed == message.trim_end(),
        "the message was not kept whole"
    );
    assert_eq!(
        ig(
            &sc.ws,
            &["ls-tree", "--name-only", "HEAD", "--", "notes.md"]
        ),
        "notes.md"
    );
    server.abort();
}

/// A Desktop `/apply` whose `expected` blob id is stale (the agent edited
/// the file since the client read it) is refused with the path, and the
/// agent's edit stays.
#[tokio::test(flavor = "multi_thread")]
async fn apply_route_refuses_a_stale_expected_blob_and_keeps_the_edit() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let read = crate::workspace_git::blob_oid(README.as_bytes());
    let edit = "one\ntwo\nthree\nfour\nfive\nagent edit\n";
    sc.write("README.md", edit.as_bytes());
    let (base, server) = serve(&sc).await;
    let response = reqwest::Client::new()
        .post(format!("{base}/apply-json"))
        .json(&serde_json::json!({
            "manifest": {
                "projectId": sc.config.project_id,
                "files": [{ "path": "README.md", "size": 12 }],
                "deletes": [],
                "expected": { "README.md": read },
            },
            "archiveBase64": apply_archive("README.md", b"from editor\n"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::CONFLICT);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "head_moved", "{body}");
    assert_eq!(body["paths"], serde_json::json!(["README.md"]), "{body}");
    assert_eq!(sc.disk("README.md").as_deref(), Some(edit));

    // With the id the agent's edit has, the same apply goes through.
    let current = crate::workspace_git::blob_oid(edit.as_bytes());
    let response = reqwest::Client::new()
        .post(format!("{base}/apply-json"))
        .json(&serde_json::json!({
            "manifest": {
                "projectId": sc.config.project_id,
                "files": [{ "path": "README.md", "size": 12 }],
                "deletes": [],
                "expected": { "README.md": current },
            },
            "archiveBase64": apply_archive("README.md", b"from editor\n"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(sc.disk("README.md").as_deref(), Some("from editor\n"));
    server.abort();
}

/// An edit saved while a Desktop `/apply` runs, after it compared `expected`
/// with the folder, is refused like a stale one, and stays. With
/// `keepChanged` neither it nor a stale path stops the rest, the answer names
/// both, and the version saved next holds the newer text.
#[tokio::test(flavor = "multi_thread")]
async fn apply_route_keeps_an_edit_saved_while_it_runs() {
    const EDITED: &str = "z-edited-while-the-route-applies.md";
    const STALE: &str = "stale.md";
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let blob = crate::workspace_git::blob_oid;
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    let files: [(&str, &[u8]); 3] = [
        ("README.md", b"applied\n"),
        (EDITED, b"applied\n"),
        (STALE, b"applied\n"),
    ];
    let apply = |keep_changed: Option<bool>, stale: &[u8]| {
        sc.write(EDITED, b"old\n");
        sc.write(STALE, stale);
        let edited = sc.ws.join(EDITED);
        crate::exchange::second_hand::acts_at(EDITED, move |moment| {
            if moment == 0 {
                fs::write(&edited, b"edit\n").unwrap();
            }
        });
        let mut manifest = serde_json::json!({
            "projectId": sc.config.project_id,
            "files": files.map(|(path, content)| {
                serde_json::json!({ "path": path, "size": content.len() })
            }),
            "deletes": [],
            "expected": {
                "README.md": blob(README.as_bytes()),
                EDITED: blob(b"old\n"),
                STALE: blob(b"old\n"),
            },
        });
        if let Some(keep_changed) = keep_changed {
            manifest["keepChanged"] = keep_changed.into();
        }
        let request = client
            .post(format!("{base}/apply-json"))
            .json(&serde_json::json!({
                "manifest": manifest,
                "archiveBase64": apply_archive_of(&files),
            }));
        async move {
            let response = request.send().await.unwrap();
            let status = response.status().as_u16();
            (status, response.json::<serde_json::Value>().await.unwrap())
        }
    };

    for keep_changed in [None, Some(false)] {
        let (status, body) = apply(keep_changed, b"old\n").await;
        assert_eq!(
            (status, body["code"].as_str()),
            (409, Some("head_moved")),
            "{body}"
        );
        assert_eq!(body["paths"], serde_json::json!([EDITED]), "{body}");
        assert_eq!(sc.disk("README.md").as_deref(), Some(README));
        assert_eq!(sc.disk(EDITED).as_deref(), Some("edit\n"));
        assert_eq!(sc.disk(STALE).as_deref(), Some("old\n"));
    }

    let (status, body) = apply(Some(true), b"edit\n").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["keptPaths"],
        serde_json::json!([STALE, EDITED]),
        "{body}"
    );
    assert_eq!(body["fileCount"], 1, "{body}");
    let saved = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["README.md", EDITED, STALE] }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), reqwest::StatusCode::OK);
    for (path, holds) in [
        ("README.md", "applied\n"),
        (EDITED, "edit\n"),
        (STALE, "edit\n"),
    ] {
        assert_eq!(sc.disk(path).as_deref(), Some(holds), "{path}");
        assert_eq!(sc.remote_file(path).as_deref(), Some(holds), "{path}");
    }
    server.abort();
}

/// Creating a file over a link listings hide (the client read the path as
/// absent) answers as on the hosted gateway: 400 `unsupported_entry` when
/// the version the client read (`baseRev`) had this same link, since
/// reading again cannot show it; 409 `head_moved` when the link is not what
/// that version had, when no version is named, and for an
/// `autoCommitAfterApply` apply (the managed-files bootstrap reads again
/// and leaves the path alone).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn creating_over_a_hidden_link_is_unsupported_unless_it_changed_since() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let before = sc.push_other(&[("AGENTS.md", Some(b"agents\n"))], "agents");
    std::os::unix::fs::symlink("AGENTS.md", sc.other.join("CLAUDE.md")).unwrap();
    let linked = sc.push_other(&[], "a link");
    sc.publish(Selection::None);
    assert!(fs::symlink_metadata(sc.ws.join("CLAUDE.md"))
        .unwrap()
        .file_type()
        .is_symlink());
    let head = git_in(&sc.ws, &["--git-dir", ".instafy/.git", "rev-parse", "HEAD"]);
    assert_eq!(head, linked);
    let (base, server) = serve(&sc).await;
    let create = |extra: serde_json::Value| {
        let mut manifest = serde_json::json!({
            "projectId": sc.config.project_id,
            "files": [{ "path": "CLAUDE.md", "size": 5 }],
            "deletes": [],
            "expected": { "CLAUDE.md": null },
        });
        if let (Some(fields), serde_json::Value::Object(extra)) = (manifest.as_object_mut(), extra)
        {
            fields.extend(extra);
        }
        let base = base.clone();
        async move {
            let response = reqwest::Client::new()
                .post(format!("{base}/apply-json"))
                .json(&serde_json::json!({
                    "manifest": manifest,
                    "archiveBase64": apply_archive("CLAUDE.md", b"mine\n"),
                }))
                .send()
                .await
                .unwrap();
            let status = response.status().as_u16();
            let body: serde_json::Value = response.json().await.unwrap();
            (status, body)
        }
    };

    // The version the person read had this same link.
    let (status, body) = create(serde_json::json!({ "baseRev": linked })).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (400, Some("unsupported_entry")),
        "{body}"
    );
    assert_eq!(body["paths"], serde_json::json!(["CLAUDE.md"]), "{body}");

    // The link appeared after the version the person read; no version; a
    // bootstrap.
    for extra in [
        serde_json::json!({ "baseRev": before }),
        serde_json::json!({}),
        serde_json::json!({ "baseRev": linked, "autoCommitAfterApply": true }),
    ] {
        let (status, body) = create(extra.clone()).await;
        assert_eq!(
            (status, body["code"].as_str()),
            (409, Some("head_moved")),
            "{extra}: {body}"
        );
        assert_eq!(
            body["paths"],
            serde_json::json!(["CLAUDE.md"]),
            "{extra}: {body}"
        );
    }
    assert!(fs::symlink_metadata(sc.ws.join("CLAUDE.md"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(sc.main(), linked);
    server.abort();
}

/// The single-tenant routes serve one checkout. A gateway configuration
/// gets the hosted routes, which keep no working copy, so these refuse it
/// before anything touches the workspace root.
#[test]
fn the_single_tenant_routes_refuse_a_gateway_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let project_id = Uuid::new_v4();
    let config = ServerConfig {
        project_id,
        origin_id: Uuid::nil(),
        workspace_root: root.clone(),
        git_remote_url: None,
        git_remote_base_url: Some("file:///nowhere".to_string()),
        git_branch: "main".to_string(),
        git_remote_name: "origin".to_string(),
        git_author_name: "Instafy Origin".to_string(),
        git_author_email: "origin@instafy.dev".to_string(),
        bind_host: "127.0.0.1".to_string(),
        bind_port: 0,
        controller_base_url: Url::parse("http://127.0.0.1:9").unwrap(),
        controller_internal_token: None,
        controller_token_source: None,
        jwks_url: Url::parse("http://127.0.0.1:9/.well-known/jwks.json").unwrap(),
        skip_auth: true,
        enable_presence_heartbeat: false,
        presence_interval: Duration::from_secs(60),
        max_archive_bytes: 1024 * 1024,
        staging_base: None,
        multi_tenant: true,
        hosted_checkout: false,
    };
    let client = reqwest::Client::new();
    let validator = crate::auth::TokenValidator::new(client.clone(), config.jwks_url.clone());
    let refused = crate::routes::AppState::new(
        std::sync::Arc::new(config),
        validator,
        client,
        root.clone(),
        None,
    )
    .err()
    .expect("a gateway configuration is refused");
    assert_eq!(refused.kind(), std::io::ErrorKind::InvalidInput);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
}

/// Restore and dismiss change canonical for everyone, so they take the
/// workspace lease holder's `fs.write` token: an `fs.read` token, or an
/// `fs.write` token of a lease that is no longer the live one, is refused
/// before anything is minted or removed. Listing takes `fs.read`.
#[tokio::test(flavor = "multi_thread")]
async fn recovery_writes_need_the_live_lease_holders_write_token() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    let commit = push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "Unsaved edits",
        &reference,
    );
    let lease_id = Uuid::new_v4();
    let user_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let controller =
        StubController::start(sc.config.project_id, lease_id, user_id, runtime_id).await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let reader = controller.origin_token_with(
        &config,
        lease_id,
        user_id,
        runtime_id,
        serde_json::json!({ "scopes": ["fs.read"] }),
    );
    let stale_writer = controller.origin_token(&config, Uuid::new_v4(), user_id, runtime_id);
    let writer = controller.origin_token(&config, lease_id, user_id, runtime_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();
    let body = serde_json::json!({ "ref": reference, "rev": commit });

    for token in [&reader, &stale_writer] {
        for route in ["restore", "dismiss"] {
            let response = client
                .post(format!("{base}/git/recovery/{route}"))
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                reqwest::StatusCode::UNAUTHORIZED,
                "{route}"
            );
        }
    }
    assert_eq!(sc.remote_refs(&reference).len(), 1);
    assert!(sc.remote_file("notes.md").is_none());
    {
        let calls = controller.calls.lock().unwrap();
        assert!(
            calls
                .git_tokens
                .iter()
                .all(|(bearer, _)| bearer != &reader && bearer != &stale_writer),
            "a refused caller's token was exchanged"
        );
    }

    // Listing takes fs.read; the live lease holder may remove the work.
    let response = client
        .get(format!("{base}/git/recovery"))
        .bearer_auth(&reader)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let response = client
        .post(format!("{base}/git/recovery/dismiss"))
        .bearer_auth(&writer)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert!(sc.remote_refs(&reference).is_empty());
    server.abort();
    controller.server.abort();
}

/// The pseudonym the controller issues for one person in one space.
const PSEUDONYM: &str = "p1-3ujoyn5txgxsverj7psd@users.noreply.instafy.dev";

/// A Desktop "save everything" or revert with a person's token is authored
/// by the per-space pseudonym and display name from the token, committed by
/// the origin; a job's token, or one from a controller without pseudonyms,
/// commits as the origin. No user id ever reaches permanent history.
#[tokio::test(flavor = "multi_thread")]
async fn user_saves_never_write_a_user_id_into_history() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let lease_id = Uuid::new_v4();
    let user_id = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let controller =
        StubController::start(sc.config.project_id, lease_id, user_id, runtime_id).await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let person = controller.origin_token_with(
        &config,
        lease_id,
        user_id,
        runtime_id,
        serde_json::json!({ "author_name": "Ada Lovelace", "author_email": PSEUDONYM }),
    );
    let job = controller.origin_token_with(
        &config,
        lease_id,
        user_id,
        runtime_id,
        serde_json::json!({
            "author_name": "Ada Lovelace",
            "author_email": PSEUDONYM,
            "run_id": Uuid::new_v4().to_string(),
        }),
    );
    let older_controller = controller.origin_token(&config, lease_id, user_id, runtime_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();
    let head = |format: &str| {
        git_in(
            &sc.remote,
            &["log", "-1", &format!("--format={format}"), "main"],
        )
    };

    // A person's save: the pseudonym authors it, the origin commits it.
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nfrom the user\n");
    let response = client
        .post(format!("{base}/git/sync"))
        .bearer_auth(&person)
        .json(&serde_json::json!({ "message": "Save version" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert!(sc.remote_file("doc.md").unwrap().contains("from the user"));
    let saved = head("%H");
    assert_eq!(
        head("%an <%ae> | %cn <%ce> | %s"),
        format!("Ada Lovelace <{PSEUDONYM}> | Instafy Origin <origin@instafy.dev> | Save version")
    );

    // A person's revert is theirs too.
    let response = client
        .post(format!("{base}/git/revert-commit"))
        .bearer_auth(&person)
        .json(&serde_json::json!({ "commit": saved }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        head("%an <%ae> | %cn <%ce>"),
        format!("Ada Lovelace <{PSEUDONYM}> | Instafy Origin <origin@instafy.dev>")
    );

    // A job's save and a save with an older controller's token: the origin.
    for (token, line) in [
        (&job, "from a job"),
        (&older_controller, "from an older token"),
    ] {
        sc.write("doc.md", format!("alpha\n{line}\n").as_bytes());
        let response = client
            .post(format!("{base}/git/sync"))
            .bearer_auth(token)
            .json(&serde_json::json!({ "message": "Save version" }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            head("%an <%ae> | %cn <%ce> | %s"),
            "Instafy Origin <origin@instafy.dev> | Instafy Origin <origin@instafy.dev> | Save version"
        );
    }

    // A person's restore of unsaved work is theirs too.
    let reference = recovery_ref_name(&sc, "20261005T120000Z-unsaved-0123456789ab");
    push_to_ref(
        &sc,
        &[("notes.md", Some(b"notes\n"))],
        &[],
        "edits",
        &reference,
    );
    let response = client
        .post(format!("{base}/git/recovery/restore"))
        .bearer_auth(&person)
        .json(&serde_json::json!({ "ref": reference }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        head("%an <%ae> | %cn <%ce> | %s"),
        format!(
            "Ada Lovelace <{PSEUDONYM}> | Instafy Origin <origin@instafy.dev> | Restore unsaved work"
        )
    );

    let log = git_in(
        &sc.remote,
        &["log", "--format=%an <%ae> | %cn <%ce> | %B", "main"],
    );
    assert!(!log.contains(&user_id.to_string()), "{log}");
    server.abort();
    controller.server.abort();
}

/// The provider's checkout eviction reads the marker a clean shutdown flush
/// writes; both name the same file.
#[test]
fn the_clean_stop_marker_is_the_one_eviction_reads() {
    let provider = include_str!("../../runtime-provider-core/src/allocator/checkout_eviction.rs");
    assert!(
        provider.contains(&format!(
            "CLEAN_STOP_MARKER: &str = \"{}\";",
            crate::server::CLEAN_STOP_MARKER
        )),
        "the provider's CLEAN_STOP_MARKER differs from the origin's"
    );
}

/// The conflict copy is stored before the merge that keeps `main`'s version
/// is pushed, so a push never lands without it (a crash right after the
/// push keeps it on a local ref for the next push).
#[test]
fn the_conflict_copy_exists_before_the_merge_is_pushed() {
    let sc = Scenario::new(Options::default());
    sc.write("README.md", b"one\nTWO BY AGENT\nthree\nfour\nfive\n");
    sc.push_other(
        &[("README.md", Some(b"one\ntwo by user\nthree\nfour\nfive\n"))],
        "user",
    );
    let ws = sc.ws.clone();
    let seen = std::rc::Rc::new(std::cell::RefCell::new(None::<bool>));
    let seen_in_hook = seen.clone();
    let _guard = with_push_hook(move |specs| {
        if specs.iter().any(|spec| spec.ends_with(":refs/heads/main")) {
            let refs = ig(
                &ws,
                &[
                    "for-each-ref",
                    "--format=%(refname)",
                    "refs/instafy/local-recovery/",
                ],
            );
            *seen_in_hook.borrow_mut() = Some(refs.contains("-conflict-"));
        }
        PushHookAction::Proceed
    });
    let report = sc.publish_paths(&["README.md"]);
    assert_eq!(*seen.borrow(), Some(true), "{report:?}");
    assert!(report
        .recovery_ref
        .as_deref()
        .is_some_and(|reference| reference.contains("-conflict-")));
    assert_eq!(report.unpushed_refs, 0);
}

/// Two dismissed `unpublished` refs from the same chain: the later one's
/// commits include the earlier one's. Neither ref's work reaches main, in
/// whatever order the markers are found.
#[test]
fn two_dismissals_on_one_chain_publish_neither() {
    let sc = Scenario::new(Options::default());
    let main_before = sc.main();
    let hook = close_main(&sc);
    sc.write("x.rs", b"fn x() {}\n");
    let first = sc.publish_paths(&["x.rs"]);
    assert_eq!(first.git_sync_status, SyncStatus::Unpublished, "{first:?}");
    let first_ref = first.recovery_ref.clone().expect("parked");
    sc.write("later.rs", b"fn later() {}\n");
    let second = sc.publish_paths(&["later.rs"]);
    assert_eq!(
        second.git_sync_status,
        SyncStatus::Unpublished,
        "{second:?}"
    );
    let second_ref = second.recovery_ref.clone().expect("parked");
    assert_ne!(first_ref, second_ref);
    for reference in [&first_ref, &second_ref] {
        assert!(
            reference.starts_with("refs/instafy/recovery/"),
            "{reference}"
        );
    }
    assert!(
        sc.recovery_file(&second_ref, "x.rs").is_some(),
        "the later copy carries the earlier work too"
    );
    fs::remove_file(hook).unwrap();

    git_in(&sc.remote, &["update-ref", "-d", &first_ref]);
    git_in(&sc.remote, &["update-ref", "-d", &second_ref]);
    let report = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(sc.main(), main_before, "{report:?}");
    assert!(sc.remote_file("x.rs").is_none());
    assert!(sc.remote_file("later.rs").is_none());
    assert!(!sc.anywhere_on_remote("fn later()"));
    assert!(sc.disk("later.rs").is_none());
    assert!(sc.disk("x.rs").is_none());
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT).len(), 2);

    // A later save publishes only itself.
    sc.write("y.rs", b"fn y() {}\n");
    let saved = sc.publish_paths(&["y.rs"]);
    assert_eq!(saved.git_sync_status, SyncStatus::Published, "{saved:?}");
    assert!(sc.remote_file("later.rs").is_none());
    assert!(sc.remote_file("x.rs").is_none());
}

/// A git whose branch moves fail, so a dismissal cannot be applied.
fn with_branch_moves_failing<T>(sc: &Scenario, body: impl FnOnce() -> T) -> T {
    let real_git = git_in(&sc.root, &["--exec-path"]);
    let real_git = Path::new(&real_git).join("git");
    let wrapper = sc.root.join("stuck-branch-git");
    install_script(
        &wrapper,
        &format!(
            "#!/bin/sh\nupdate=0\nhead=0\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    reset) echo 'reset broke' >&2; exit 1 ;;\n    update-ref) update=1 ;;\n    HEAD | 'instafy: move the checkout') head=1 ;;\n  esac\ndone\nif [ $update = 1 ] && [ $head = 1 ]; then echo 'branch move broke' >&2; exit 1; fi\nexec '{}' \"$@\"\n",
            real_git.display()
        ),
    );
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(wrapper));
    let result = body();
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    result
}

/// A dismissal that cannot be applied is not lost: its marker stays, the
/// stop publishes nothing, and the next publish applies it.
#[test]
fn a_dismissal_that_cannot_be_applied_is_retried_and_never_published() {
    let sc = Scenario::new(Options::default());
    let (local, reference) = parked_and_pushed(&sc);
    git_in(&sc.remote, &["update-ref", "-d", &reference]);
    let main_before = sc.main();

    let report = with_branch_moves_failing(&sc, || flush(&sc.ctx(true), false)).unwrap();
    assert!(report.publish.is_none(), "{report:?}");
    assert_eq!(sc.main(), main_before);
    assert!(!on_main(&sc, &local));
    assert_eq!(
        sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).len(),
        1,
        "the marker waits for the dismissal to be applied"
    );
    assert!(sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT).is_empty());

    // A save hits the same failure: it fails instead of sending the work.
    sc.write("y.rs", b"fn y() {}\n");
    let failed = with_branch_moves_failing(&sc, || {
        publish(
            &sc.ctx(true),
            PublishRequest {
                selection: Selection::Paths(vec!["y.rs".to_string()]),
                message: "instafy: agent sync".to_string(),
                author: None,
                budget: Duration::from_secs(30),
            },
        )
    });
    match failed {
        Err(crate::error::OriginError::WithReport { status, code, .. }) => {
            assert_eq!(status, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
            assert_eq!(code, crate::publish::DISMISSAL_NOT_APPLIED_CODE);
        }
        other => panic!("expected the dismissal's own error, got {other:?}"),
    }
    assert!(!on_main(&sc, &local));

    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert!(!on_main(&sc, &local), "{refreshed:?}");
    assert!(sc.remote_file("x.rs").is_none());
    assert!(sc.local_refs(LOCAL_RECOVERY_PUSHED_ROOT).is_empty());
    assert_eq!(sc.local_refs(LOCAL_RECOVERY_DISMISSED_ROOT).len(), 1);
}

/// A remote that accepts the connection and never answers: the stop's
/// fetch and push are stopped at its budget, and everything stays parked
/// locally for the next publish.
#[test]
fn a_hanging_remote_never_holds_a_flush_past_its_budget() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    sc.agent_commit(&["done.rs"], "finished work");
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nunsaved\n");
    // The kernel completes the handshake; nothing ever answers.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/remote.git", silent.local_addr().unwrap());
    let real = ig(&sc.ws, &["remote", "get-url", "origin"]);
    ig(&sc.ws, &["remote", "set-url", "origin", &url]);

    let started = Instant::now();
    let report =
        crate::publish::flush_within(&sc.ctx(true), false, Duration::from_secs(2)).unwrap();
    let elapsed = started.elapsed();
    ig(&sc.ws, &["remote", "set-url", "origin", &real]);
    drop(silent);

    assert!(elapsed < Duration::from_secs(5), "took {elapsed:?}");
    assert_eq!(report.unpushed_refs, 2, "{report:?}");
    assert!(report.publish.is_none(), "{report:?}");
    let refreshed = refresh(&sc.ctx(true)).unwrap();
    assert_eq!(refreshed.unpushed_refs, 0, "{refreshed:?}");
    assert_eq!(sc.remote_file("done.rs").as_deref(), Some("fn done() {}\n"));
}

/// The controller's save-only permission (no workspace lease) opens
/// `/git/flush` (and its resume) and nothing else, and is the credential the
/// origin exchanges for git.write.
#[tokio::test(flavor = "multi_thread")]
async fn a_save_only_permission_opens_the_flush_and_nothing_else() {
    let sc = Scenario::new(Options::default());
    let owner = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let runtime_lease_id = Uuid::new_v4();
    // The stand-in's workspace lease belongs to someone else, as when a
    // collaborator holds it on another runtime.
    let controller = StubController::start(
        sc.config.project_id,
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    )
    .await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let grant = controller.save_grant_token(&config, owner, runtime_id, runtime_lease_id);
    let mut other_origin = config.clone();
    other_origin.origin_id = Uuid::new_v4();
    let foreign = controller.save_grant_token(&other_origin, owner, runtime_id, runtime_lease_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();
    sc.write("notes.md", b"left behind\n");

    for (method, path, body) in [
        (
            "POST",
            "/git/sync",
            serde_json::json!({ "paths": ["notes.md"] }),
        ),
        (
            "POST",
            "/git/revert",
            serde_json::json!({ "paths": ["notes.md"] }),
        ),
        ("POST", "/apply-json", serde_json::json!({})),
        ("GET", "/entries", serde_json::Value::Null),
        ("GET", "/git/status", serde_json::Value::Null),
    ] {
        let request = match method {
            "GET" => client.get(format!("{base}{path}")),
            _ => client.post(format!("{base}{path}")).json(&body),
        };
        let response = request.bearer_auth(&grant).send().await.unwrap();
        assert_eq!(
            response.status(),
            reqwest::StatusCode::UNAUTHORIZED,
            "{method} {path} accepted the save-only permission"
        );
    }
    let response = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(&foreign)
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED,
        "a permission for another origin"
    );
    assert!(sc.local_refs("refs/instafy/").is_empty());

    let response = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(&grant)
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["unpushedRefs"], 0, "{body}");
    let parked = body["recoveryRefs"][0]["reference"].as_str().unwrap();
    assert_eq!(
        sc.recovery_file(parked, "notes.md").as_deref(),
        Some("left behind\n")
    );
    assert!(sc.remote_file("notes.md").is_none());
    {
        let calls = controller.calls.lock().unwrap();
        assert!(
            !calls.lease_checks.contains(&grant),
            "the permission needs no workspace lease check"
        );
        let writes: Vec<&String> = calls
            .git_tokens
            .iter()
            .filter(|(_, scopes)| scopes.iter().any(|scope| scope == "git.write"))
            .map(|(bearer, _)| bearer)
            .collect();
        assert_eq!(writes, vec![&grant]);
    }
    let resumed = client
        .post(format!("{base}/git/flush/resume"))
        .bearer_auth(&grant)
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resumed.status(), reqwest::StatusCode::OK);
    let resumed: serde_json::Value = resumed.json().await.unwrap();
    assert_eq!(resumed["resumed"], true, "{resumed}");
    server.abort();
    controller.server.abort();
}

/// The rolling save's grant opens `/workspace/persist` and nothing else;
/// other credentials (a stop's save-only permission, another origin's grant)
/// do not open it. A save that has nothing to push mints no git token.
#[tokio::test(flavor = "multi_thread")]
async fn a_persist_grant_opens_the_rolling_save_and_nothing_else() {
    let sc = Scenario::new(Options::default());
    let user = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let runtime_lease_id = Uuid::new_v4();
    let controller = StubController::start(
        sc.config.project_id,
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    )
    .await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let grant = controller.persist_grant(&config, user, runtime_id, runtime_lease_id);
    let save_only = controller.save_grant_token(&config, user, runtime_id, runtime_lease_id);
    let mut other_origin = config.clone();
    other_origin.origin_id = Uuid::new_v4();
    let foreign = controller.persist_grant(&other_origin, user, runtime_id, runtime_lease_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();
    sc.write("notes.md", b"in progress\n");

    for (method, path, body) in [
        (
            "POST",
            "/git/sync",
            serde_json::json!({ "paths": ["notes.md"] }),
        ),
        (
            "POST",
            "/git/flush",
            serde_json::json!({ "turnActive": false }),
        ),
        ("POST", "/apply-json", serde_json::json!({})),
        ("GET", "/entries", serde_json::Value::Null),
    ] {
        let request = match method {
            "GET" => client.get(format!("{base}{path}")),
            _ => client.post(format!("{base}{path}")).json(&body),
        };
        let response = request.bearer_auth(&grant).send().await.unwrap();
        assert_eq!(
            response.status(),
            reqwest::StatusCode::UNAUTHORIZED,
            "{method} {path} accepted the rolling save's grant"
        );
    }
    for bearer in [&save_only, &foreign] {
        let response = client
            .post(format!("{base}/workspace/persist"))
            .bearer_auth(bearer)
            .json(&serde_json::json!({ "reason": "tick" }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    }
    let response = client
        .post(format!("{base}/workspace/persist"))
        .bearer_auth(&grant)
        .json(&serde_json::json!({ "reason": "stop" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    assert!(sc.remote_refs("refs/instafy/").is_empty());

    let response = client
        .post(format!("{base}/workspace/persist"))
        .bearer_auth(&grant)
        .json(&serde_json::json!({ "reason": "tick" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["durable"], true, "{body}");
    let slots = sc.remote_refs("refs/instafy/recovery/");
    assert_eq!(slots.len(), 1, "{slots:?}");
    assert!(slots[0].0.ends_with("/working"), "{slots:?}");
    let mints = |calls: &ControllerCalls| {
        calls
            .git_tokens
            .iter()
            .filter(|(_, scopes)| scopes.iter().any(|scope| scope == "git.write"))
            .count()
    };
    let minted = mints(&controller.calls.lock().unwrap());
    assert_eq!(minted, 1);
    {
        let calls = controller.calls.lock().unwrap();
        assert!(
            !calls.lease_checks.contains(&grant),
            "the grant needs no workspace lease check"
        );
    }

    // Nothing changed: answered without a git token.
    let response = client
        .post(format!("{base}/workspace/persist"))
        .bearer_auth(&grant)
        .json(&serde_json::json!({ "reason": "turn_end" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(mints(&controller.calls.lock().unwrap()), minted);
    server.abort();
    controller.server.abort();
}

/// A rolling save asks the controller for write access without holding the
/// workspace: a stop that comes meanwhile takes the workspace at once and
/// answers in time, and the save gives up once its own answer comes.
#[tokio::test(flavor = "multi_thread")]
async fn a_rolling_save_waiting_on_the_controller_never_holds_up_a_stop() {
    let sc = Scenario::new(Options::default());
    let user = Uuid::new_v4();
    let runtime_id = Uuid::new_v4();
    let runtime_lease_id = Uuid::new_v4();
    let controller = StubController::start(
        sc.config.project_id,
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    )
    .await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let grant = controller.persist_grant(&config, user, runtime_id, runtime_lease_id);
    let save_only = controller.save_grant_token(&config, user, runtime_id, runtime_lease_id);
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    let client = reqwest::Client::new();
    sc.write("notes.md", b"in progress\n");
    *controller.git_write_delay.lock().unwrap() = Some(Duration::from_secs(15));

    let tick = {
        let client = client.clone();
        let base = base.clone();
        let grant = grant.clone();
        tokio::spawn(async move {
            client
                .post(format!("{base}/workspace/persist"))
                .bearer_auth(&grant)
                .json(&serde_json::json!({ "reason": "tick" }))
                .send()
                .await
                .unwrap()
                .status()
        })
    };
    // The tick is waiting for its write credential.
    let asked = Instant::now();
    while controller.calls.lock().unwrap().git_tokens.is_empty() {
        assert!(
            asked.elapsed() < Duration::from_secs(20),
            "the tick never asked"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let started = Instant::now();
    let response = client
        .post(format!("{base}/git/flush"))
        .bearer_auth(&save_only)
        .json(&serde_json::json!({ "turnActive": true, "workingState": true }))
        .send()
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["workingState"]["durable"], true, "{body}");
    assert!(
        elapsed < Duration::from_secs(8),
        "the stop waited {elapsed:?}"
    );
    assert_eq!(
        tick.await.unwrap(),
        reqwest::StatusCode::SERVICE_UNAVAILABLE,
        "the tick gave up"
    );
    server.abort();
    controller.server.abort();
}

/// A rolling save is refused off a hosted checkout, waits for nothing while
/// another save holds the workspace (409 `busy`), and is refused while a
/// stop's fence is up (503 `stopping`).
#[tokio::test(flavor = "multi_thread")]
async fn the_rolling_save_route_is_hosted_only_and_yields_to_others() {
    let desktop = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    let (base, server) = serve(&desktop).await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{base}/workspace/persist"))
        .json(&serde_json::json!({ "reason": "tick" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    server.abort();

    let sc = Scenario::new(Options::default());
    sc.write("notes.md", b"in progress\n");
    let (base, server) = serve(&sc).await;
    let held = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws)
        .unwrap()
        .expect("the workspace lock");
    let response = client
        .post(format!("{base}/workspace/persist"))
        .json(&serde_json::json!({ "reason": "tick" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::CONFLICT);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "busy", "{body}");
    drop(held);
    assert!(sc.remote_refs("refs/instafy/").is_empty());

    // A stop's flush, then a tick: the fence answers.
    let response = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false, "workingState": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let flushed: serde_json::Value = response.json().await.unwrap();
    assert_eq!(flushed["workingState"]["durable"], true, "{flushed}");
    let response = client
        .post(format!("{base}/workspace/persist"))
        .json(&serde_json::json!({ "reason": "tick" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["code"], "stopping", "{body}");
    server.abort();
}

/// A stop that asks for the working folder's own save waits for a save in
/// flight to let the workspace go instead of refusing, and answers within
/// the controller's wait.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_with_a_save_waits_for_the_workspace_and_answers_in_time() {
    let sc = Scenario::new(Options::default());
    sc.write("notes.md", b"in progress\n");
    let client = reqwest::Client::new();
    let (base, server) = serve(&sc).await;
    let held = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws)
        .unwrap()
        .expect("the workspace lock");
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1500));
        drop(held);
    });
    let started = Instant::now();
    let response = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": true, "workingState": true }))
        .send()
        .await
        .unwrap();
    let elapsed = started.elapsed();
    release.join().unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    assert!(elapsed >= Duration::from_millis(1400), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(22), "{elapsed:?}");
    assert_eq!(body["workingState"]["durable"], true, "{body}");
    let refs = sc.remote_refs("refs/instafy/");
    assert_eq!(refs.len(), 1, "{refs:?}");
    assert!(refs[0].0.ends_with("/working"), "{refs:?}");

    // Without the flag a busy workspace is refused as before.
    let held = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws)
        .unwrap()
        .expect("the workspace lock");
    let response = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::CONFLICT);
    drop(held);
    server.abort();
}

/// A stop that ends with the working folder's own save answers within its
/// deadline when the workspace is busy at first and write access is slow to
/// come: it waits for each only with what is left of that deadline, and
/// keeps the work locally once it runs out.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_with_a_save_keeps_to_its_deadline_when_write_access_is_slow() {
    let sc = Scenario::new(Options::default());
    let controller = StubController::start(
        sc.config.project_id,
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    )
    .await;
    let mut config = sc.config.clone();
    config.skip_auth = false;
    config.controller_base_url = Url::parse(&controller.base).unwrap();
    config.jwks_url = Url::parse(&format!("{}/.well-known/jwks.json", controller.base)).unwrap();
    config.controller_internal_token = Some(MACHINE_TOKEN.to_string());
    let save_only =
        controller.save_grant_token(&config, Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let (base, server) = serve_config(config, sc.ws.clone()).await;
    sc.write("notes.md", b"in progress\n");
    *controller.git_write_delay.lock().unwrap() = Some(Duration::from_secs(40));
    let held = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws)
        .unwrap()
        .expect("the workspace lock");
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(8));
        drop(held);
    });

    let started = Instant::now();
    let response = reqwest::Client::new()
        .post(format!("{base}/git/flush"))
        .bearer_auth(&save_only)
        .json(&serde_json::json!({ "turnActive": false, "workingState": true }))
        .send()
        .await
        .unwrap();
    let elapsed = started.elapsed();
    release.join().unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = response.json().await.unwrap();
    // The waits end at the 22 s deadline; the local parking after it is
    // not timed and takes a few seconds on a loaded machine. Waiting for
    // the controller's answer instead would take 8 s + 40 s.
    assert!(
        elapsed >= Duration::from_secs(21) && elapsed < Duration::from_secs(32),
        "the stop took {elapsed:?}"
    );
    assert_eq!(body["workingState"]["durable"], false, "{body}");
    assert!(sc.remote_refs("refs/instafy/").is_empty(), "{body}");
    server.abort();
    controller.server.abort();
}

/// The server's answer to a rolling save, asked again as long as it is
/// `passing`.
async fn rolling_save_after(passing: reqwest::StatusCode, base: &str) -> reqwest::Response {
    let waited = Instant::now();
    loop {
        let answer = reqwest::Client::new()
            .post(format!("{base}/workspace/persist"))
            .json(&serde_json::json!({ "reason": "tick" }))
            .send()
            .await
            .unwrap();
        if answer.status() != passing {
            return answer;
        }
        assert!(
            waited.elapsed() < Duration::from_secs(30),
            "still {passing}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The controller gives up on a stop's flush while it waits for the
/// workspace, and the stop does not happen. The stop flag goes down with the
/// dropped request, so rolling saves go on.
#[tokio::test(flavor = "multi_thread")]
async fn a_flush_the_controller_gave_up_on_lowers_the_stop_flag() {
    use reqwest::StatusCode;
    let sc = Scenario::new(Options::default());
    sc.write("notes.md", b"in progress\n");
    let (base, server) = serve(&sc).await;
    let held = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws)
        .unwrap()
        .expect("the workspace lock");
    // A rolling save is answered 503 while the flag is up, and else 409, as
    // long as `held` has the workspace.
    let asked = Instant::now();
    let flush = reqwest::Client::new()
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false, "workingState": true }))
        .send();
    tokio::select! {
        answer = flush => panic!("the flush answered: {answer:?}"),
        answer = rolling_save_after(StatusCode::CONFLICT, &base) => {
            assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    // The controller gave up with that. The workspace is let go only once the
    // server has noticed: until then the flush still waits for it, and would
    // run. One that goes on gives up by itself, and not before 22 seconds.
    let answer = rolling_save_after(StatusCode::SERVICE_UNAVAILABLE, &base).await;
    assert_eq!(answer.status(), StatusCode::CONFLICT);
    assert!(asked.elapsed() < Duration::from_secs(20), "it went on");
    drop(held);
    // The abandoned flush lets the workspace go once its wait ends.
    let waited = Instant::now();
    loop {
        if let Some(free) = crate::workspace_lock::try_acquire_workspace_apply_lock(&sc.ws).unwrap()
        {
            drop(free);
            break;
        }
        assert!(waited.elapsed() < Duration::from_secs(30), "still held");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(sc.remote_refs("refs/instafy/").is_empty(), "the flush ran");

    let response = rolling_save_after(StatusCode::CONFLICT, &base).await;
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["durable"], true, "{body}");
    server.abort();
}

/// Whether `commit` is an ancestor of any recovery ref on the remote.
fn under_a_remote_recovery_ref(sc: &Scenario, commit: &str) -> bool {
    sc.remote_refs("refs/instafy/").iter().any(|(_, rev)| {
        git_output(
            &sc.remote,
            &["merge-base", "--is-ancestor", commit, rev],
            None,
        )
        .status
        .success()
    })
}

/// A stop that applies a dismissal also parks the unsaved edits it found.
/// The copy parked before the dismissal was seen sits on the dismissed
/// commit; it is never pushed as it is. Whatever reaches canonical holds
/// the edits without the dismissed files or commits, with one dismissal or
/// two on one chain under a later commit.
#[test]
fn a_stop_that_applies_a_dismissal_pushes_no_copy_of_it() {
    for dismissals in [1, 2] {
        let sc = Scenario::new(Options::default());
        let hook = close_main(&sc);
        sc.write("x.rs", b"fn x() {}\n");
        let first = sc.publish_paths(&["x.rs"]);
        let mut dismissed = vec![(sc.head(), first.recovery_ref.clone().expect("parked"))];
        if dismissals == 2 {
            sc.write("later.rs", b"fn later() {}\n");
            let second = sc.publish_paths(&["later.rs"]);
            dismissed.push((sc.head(), second.recovery_ref.clone().expect("parked")));
        }
        fs::remove_file(hook).unwrap();
        if dismissals == 2 {
            sc.write("z.rs", b"fn z() {}\n");
            sc.agent_commit(&["z.rs"], "work after the dismissed commits");
        }
        sc.write("dirty.md", b"unsaved edit\n");
        for (_, reference) in &dismissed {
            git_in(&sc.remote, &["update-ref", "-d", reference]);
        }

        let report = flush(&sc.ctx(true), false).unwrap();
        assert_eq!(report.unpushed_refs, 0, "{dismissals}: {report:?}");
        assert!(!sc.path_anywhere_on_remote("x.rs"), "{dismissals}");
        assert!(!sc.path_anywhere_on_remote("later.rs"), "{dismissals}");
        for (commit, _) in &dismissed {
            assert!(!on_main(&sc, commit), "{dismissals}");
            assert!(
                !under_a_remote_recovery_ref(&sc, commit),
                "{dismissals}: a pushed recovery ref builds on a dismissed commit"
            );
        }
        let unsaved: Vec<(String, String)> = sc
            .remote_refs("refs/instafy/recovery/")
            .into_iter()
            .filter(|(name, _)| name.contains("-unsaved-"))
            .collect();
        assert_eq!(unsaved.len(), 1, "{dismissals}: {unsaved:?}");
        assert_eq!(
            sc.recovery_file(&unsaved[0].0, "dirty.md").as_deref(),
            Some("unsaved edit\n"),
            "{dismissals}"
        );
        if dismissals == 2 {
            assert_eq!(sc.remote_file("z.rs").as_deref(), Some("fn z() {}\n"));
        }
        // The report names no dismissed ref as kept.
        for (_, reference) in &dismissed {
            let name = reference.rsplit('/').next().unwrap();
            assert!(
                report.recovery_refs.iter().all(|entry| entry.name != name),
                "{dismissals}: {report:?}"
            );
        }
        assert_eq!(sc.disk("dirty.md").as_deref(), Some("unsaved edit\n"));
    }
}

/// Copies parked before a dismissal is applied (a stop whose dismissal
/// cannot be applied, or a stop without write access that never saw it)
/// carry the dismissed commit under a later one. They are never pushed as
/// they are: what is pushed is the later work without the dismissed file,
/// and once the later commit is saved nothing of it is left on a recovery
/// ref.
#[test]
fn copies_parked_before_a_dismissal_never_push_the_dismissed_work() {
    for case in ["dismissal_fails_in_the_stop", "stop_without_write_access"] {
        let sc = Scenario::new(Options::default());
        let (local, reference) = parked_and_pushed(&sc);
        sc.write("later.rs", b"fn later() {}\n");
        let later = sc.agent_commit(&["later.rs"], "later work");
        sc.write("dirty.md", b"unsaved edit\n");
        git_in(&sc.remote, &["update-ref", "-d", &reference]);

        if case == "dismissal_fails_in_the_stop" {
            let report = with_branch_moves_failing(&sc, || flush(&sc.ctx(true), false)).unwrap();
            assert!(report.publish.is_none(), "{case}: {report:?}");
            assert_eq!(report.unpushed_refs, 0, "{case}: {report:?}");
            assert!(!sc.path_anywhere_on_remote("x.rs"), "{case}");
            assert!(!under_a_remote_recovery_ref(&sc, &local), "{case}");
            let kept: Vec<(String, String)> = sc.remote_refs("refs/instafy/recovery/");
            assert!(
                kept.iter()
                    .any(|(name, _)| sc.recovery_file(name, "later.rs").as_deref()
                        == Some("fn later() {}\n")),
                "{case}: the later work is kept: {kept:?}"
            );
            assert!(
                kept.iter()
                    .any(|(name, _)| sc.recovery_file(name, "dirty.md").as_deref()
                        == Some("unsaved edit\n")),
                "{case}: the unsaved edit is kept: {kept:?}"
            );
        } else {
            let report = flush(&sc.ctx(false), false).unwrap();
            assert!(report.unpushed_refs >= 1, "{case}: {report:?}");
            assert!(sc.remote_refs("refs/instafy/").is_empty(), "{case}");
        }

        // The next start applies the dismissal and saves the later commit.
        let refreshed = refresh(&sc.ctx(true)).unwrap();
        assert_eq!(refreshed.unpushed_refs, 0, "{case}: {refreshed:?}");
        assert_eq!(
            sc.remote_file("later.rs").as_deref(),
            Some("fn later() {}\n"),
            "{case}"
        );
        assert!(sc.remote_file("x.rs").is_none(), "{case}");
        assert!(!on_main(&sc, &local), "{case}");
        assert!(!on_main(&sc, &later), "{case}: replayed, not the original");
        assert!(!sc.path_anywhere_on_remote("x.rs"), "{case}");
        assert!(!under_a_remote_recovery_ref(&sc, &local), "{case}");
        let left: Vec<(String, String)> = sc
            .remote_refs("refs/instafy/recovery/")
            .into_iter()
            .filter(|(name, _)| {
                sc.recovery_file(name, "later.rs").is_some() && !name.contains("-unsaved-")
            })
            .collect();
        assert!(
            left.is_empty(),
            "{case}: saved later work stays on a recovery ref: {left:?}"
        );
        assert_eq!(sc.disk("dirty.md").as_deref(), Some("unsaved edit\n"));
    }
}

/// A stop that did not happen (the controller skipped it after the flush)
/// lifts the save fence with the flush's own credential; saves go through
/// again without waiting for the next turn's refresh.
#[tokio::test(flavor = "multi_thread")]
async fn a_resume_after_a_skipped_stop_lets_saves_through() {
    let sc = Scenario::new(Options::default());
    let (base, server) = serve(&sc).await;
    let client = reqwest::Client::new();
    sc.write("doc.md", b"alpha\nbeta\ngamma\ndelta\nkept\n");
    let flushed = client
        .post(format!("{base}/git/flush"))
        .json(&serde_json::json!({ "turnActive": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(flushed.status(), reqwest::StatusCode::OK);
    let refused = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);
    let resumed = client
        .post(format!("{base}/git/flush/resume"))
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resumed.status(), reqwest::StatusCode::OK);
    let body: serde_json::Value = resumed.json().await.unwrap();
    assert_eq!(body["resumed"], true, "{body}");
    let saved = client
        .post(format!("{base}/git/sync"))
        .json(&serde_json::json!({ "paths": ["doc.md"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), reqwest::StatusCode::OK);
    assert!(sc.remote_file("doc.md").unwrap().contains("kept"));
    // A second resume finds no fence.
    let again: serde_json::Value = client
        .post(format!("{base}/git/flush/resume"))
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(again["resumed"], false, "{again}");
    server.abort();
}

/// A stop's network call that runs out of time gets SIGTERM first, so git
/// can remove the lock files it holds before it exits.
#[test]
fn a_network_call_out_of_time_is_asked_to_stop_first() {
    let sc = Scenario::new(Options::default());
    sc.write("done.rs", b"fn done() {}\n");
    sc.agent_commit(&["done.rs"], "finished work");
    let real_git = git_in(&sc.root, &["--exec-path"]);
    let real_git = Path::new(&real_git).join("git");
    let marker = sc.root.join("asked-to-stop");
    let wrapper = sc.root.join("slow-fetch-git");
    install_script(
        &wrapper,
        &format!(
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = fetch ]; then\n    sleep 30 &\n    pid=$!\n    trap 'touch \"{}\"; kill $pid; exit 143' TERM\n    wait $pid\n    exit 1\n  fi\ndone\nexec '{}' \"$@\"\n",
            marker.display(),
            real_git.display()
        ),
    );
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(wrapper));
    let started = Instant::now();
    let report = crate::publish::flush_within(&sc.ctx(true), false, Duration::from_secs(3));
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    let report = report.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "{:?}",
        started.elapsed()
    );
    assert!(marker.exists(), "the fetch was killed without SIGTERM");
    assert_eq!(report.unpushed_refs, 1, "{report:?}");
}

/// Discarding a file through Desktop's `/git/revert` puts back that file
/// alone: its name is read as a name, never as a pattern. A tracked
/// sibling such a pattern would match (`notes1.md` for `notes[1].md`,
/// `app/i.tsx` for `app/[id].tsx`) keeps its unsaved edit, and a new file
/// of such a name is removed instead of a tracked sibling being put back
/// in its place.
#[tokio::test(flavor = "multi_thread")]
async fn a_discard_puts_back_only_the_file_it_names() {
    let sc = Scenario::new(Options {
        desktop: true,
        ..Options::default()
    });
    sc.push_other(
        &[
            ("notes1.md", Some(b"saved one\n")),
            ("notes[1].md", Some(b"saved bracket\n")),
            ("app/i.tsx", Some(b"saved i\n")),
            ("app/[id].tsx", Some(b"saved id\n")),
            ("draft1.md", Some(b"saved draft\n")),
        ],
        "names that read as patterns",
    );
    sc.publish(Selection::None);
    assert_eq!(sc.disk("notes1.md").as_deref(), Some("saved one\n"));
    sc.write("notes1.md", b"unsaved one\n");
    sc.write("notes[1].md", b"discard me\n");
    sc.write("app/i.tsx", b"unsaved i\n");
    sc.write("app/[id].tsx", b"discard me\n");
    sc.write("draft1.md", b"unsaved draft\n");
    sc.write("draft[1].md", b"new, discard me\n");

    let (base, server) = serve(&sc).await;
    let response = reqwest::Client::new()
        .post(format!("{base}/git/revert"))
        .json(&serde_json::json!({
            "paths": ["notes[1].md", "app/[id].tsx", "draft[1].md"]
        }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    server.abort();

    assert_eq!(status, reqwest::StatusCode::OK, "{body}");
    assert_eq!(
        body["reverted"],
        serde_json::json!(["app/[id].tsx", "notes[1].md"]),
        "{body}"
    );
    assert_eq!(
        body["removed"],
        serde_json::json!(["draft[1].md"]),
        "{body}"
    );
    assert_eq!(sc.disk("notes[1].md").as_deref(), Some("saved bracket\n"));
    assert_eq!(sc.disk("app/[id].tsx").as_deref(), Some("saved id\n"));
    assert_eq!(sc.disk("draft[1].md"), None);
    assert_eq!(sc.disk("notes1.md").as_deref(), Some("unsaved one\n"));
    assert_eq!(sc.disk("app/i.tsx").as_deref(), Some("unsaved i\n"));
    assert_eq!(sc.disk("draft1.md").as_deref(), Some("unsaved draft\n"));
}

// ---------------------------------------------------------------------------
// New names a disk ignoring case or Unicode form takes for another entry.
// ---------------------------------------------------------------------------

/// Plain git in `dir` with `input` on stdin; its output, trimmed.
fn git_with_input(dir: &Path, args: &[&str], input: Option<&[u8]>) -> String {
    let output = git_output(dir, args, input);
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .to_string()
}

/// Stage `entries` (`None` removes) through stdin alone, with `git`
/// running in the repository: no disk here needs to hold the names, and
/// git on macOS composes the names it is given as arguments.
fn stage_entries(
    git: impl Fn(&[&str], Option<&[u8]>) -> String,
    entries: &[(&str, Option<&[u8]>)],
) {
    let mut info = Vec::new();
    for (path, content) in entries {
        let line = match content {
            Some(bytes) => format!(
                "100644 {}\t{path}",
                git(&["hash-object", "-w", "--stdin"], Some(bytes))
            ),
            None => format!("0 {}\t{path}", "0".repeat(40)),
        };
        info.extend_from_slice(line.as_bytes());
        info.push(0);
    }
    git(&["update-index", "-z", "--index-info"], Some(&info));
}

impl Scenario {
    /// Commit `entries` in the workspace as the agent, through its index
    /// alone ([`stage_entries`]), as a runtime on a disk that tells case
    /// apart can.
    fn agent_commit_entries(&self, entries: &[(&str, Option<&[u8]>)], message: &str) -> String {
        let git = |args: &[&str], input: Option<&[u8]>| {
            let mut full = vec!["--git-dir", ".instafy/.git", "--work-tree", "."];
            full.extend_from_slice(args);
            git_with_input(&self.ws, &full, input)
        };
        stage_entries(git, entries);
        ig(
            &self.ws,
            &[
                "-c",
                "user.name=Ada Agent",
                "-c",
                "user.email=ada@example.com",
                "commit",
                "-q",
                "--no-gpg-sign",
                "-m",
                message,
            ],
        );
        ig(&self.ws, &["rev-parse", "HEAD"])
    }

    /// Someone else saves `entries` to canonical main through the index
    /// alone ([`stage_entries`]).
    fn push_other_entries(&self, entries: &[(&str, Option<&[u8]>)], message: &str) {
        let _ = git_output(
            &self.other,
            &["pull", "-q", "--ff-only", "origin", "main"],
            None,
        );
        stage_entries(
            |args: &[&str], input: Option<&[u8]>| git_with_input(&self.other, args, input),
            entries,
        );
        git_in(&self.other, &["commit", "-q", "-m", message]);
        git_in(&self.other, &["push", "-q", "origin", "main"]);
    }

    /// The paths `rev` (a ref or commit of canonical) holds, exactly as git
    /// stores them.
    fn remote_paths(&self, rev: &str) -> Vec<String> {
        let output = git_output(
            &self.remote,
            &["ls-tree", "-r", "-z", "--name-only", "--full-tree", rev],
            None,
        );
        assert!(output.status.success(), "{rev}");
        output
            .stdout
            .split(|byte| *byte == 0)
            .filter(|record| !record.is_empty())
            .map(|record| String::from_utf8(record.to_vec()).unwrap())
            .collect()
    }
}

/// A turn's new `todo.md` beside the `TODO.md` a person saved on `main`
/// meanwhile (the turn was stopped and resumed): a disk that ignores case
/// takes the two for one file, so the publish leaves `todo.md` off `main`,
/// as a person's save of it is refused (`path_alias`), and keeps the turn
/// on a `conflict` ref, which Unsaved work offers as such a name: keeping
/// the saved version lists it `path_alias` and keeps the ref. The rest of
/// the turn is published. A Desktop folder does not get `todo.md` back on
/// its disk, where it would be written over the person's `TODO.md`.
#[test]
fn a_new_name_main_holds_in_another_case_goes_to_a_conflict_ref() {
    for desktop in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            desktop,
            ..Options::default()
        });
        sc.write("todo.md", b"agent list\n");
        sc.write("plan.md", b"agent plan\n");
        sc.push_other(
            &[("TODO.md", Some(b"person list\n"))],
            "Save version: TODO.md",
        );

        let report = sc.publish_paths(&["todo.md", "plan.md"]);
        assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
        assert_eq!(report.conflicted_paths, vec!["todo.md".to_string()]);
        let on_main = sc.remote_paths("main");
        assert!(!on_main.contains(&"todo.md".to_string()), "{on_main:?}");
        assert_eq!(sc.remote_file("TODO.md").as_deref(), Some("person list\n"));
        assert_eq!(sc.remote_file("plan.md").as_deref(), Some("agent plan\n"));
        let reference = report.recovery_ref.clone().expect("conflict ref");
        assert!(reference.contains("-conflict-"), "{reference}");
        assert_eq!(
            sc.recovery_file(&reference, "todo.md").as_deref(),
            Some("agent list\n")
        );
        assert!(report.checkout_moved, "{report:?}");
        assert_eq!(sc.status(), "", "desktop {desktop}");
        assert_eq!(sc.disk("TODO.md").as_deref(), Some("person list\n"));

        let conflict = crate::publish::restore(
            &sc.ctx(true),
            crate::publish::RestoreRequest {
                reference: reference.clone(),
                ..Default::default()
            },
        );
        match conflict {
            Err(crate::error::OriginError::WithReport { code, report, .. }) => {
                assert_eq!(code, "restore_conflict");
                assert_eq!(report["paths"], serde_json::json!(["todo.md"]));
            }
            other => panic!("expected a restore conflict, got {other:?}"),
        }
        let kept = crate::publish::restore(
            &sc.ctx(true),
            crate::publish::RestoreRequest {
                reference: reference.clone(),
                keep: vec!["todo.md".to_string()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            kept.not_restored,
            vec![crate::recovery_view::NotRestored {
                path: "todo.md".to_string(),
                reason: crate::recovery_view::PATH_ALIAS,
            }]
        );
        assert!(!kept.ref_deleted, "{kept:?}");
        assert_eq!(sc.remote_refs(&reference).len(), 1);
    }
}

/// The same on a fast-forward: a turn on a checkout that holds `main`'s
/// `TODO.md` commits a `todo.md` beside it. `main` gets the rest of the
/// turn by one merge, without `todo.md`, which stays on a `conflict` ref.
#[test]
fn a_fast_forward_never_adds_a_name_main_holds_in_another_case() {
    let sc = Scenario::new(Options {
        hook: true,
        seed: vec![("TODO.md", b"person list\n".to_vec())],
        ..Options::default()
    });
    let before = sc.main();
    let local = sc.agent_commit_entries(
        &[
            ("todo.md", Some(b"agent list\n")),
            ("plan.md", Some(b"agent plan\n")),
        ],
        "agent work",
    );

    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(report.conflicted_paths, vec!["todo.md".to_string()]);
    let on_main = sc.remote_paths("main");
    assert!(!on_main.contains(&"todo.md".to_string()), "{on_main:?}");
    assert_eq!(sc.remote_file("TODO.md").as_deref(), Some("person list\n"));
    assert_eq!(sc.remote_file("plan.md").as_deref(), Some("agent plan\n"));
    let parents = git_in(&sc.remote, &["rev-list", "--parents", "-n", "1", "main"]);
    assert_eq!(parents, format!("{} {before} {local}", sc.main()));
    let reference = report.recovery_ref.clone().expect("conflict ref");
    assert!(reference.contains("-conflict-"), "{reference}");
    assert_eq!(
        sc.recovery_file(&reference, "todo.md").as_deref(),
        Some("agent list\n")
    );
}

/// A new name in another Unicode form of a name `main` gained (`café.md`
/// decomposed beside `main`'s composed one) is one name on such a disk
/// too, and goes to the `conflict` ref the same way.
#[test]
fn a_new_name_in_another_unicode_form_goes_to_a_conflict_ref() {
    let composed = "caf\u{e9}.md";
    let decomposed = "cafe\u{301}.md";
    let sc = Scenario::new(Options::default());
    sc.agent_commit_entries(
        &[
            (decomposed, Some(b"agent menu\n")),
            ("plan.md", Some(b"agent plan\n")),
        ],
        "agent work",
    );
    sc.push_other(&[(composed, Some(b"person menu\n"))], "Save version: menu");

    let report = sc.publish(Selection::None);
    assert_eq!(report.git_sync_status, SyncStatus::Partial, "{report:?}");
    assert_eq!(report.conflicted_paths, vec![decomposed.to_string()]);
    let on_main = sc.remote_paths("main");
    assert!(on_main.contains(&composed.to_string()), "{on_main:?}");
    assert!(!on_main.contains(&decomposed.to_string()), "{on_main:?}");
    assert_eq!(sc.remote_file("plan.md").as_deref(), Some("agent plan\n"));
    let reference = report.recovery_ref.clone().expect("conflict ref");
    assert!(sc
        .remote_paths(&reference)
        .contains(&decomposed.to_string()));
}

/// A pair of such names `main` already holds (`README.md` and `readme.md`,
/// saved before this rule) stays as it is and blocks no other publish: only
/// the names a publish adds are judged, on a merge and on a fast-forward
/// alike.
#[test]
fn a_pair_main_already_holds_blocks_no_other_publish() {
    let sc = Scenario::new(Options {
        hook: true,
        ..Options::default()
    });
    sc.push_other_entries(&[("readme.md", Some(b"lower\n"))], "an older save");
    sc.write("notes.md", b"agent notes\n");
    let merged = sc.publish_paths(&["notes.md"]);
    assert_eq!(merged.git_sync_status, SyncStatus::Published, "{merged:?}");
    sc.write("more.md", b"more\n");
    let next = sc.publish_paths(&["more.md"]);
    assert_eq!(next.git_sync_status, SyncStatus::Published, "{next:?}");
    let on_main = sc.remote_paths("main");
    for path in ["README.md", "readme.md", "notes.md", "more.md"] {
        assert!(on_main.contains(&path.to_string()), "{path}: {on_main:?}");
    }
    assert_eq!(sc.remote_file("readme.md").as_deref(), Some("lower\n"));
    assert_eq!(sc.remote_file("README.md").as_deref(), Some(README));
}

/// A rename of a file to another case of its own name (`README.md` to
/// `readme.md`) adds a name no other entry has once the old one is gone:
/// it is published, on a fast-forward and on a merge alike.
#[test]
fn a_case_rename_of_one_file_is_published() {
    for moved in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            ..Options::default()
        });
        sc.agent_commit_entries(
            &[("README.md", None), ("readme.md", Some(README.as_bytes()))],
            "rename the readme",
        );
        if moved {
            sc.push_other(
                &[("notes.md", Some(b"person notes\n"))],
                "Save version: notes.md",
            );
        }
        let report = sc.publish(Selection::None);
        assert_eq!(
            report.git_sync_status,
            SyncStatus::Published,
            "moved {moved}: {report:?}"
        );
        let on_main = sc.remote_paths("main");
        assert!(on_main.contains(&"readme.md".to_string()), "{on_main:?}");
        assert!(!on_main.contains(&"README.md".to_string()), "{on_main:?}");
    }
}

/// A revert that would bring back a name `main` now holds in another case
/// (a saved commit deleted `todo.md`, then a person saved `TODO.md`) is
/// refused (409 `path_alias`) before anything is written, as a person's
/// save of that name is. On a Desktop folder on a disk that ignores case
/// the inverse would otherwise land in the person's `TODO.md`, and the
/// publish, which leaves `todo.md` out, would then take that file off the
/// disk.
#[test]
fn a_revert_never_brings_back_a_name_main_holds_in_another_case() {
    for desktop in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            desktop,
            seed: vec![("todo.md", b"old list\n".to_vec())],
            ..Options::default()
        });
        let deleted = sc.push_other(&[("todo.md", None)], "Save version: remove todo.md");
        sc.push_other(
            &[("TODO.md", Some(b"person list\n"))],
            "Save version: TODO.md",
        );
        refresh(&sc.ctx(true)).unwrap();
        let (head, main) = (sc.head(), sc.main());

        match revert_commit(&sc.ctx(true), &deleted, None, None) {
            Err(crate::error::OriginError::ConflictPaths { code, paths, .. }) => {
                assert_eq!(code, "path_alias", "desktop {desktop}");
                assert_eq!(paths, vec!["todo.md".to_string()], "desktop {desktop}");
            }
            other => panic!("desktop {desktop}: expected path_alias, got {other:?}"),
        }
        assert_eq!(sc.head(), head, "desktop {desktop}");
        assert_eq!(sc.main(), main, "desktop {desktop}");
        assert_eq!(sc.status(), "", "desktop {desktop}");
        let names: Vec<String> = fs::read_dir(&sc.ws)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .filter(|name| name.eq_ignore_ascii_case("todo.md"))
            .collect();
        assert_eq!(names, vec!["TODO.md".to_string()], "desktop {desktop}");
        assert_eq!(sc.disk("TODO.md").as_deref(), Some("person list\n"));
    }
}

/// Commit `path` as a site's own backend does between turns
/// (packages/instafy-bind/src/save-owner.mjs): the bytes hashed with no
/// filters into a temporary index, `commit-tree`, HEAD moved by
/// compare-and-swap, and the checkout's index given the same entry without
/// stat data.
fn site_backend_commit(sc: &Scenario, path: &str, bytes: &[u8]) -> String {
    sc.write(path, bytes);
    let head = sc.head();
    let blob = git_output(
        &sc.ws,
        &[
            "--git-dir",
            ".instafy/.git",
            "hash-object",
            "-w",
            "--no-filters",
            "--stdin",
        ],
        Some(bytes),
    );
    assert!(blob.status.success());
    let blob = String::from_utf8_lossy(&blob.stdout).trim().to_string();
    let info = format!("100644 {blob}\t{path}\0");
    let tmp = tempfile::tempdir().unwrap();
    let index = tmp.path().join("index");
    let git = |args: &[&str], stdin: Option<&[u8]>| -> String {
        use std::io::Write as _;
        let mut command = crate::test_support::plain_git();
        command
            .current_dir(&sc.ws)
            .args(["--git-dir", ".instafy/.git", "--work-tree", "."])
            .args(args)
            .env("GIT_INDEX_FILE", &index)
            .env("GIT_AUTHOR_NAME", "Instafy site")
            .env("GIT_AUTHOR_EMAIL", "site@instafy.dev")
            .env("GIT_COMMITTER_NAME", "Instafy site")
            .env("GIT_COMMITTER_EMAIL", "site@instafy.dev")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.unwrap_or_default())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "git {args:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    };
    git(&["read-tree", &head], None);
    git(
        &["update-index", "-z", "--index-info"],
        Some(info.as_bytes()),
    );
    let tree = git(&["write-tree"], None);
    let commit = git(
        &["commit-tree", &tree, "-p", &head, "-F", "-"],
        Some(b"Save what the hello site recorded\n\nInstafy-Saved-By: site backend\n"),
    );
    ig(&sc.ws, &["update-ref", "HEAD", &commit, &head]);
    let real = git_output(
        &sc.ws,
        &[
            "--git-dir",
            ".instafy/.git",
            "--work-tree",
            ".",
            "update-index",
            "-z",
            "--index-info",
        ],
        Some(info.as_bytes()),
    );
    assert!(real.status.success());
    commit
}

/// A site's own backend saves the data files it wrote for clicks as a local
/// commit between turns. The pre-turn refresh and a stop's flush (with no
/// turn running) publish that commit as they publish a turn's: it reaches
/// canonical `main` as it is, nothing is parked as unsaved, no recovery copy
/// is left, and the checkout is clean.
#[test]
fn a_site_backends_commit_between_turns_is_published_and_never_parked() {
    for via_flush in [false, true] {
        let sc = Scenario::new(Options {
            hook: true,
            ..Options::default()
        });
        let records = b"{\"records\":[{\"value\":\"hi ada\"}]}\n";
        let saved = site_backend_commit(&sc, "hello/data/records/hello.json", records);
        assert_eq!(sc.status(), "", "the backend's save leaves nothing changed");
        sc.push_other(
            &[("notes/plan.md", Some(b"plan\n"))],
            "Save version: notes/plan.md",
        );
        if via_flush {
            let report = flush(&sc.ctx(true), false).unwrap();
            assert!(report.recovery_refs.is_empty(), "{report:?}");
            assert_eq!(report.parked_commits, 0, "{report:?}");
            assert_eq!(report.unpushed_refs, 0, "{report:?}");
            assert!(report.publish_error.is_none(), "{report:?}");
        } else {
            let report = refresh(&sc.ctx(true)).unwrap();
            assert_eq!(report.unpushed_refs, 0, "{report:?}");
        }
        assert_eq!(
            sc.remote_file("hello/data/records/hello.json").as_deref(),
            Some(std::str::from_utf8(records).unwrap()),
            "via_flush={via_flush}"
        );
        assert!(sc.remote_log().contains(&saved), "{}", sc.remote_log());
        assert_eq!(sc.remote_file("notes/plan.md").as_deref(), Some("plan\n"));
        assert!(sc.local_refs(LOCAL_RECOVERY_ROOT).is_empty());
        assert!(sc.remote_refs("refs/instafy/").is_empty());
        assert_eq!(sc.status(), "");
    }
}
