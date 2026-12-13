//! Helpers shared by the git tests: plain git processes for building
//! fixtures, remotes and clones. Production code never calls these.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use crate::workspace_git::WorkspaceGit;

pub(crate) fn git_in(dir: &Path, args: &[&str]) -> String {
    let output = git_output(dir, args, None);
    assert!(
        output.status.success(),
        "git {:?} in {:?} failed: {}{}",
        args,
        dir,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .to_string()
}

/// git for a test's own fixture, with none of the inherited variables that
/// would point it at another repository ([`crate::git::REPOSITORY_ENV`]):
/// run from `git rebase --exec` or a hook, a test's git would otherwise
/// init, configure, stage and commit in the repository that started it.
/// Every git a test starts itself is built here.
pub(crate) fn plain_git() -> Command {
    let mut command = Command::new("git");
    for key in crate::git::REPOSITORY_ENV {
        command.env_remove(key);
    }
    command
}

/// Plain git in `dir`, without global or system configuration, its output
/// captured.
fn git_command(dir: &Path, args: &[&str]) -> Command {
    let mut command = plain_git();
    command
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

pub(crate) fn git_output(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Output {
    let mut command = git_command(dir, args);
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    let mut child = command.spawn().expect("spawn git");
    if let Some(input) = stdin {
        use std::io::Write as _;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input)
            .expect("write git stdin");
    }
    child.wait_with_output().expect("wait for git")
}

/// [`git_output`] with `stdin`, given at most `limit`: past it the git
/// process is killed and the answer is `None`, so a test fails with a
/// message instead of waiting forever on a git that never returns.
pub(crate) fn git_output_within(
    dir: &Path,
    args: &[&str],
    stdin: &[u8],
    limit: std::time::Duration,
) -> Option<Output> {
    use std::io::{Read as _, Write as _};
    use std::os::unix::process::CommandExt as _;
    let mut command = git_command(dir, args);
    // Its own process group, so whatever git started goes with it.
    command.stdin(Stdio::piped()).process_group(0);
    let mut child = command.spawn().expect("spawn git");
    let mut input = child.stdin.take().unwrap();
    let input_bytes = stdin.to_vec();
    // Pipes are fed and drained on their own threads, so a full pipe never
    // looks like a git that does not return.
    let writer = std::thread::spawn(move || {
        let _ = input.write_all(&input_bytes);
    });
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        bytes
    });
    let err = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        bytes
    });
    let deadline = std::time::Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait().expect("wait for git") {
            break Some(status);
        }
        if std::time::Instant::now() >= deadline {
            let group = rustix::process::Pid::from_child(&child);
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    let _ = writer.join();
    let stdout = out.join().unwrap();
    let stderr = err.join().unwrap();
    status.map(|status| Output {
        status,
        stdout,
        stderr,
    })
}

/// Git in a workspace checkout (`.instafy/.git` with the workspace as work
/// tree), without the server's command hardening.
pub(crate) fn ig(ws: &Path, args: &[&str]) -> String {
    let mut full: Vec<&str> = vec!["--git-dir", ".instafy/.git", "--work-tree", "."];
    full.extend_from_slice(args);
    git_in(ws, &full)
}

pub(crate) fn ws_git(root: &Path) -> WorkspaceGit<'_> {
    WorkspaceGit::new(root, None)
}

/// A workspace repository with no remote and no commits.
pub(crate) fn init_workspace_repo(root: &Path) {
    std::fs::create_dir_all(root.join(".instafy")).unwrap();
    git_in(
        root,
        &[
            "--git-dir",
            ".instafy/.git",
            "--work-tree",
            ".",
            "init",
            "-q",
            "-b",
            "main",
        ],
    );
    ig(root, &["config", "user.name", "Fixture"]);
    ig(root, &["config", "user.email", "fixture@instafy.dev"]);
}

fn ig_stdin(ws: &Path, args: &[&str], stdin: &[u8], env: &[(&str, &str)]) -> String {
    let mut full: Vec<&str> = vec!["--git-dir", ".instafy/.git", "--work-tree", "."];
    full.extend_from_slice(args);
    let mut command = plain_git();
    command
        .current_dir(ws)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args(&full)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in env {
        command.env(key, value);
    }
    let mut child = command.spawn().expect("spawn git");
    {
        use std::io::Write as _;
        child.stdin.take().unwrap().write_all(stdin).unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn index_path(ws: &Path, label: &str) -> PathBuf {
    let dir = ws.join(".instafy/.git");
    dir.join(format!(
        "fixture-index-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ))
}

/// Write a commit whose tree is `parent`'s tree (or empty) with `files`
/// applied: `Some(text)` writes a regular file, `None` deletes it. The
/// worktree, index and refs are not touched.
pub(crate) fn commit_files(
    ws: &Path,
    parent: Option<&str>,
    files: &[(&str, Option<&str>)],
) -> String {
    edit_commit(ws, parent, |index_env| {
        for (path, contents) in files {
            match contents {
                Some(text) => {
                    let oid = ig_stdin(ws, &["hash-object", "-w", "--stdin"], text.as_bytes(), &[]);
                    let cacheinfo = format!("100644,{oid},{path}");
                    ig_stdin(
                        ws,
                        &["update-index", "--add", "--cacheinfo", &cacheinfo],
                        b"",
                        index_env,
                    );
                }
                None => {
                    ig_stdin(
                        ws,
                        &["update-index", "--force-remove", "--", path],
                        b"",
                        index_env,
                    );
                }
            }
        }
    })
}

/// A child of `commit` where `path` keeps its blob but gets `mode`.
pub(crate) fn with_mode(ws: &Path, commit: &str, path: &str, mode: &str) -> String {
    let oid = ig(ws, &["rev-parse", &format!("{commit}:{path}")]);
    with_raw_entry(ws, commit, path, mode, &oid)
}

/// A child of `commit` with `path` set to a new blob holding `content`.
pub(crate) fn with_entry(
    ws: &Path,
    commit: &str,
    path: &str,
    mode: &str,
    content: Option<&str>,
) -> String {
    let content = content.unwrap_or_default();
    let oid = ig_stdin(
        ws,
        &["hash-object", "-w", "--stdin"],
        content.as_bytes(),
        &[],
    );
    with_raw_entry(ws, commit, path, mode, &oid)
}

/// A child of `commit` with `path` set to `mode`/`oid` exactly (gitlinks
/// name commits that need not exist).
pub(crate) fn with_raw_entry(ws: &Path, commit: &str, path: &str, mode: &str, oid: &str) -> String {
    edit_commit(ws, Some(commit), |index_env| {
        let cacheinfo = format!("{mode},{oid},{path}");
        ig_stdin(
            ws,
            &["update-index", "--add", "--cacheinfo", &cacheinfo],
            b"",
            index_env,
        );
    })
}

fn edit_commit(ws: &Path, parent: Option<&str>, edit: impl FnOnce(&[(&str, &str)])) -> String {
    let index = index_path(ws, "edit");
    let index_text = index.to_string_lossy().to_string();
    let env: Vec<(&str, &str)> = vec![("GIT_INDEX_FILE", index_text.as_str())];
    match parent {
        Some(parent) => {
            ig_stdin(ws, &["read-tree", parent], b"", &env);
        }
        None => {
            ig_stdin(ws, &["read-tree", "--empty"], b"", &env);
        }
    }
    edit(&env);
    let tree = ig_stdin(ws, &["write-tree"], b"", &env);
    let _ = std::fs::remove_file(&index);
    let mut args = vec!["commit-tree", tree.as_str()];
    if let Some(parent) = parent {
        args.push("-p");
        args.push(parent);
    }
    ig_stdin(
        ws,
        &args,
        b"fixture\n",
        &[
            ("GIT_AUTHOR_NAME", "Fixture"),
            ("GIT_AUTHOR_EMAIL", "fixture@instafy.dev"),
            ("GIT_COMMITTER_NAME", "Fixture"),
            ("GIT_COMMITTER_EMAIL", "fixture@instafy.dev"),
        ],
    )
}

/// Set only when [`install_script`] starts a script to see that it starts:
/// the line after the script's `#!` line then exits at once.
const SCRIPT_PROBE_ENV: &str = "INSTAFY_TEST_SCRIPT_PROBE";

/// How long [`install_script`] waits for a new script to be startable.
const SCRIPT_START_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Write `script` (a shell script whose first line is its `#!` line) to
/// `path` as an executable that starts whenever it is run after this
/// returns.
///
/// Linux refuses to start a file that any process holds open for writing
/// (`ETXTBSY`). A child that another test thread forks while the script is
/// being written keeps a copy of the writing descriptor until it starts its
/// own program, so the first start of a script just written can fail for a
/// moment on a busy host. The script is written under a temporary name and
/// renamed into place, then started with [`SCRIPT_PROBE_ENV`] set (a guard
/// right after the `#!` line exits at once, so none of the script's own
/// work runs) until the system lets it start, for at most
/// [`SCRIPT_START_WAIT`]. Nothing opens the file for writing again, so
/// every later start succeeds too.
pub(crate) fn install_script(path: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt as _;
    let (interpreter, body) = script
        .split_once('\n')
        .filter(|(first, _)| first.starts_with("#!"))
        .expect("a script starts with its #! line");
    let folder = path.parent().expect("a script lives in a folder");
    let name = path
        .file_name()
        .expect("a script has a name")
        .to_string_lossy();
    let temporary = folder.join(format!(".{name}.{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(
        &temporary,
        format!("{interpreter}\n[ -n \"${SCRIPT_PROBE_ENV}\" ] && exit 0\n{body}"),
    )
    .unwrap();
    std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(&temporary, path).unwrap();
    start_once_free(path);
}

/// Start the script [`install_script`] wrote at `path`, with
/// [`SCRIPT_PROBE_ENV`] set, until the system lets it start: a start that
/// fails because a process still holds the file open for writing is tried
/// again, for at most [`SCRIPT_START_WAIT`].
fn start_once_free(path: &Path) {
    let deadline = std::time::Instant::now() + SCRIPT_START_WAIT;
    loop {
        match probe_start(path) {
            Ok(status) => {
                assert!(status.success(), "{path:?} did not start cleanly: {status}");
                return;
            }
            Err(error) if is_busy(&error) && std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(error) => panic!("{path:?} could not be started: {error}"),
        }
    }
}

/// Run `path` once with [`SCRIPT_PROBE_ENV`] set.
fn probe_start(path: &Path) -> std::io::Result<std::process::ExitStatus> {
    Command::new(path)
        .env(SCRIPT_PROBE_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
}

/// The start failed because a process holds the file open for writing.
fn is_busy(error: &std::io::Error) -> bool {
    rustix::io::Errno::from_io_error(error) == Some(rustix::io::Errno::TXTBSY)
}

/// Install the shard's update hook in the bare repository `remote`, with
/// `env` exported for it (policy settings such as `GIT_DENY_PATHS`).
pub(crate) fn install_shard_hook(remote: &Path, env: &[(&str, &str)]) {
    let hooks = remote.join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let real = hooks.join("update.shard");
    install_script(
        &real,
        &git_service::policy::render_update_hook("main").unwrap(),
    );
    let mut wrapper = String::from("#!/bin/sh\n");
    for (key, value) in env {
        wrapper.push_str(&format!("export {key}='{value}'\n"));
    }
    wrapper.push_str(&format!("exec '{}' \"$@\"\n", real.display()));
    install_script(&hooks.join("update"), &wrapper);
}

/// Runs git through a shell script for commands built on the current thread
/// only (the server's `GIT_PROGRAM_OVERRIDE`): `prelude` runs first with the
/// command's arguments in "$@", then the real git. Dropping it restores git.
pub(crate) struct GitWrapper;

impl GitWrapper {
    pub(crate) fn install(dir: &Path, prelude: &str) -> Self {
        let script = dir.join(format!("git-wrapper-{}", uuid::Uuid::new_v4().simple()));
        install_script(&script, &format!("#!/bin/sh\n{prelude}\nexec git \"$@\"\n"));
        crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(script));
        Self
    }
}

impl Drop for GitWrapper {
    fn drop(&mut self) {
        crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    }
}

/// What a git that died, or a server that did, could leave in the repository
/// of the checkout `ws`: every lock, and every folder for a temporary index.
pub(crate) fn index_leftovers(ws: &Path) -> Vec<String> {
    let mut found: Vec<String> = std::fs::read_dir(ws.join(".instafy/.git"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".lock") || name.starts_with("instafy-index-"))
        .collect();
    found.sort();
    found
}

/// Gives the file at `path` other times, and leaves its bytes: what a program
/// does that writes a file anew as it was.
#[cfg(unix)]
pub(crate) fn touch(path: &Path) {
    let then =
        std::time::SystemTime::UNIX_EPOCH + std::time::Duration::new(1_000_000_000, 123_456_789);
    let file = std::fs::File::options().write(true).open(path).unwrap();
    file.set_modified(then).unwrap();
}

#[cfg(unix)]
type FlockHook = Box<dyn FnMut() -> rustix::io::Result<()>>;

#[cfg(unix)]
thread_local! {
    /// What runs on this thread before each `flock` of the lock on a
    /// checkout's index ([`at_flock`]).
    static AT_FLOCK: std::cell::RefCell<Option<FlockHook>> = const { std::cell::RefCell::new(None) };
    /// How many locks with something in them that a server left on a
    /// checkout's index this thread has cleared ([`index_lock_recoveries`]).
    static INDEX_LOCK_RECOVERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Runs `hook` each time this thread has opened the lock on a checkout's
/// index and takes its `flock` next, as another process that comes in
/// between, until the guard is dropped. Where it fails, the `flock` does.
#[cfg(unix)]
pub(crate) fn at_flock(hook: impl FnMut() -> rustix::io::Result<()> + 'static) -> AtFlock {
    AT_FLOCK.with(|at| *at.borrow_mut() = Some(Box::new(hook)));
    AtFlock
}

/// Has the lock on a checkout's index find no `flock` on this thread, as on
/// a file system that has none, until the guard is dropped.
#[cfg(unix)]
pub(crate) fn without_flock() -> AtFlock {
    at_flock(|| Err(rustix::io::Errno::NOLCK))
}

#[cfg(unix)]
pub(crate) struct AtFlock;

#[cfg(unix)]
impl Drop for AtFlock {
    fn drop(&mut self) {
        AT_FLOCK.with(|at| *at.borrow_mut() = None);
    }
}

#[cfg(unix)]
pub(crate) fn before_flock() -> rustix::io::Result<()> {
    // Taken out while it runs: it may take the lock itself.
    let Some(mut hook) = AT_FLOCK.with(std::cell::RefCell::take) else {
        return Ok(());
    };
    let answer = hook();
    AT_FLOCK.with(|at| *at.borrow_mut() = Some(hook));
    answer
}

#[cfg(unix)]
pub(crate) fn note_index_lock_recovery() {
    INDEX_LOCK_RECOVERIES.with(|count| count.set(count.get() + 1));
}

/// How many locks with something in them that a server left on a checkout's
/// index this thread has cleared so far. A server that lives settles its own
/// lock and never has one to clear this way.
#[cfg(unix)]
pub(crate) fn index_lock_recoveries() -> usize {
    INDEX_LOCK_RECOVERIES.with(std::cell::Cell::get)
}

thread_local! {
    /// What runs on this thread before each copy that is made of a file for
    /// git, by a save, or of a checkout's index ([`change_while_copying`]).
    static WHILE_COPYING: std::cell::RefCell<Option<Box<dyn FnMut(&Path)>>> =
        const { std::cell::RefCell::new(None) };
}

/// Runs `change` with the copy's path before each copy that this thread makes
/// of a file for git, by a save, or of a checkout's index, as a program that
/// writes to the file meanwhile, until the guard is dropped.
pub(crate) fn change_while_copying(change: impl FnMut(&Path) + 'static) -> ChangeWhileCopying {
    WHILE_COPYING.with(|hook| *hook.borrow_mut() = Some(Box::new(change)));
    ChangeWhileCopying
}

pub(crate) struct ChangeWhileCopying;

impl Drop for ChangeWhileCopying {
    fn drop(&mut self) {
        WHILE_COPYING.with(|hook| *hook.borrow_mut() = None);
    }
}

pub(crate) fn while_copying(to: &Path) {
    WHILE_COPYING.with(|hook| {
        if let Some(change) = hook.borrow_mut().as_mut() {
            change(to);
        }
    });
}

/// Quarantines created under these parents fail with this OS error (a full
/// disk is error 28), for tests of what a write does when the disk fills.
static QUARANTINE_FAILURES: std::sync::Mutex<Vec<(PathBuf, i32)>> =
    std::sync::Mutex::new(Vec::new());

/// Make every quarantine created under `parent` fail with OS error `code`
/// until [`clear_quarantine_failure`].
pub(crate) fn fail_quarantines_in(parent: &Path, code: i32) {
    QUARANTINE_FAILURES
        .lock()
        .unwrap()
        .push((parent.to_path_buf(), code));
}

pub(crate) fn clear_quarantine_failure(parent: &Path) {
    QUARANTINE_FAILURES
        .lock()
        .unwrap()
        .retain(|(failing, _)| failing != parent);
}

/// The OS error a quarantine under `parent` fails with, if any.
pub(crate) fn quarantine_failure(parent: &Path) -> Option<std::io::Error> {
    QUARANTINE_FAILURES
        .lock()
        .unwrap()
        .iter()
        .find(|(failing, _)| failing == parent)
        .map(|(_, code)| std::io::Error::from_raw_os_error(*code))
}

#[cfg(test)]
mod tests {
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use super::{git_in, install_script, is_busy, probe_start, start_once_free};

    /// A script that another process holds open for writing (as a child
    /// forked while the script was written does, until it starts its own
    /// program) is started only once that process lets it go, and starting
    /// it to see that it starts never runs its work.
    #[test]
    fn a_script_held_open_for_writing_starts_once_it_is_let_go() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("held");
        let ran = dir.path().join("ran");
        install_script(&script, &format!("#!/bin/sh\n: > '{}'\n", ran.display()));
        assert!(
            !ran.exists(),
            "starting it to see that it starts ran its work"
        );

        // The holder keeps the script open for writing until its input
        // ends.
        let opened = dir.path().join("opened");
        let mut holder = Command::new("sh")
            .arg("-c")
            .arg("exec 3>>\"$1\"; : > \"$2\"; read -r line; exit 0")
            .arg("sh")
            .arg(&script)
            .arg(&opened)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while !opened.exists() {
            assert!(
                Instant::now() < deadline,
                "the holder never opened the script"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let first = probe_start(&script);
        let input = holder.stdin.take().unwrap();
        let let_go = Arc::new(AtomicBool::new(false));
        let letting_go = {
            let let_go = let_go.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                let_go.store(true, Ordering::SeqCst);
                drop(input);
            })
        };
        start_once_free(&script);
        let started_after_let_go = let_go.load(Ordering::SeqCst);
        letting_go.join().unwrap();
        assert!(holder.wait().unwrap().success());
        match first {
            // Linux refuses to start a file open for writing: the start
            // waited until the holder let it go.
            Err(error) => {
                assert!(is_busy(&error), "{error}");
                assert!(started_after_let_go, "the script started while held");
            }
            // Other systems start it at once.
            Ok(status) => assert!(status.success()),
        }
        assert!(!ran.exists());

        Command::new(&script).status().unwrap();
        assert!(ran.exists(), "the script's own work never ran");
    }

    /// One test from each family of fixture helpers, and from the server
    /// paths they drive, that git once let write into the repository that
    /// started the run. The Origin Git Compatibility workflow runs this test
    /// on git 2.34.1, and its `--skip` does not reach the tests this one
    /// starts, so each of them must pass on that git too.
    const RUN_BY_GIT: &[&str] = &[
        "git::tests::server_git_sanitizes_workspace_controlled_helpers_and_filters",
        "git::tests::commit_apply_failure_restores_head_and_exact_original_index",
        "untrusted_git::tests::isolates_status_from_repo_config_and_preserves_unusual_paths",
        "restore_parity_tests::a_new_folder_whose_name_a_file_on_main_takes_is_a_clash",
        "hosted::write_tests::an_import_receipt_is_found_past_a_commit_dated_in_the_past",
        "routes::tests::apply_route_restores_existing_file_when_local_commit_fails",
        "working_state::tests::a_tick_leaves_head_the_index_and_status_alone",
    ];

    /// Run from `git rebase --exec` or a commit hook in a linked worktree,
    /// the tests get that worktree's GIT_DIR, an absolute path, and its
    /// GIT_INDEX_FILE. They must still build their fixtures in their own temp
    /// folders and leave that repository's config, refs, index and objects
    /// as they were.
    #[test]
    fn tests_run_by_git_leave_its_repository_alone() {
        let named = tempfile::tempdir().unwrap();
        let main = named.path().join("main");
        let linked = named.path().join("linked");
        std::fs::create_dir(&main).unwrap();
        let git = |dir: &std::path::Path, args: &[&str]| {
            let identity = [
                "-c",
                "user.name=Named",
                "-c",
                "user.email=named@example.invalid",
            ];
            git_in(dir, &[&identity[..], args].concat())
        };
        git(&main, &["init", "-q", "-b", "main"]);
        std::fs::write(main.join("README.md"), "not a fixture\n").unwrap();
        git(&main, &["add", "README.md"]);
        git(&main, &["commit", "-q", "-m", "named"]);
        git(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "linked",
                linked.to_str().unwrap(),
            ],
        );
        let git_dir = git(&linked, &["rev-parse", "--absolute-git-dir"]);
        let config = || std::fs::read_to_string(main.join(".git/config")).unwrap();
        let state = || {
            [
                git(
                    &linked,
                    &["for-each-ref", "--format=%(refname) %(objectname)"],
                ),
                git(&linked, &["symbolic-ref", "HEAD"]),
                git(&linked, &["ls-files", "--stage"]),
                git(&linked, &["count-objects"]),
                git(&linked, &["status", "--porcelain", "--untracked-files=all"]),
            ]
        };
        let config_before = config();
        let before = state();

        // The tests write to a file rather than a pipe, so a run that never
        // ends is stopped at the deadline instead of holding the job.
        let log = named.path().join("run.log");
        let log_file = std::fs::File::create(&log).unwrap();
        let mut run = Command::new(std::env::current_exe().unwrap())
            .args(RUN_BY_GIT)
            .arg("--exact")
            .env("GIT_DIR", &git_dir)
            .env(
                "GIT_INDEX_FILE",
                std::path::Path::new(&git_dir).join("index"),
            )
            .stdin(Stdio::null())
            .stdout(log_file.try_clone().unwrap())
            .stderr(log_file)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(300);
        let status = loop {
            if let Some(status) = run.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() >= deadline {
                let _ = run.kill();
                let _ = run.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let output = std::fs::read_to_string(&log).unwrap();

        assert_eq!(
            config(),
            config_before,
            "a test changed the config of the repository GIT_DIR names"
        );
        assert_eq!(
            state(),
            before,
            "a test changed the repository GIT_DIR names"
        );
        let status = status
            .unwrap_or_else(|| panic!("the tests were still running after 5 minutes:\n{output}"));
        assert!(status.success(), "{output}");
        let all_passed = format!("test result: ok. {} passed;", RUN_BY_GIT.len());
        assert!(output.contains(&all_passed), "{output}");
    }
}
