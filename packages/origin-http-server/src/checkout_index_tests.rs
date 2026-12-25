//! The lock on a checkout's index against real git, and against what other
//! processes can leave at its path.

use std::io::{BufRead as _, BufReader};
use std::os::unix::fs::PermissionsExt as _;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use super::*;
use crate::test_support::{
    at_flock, change_while_copying, git_in, git_output, ig, index_leftovers, init_workspace_repo,
    touch, ws_git, GitWrapper,
};
use crate::workspace_git::{temp_index_dir, RunOpts};

/// When to stop a git that has something to do before that: later each time
/// that a busy computer has not let it.
const SOON: [Duration; 3] = [
    Duration::from_millis(500),
    Duration::from_secs(3),
    Duration::from_secs(20),
];

/// A folder for a test's checkouts, by its real path, as git names it.
fn sandbox() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    (dir, root)
}

/// A checkout with one commit on `main`, and `c.txt` changed since.
fn checkout(root: &Path, name: &str) -> PathBuf {
    let ws = root.join(name);
    std::fs::create_dir_all(&ws).unwrap();
    init_workspace_repo(&ws);
    std::fs::write(ws.join("a.txt"), "a\n").unwrap();
    std::fs::write(ws.join("c.txt"), "one\n").unwrap();
    ig(&ws, &["add", "a.txt", "c.txt"]);
    ig(&ws, &["commit", "-q", "-m", "one"]);
    std::fs::write(ws.join("c.txt"), "two, changed\n").unwrap();
    ws
}

fn index_bytes(ws: &Path) -> Vec<u8> {
    std::fs::read(ws.join(GIT_DIR).join(INDEX)).unwrap()
}

/// What the index holds, as plain git lists it.
fn entries(ws: &Path) -> String {
    ig(ws, &["ls-files", "-s"])
}

/// For a command that answers at once when the index is in use.
fn once() -> RunOpts<'static> {
    RunOpts {
        single_attempt: true,
        ..RunOpts::default()
    }
}

fn lines(path: &Path) -> usize {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .count()
}

/// A git that, for each command line with ` {command} ` in it, notes in `seen`
/// the index it was given and then does `then` before the command itself.
fn before(root: &Path, command: &str, seen: &Path, then: &str) -> GitWrapper {
    GitWrapper::install(
        root,
        &format!(
            "case \" $* \" in *\" {command} \"*) echo \"$GIT_INDEX_FILE\" >> '{}'; {then};; esac",
            seen.display()
        ),
    )
}

/// The index for the command of `run`.
fn index_of(run: &IndexRun) -> PathBuf {
    run.copy().expect("a copy of the index").0
}

/// The lock on the index of `ws`, taken for a command that writes it.
fn take(ws: &Path) -> IndexRun {
    match IndexRun::checkout(ws, &["add", "c.txt"]).unwrap() {
        Start::Run(run) => run,
        Start::Busy(_) => panic!("the index is in use"),
    }
}

fn is_busy(ws: &Path) -> bool {
    matches!(
        IndexRun::checkout(ws, &["add", "c.txt"]).unwrap(),
        Start::Busy(_)
    )
}

/// [`take`], once the lock is free ([`when_free`]).
fn take_when_free(ws: &Path) -> IndexRun {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        match IndexRun::checkout(ws, &["add", "c.txt"]).unwrap() {
            Start::Run(run) => return run,
            Start::Busy(_) => assert!(Instant::now() < end, "the index stayed in use"),
        }
        std::thread::yield_now();
    }
}

/// What a server leaves that dies while its git runs: the lock with all that
/// is in it, and no descriptor of its own.
fn abandon(run: IndexRun) {
    if let Kind::Write { mut lock, .. } = run.0 {
        drop(lock.held.take());
    }
}

/// Plain git in the checkout `ws`, with no configuration but the
/// repository's own, answering in its own English.
fn plain(ws: &Path) -> Command {
    let mut command = crate::test_support::plain_git();
    command
        .current_dir(ws)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("LC_ALL", "C")
        .args(["--git-dir", ".instafy/.git", "--work-tree", "."]);
    command
}

/// Stages `c.txt` of `ws` on the copy of `run`, as its git does.
fn stage_on_the_copy(ws: &Path, run: &IndexRun) {
    let staged = plain(ws)
        .env("GIT_INDEX_FILE", index_of(run))
        .args(["add", "c.txt"])
        .status();
    assert!(staged.unwrap().success());
}

/// Starts `script`, a shell script, in `ws` as the server starts git for
/// `run`. The script prints `started` once it is ready, and the child is
/// returned then.
fn start_under(ws: &Path, run: &IndexRun, script: &str) -> Child {
    let mut command = Command::new("sh");
    for key in crate::git::REPOSITORY_ENV {
        command.env_remove(key);
    }
    command
        .current_dir(ws)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .arg("-c")
        .arg(script);
    crate::git::point_at_index(&mut command, run);
    command.stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line, "started\n");
    child
}

/// Runs `args` in `ws` once the lock on its index is free, for at most half
/// a minute. A lock that was let go of can look in use for a moment: a child
/// that another test starts has a copy of every descriptor of this process
/// until it runs its own program.
fn when_free(ws: &Path, args: &[&str]) -> Output {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        let output = ws_git(ws).run_opts(args, &once()).unwrap();
        if !String::from_utf8_lossy(&output.stderr).contains("File exists") {
            return output;
        }
        assert!(Instant::now() < end, "the index stayed in use: {output:?}");
        std::thread::yield_now();
    }
}

/// Runs `run`, which may come upon the pipe at `pipe`, and fails when it
/// waits there for somebody to open the other end. That end is opened then,
/// so that the wait ends, and the test with it.
fn never_waiting_on<T: Send>(pipe: &Path, run: impl FnOnce() -> T + Send) -> T {
    let (done, waited) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let running = scope.spawn(move || {
            let answer = run();
            let _ = done.send(());
            answer
        });
        let in_time = waited.recv_timeout(Duration::from_secs(30)).is_ok();
        let other_end =
            (!in_time).then(|| rfs::open(pipe, OFlags::WRONLY | OFlags::NONBLOCK, Mode::empty()));
        let answer = running.join().unwrap();
        drop(other_end);
        assert!(in_time, "it waited for the other end of a pipe");
        answer
    })
}

const REFRESH: &[&str] = &["update-index", "-q", "--refresh"];

#[test]
fn only_a_command_that_may_write_the_index_is_a_writer() {
    for args in [
        &["add", "--force", "--pathspec-from-file=-"][..],
        &["rm", "--cached", "-r"],
        &["mv", "a", "b"],
        &["reset", "-q", "--keep", "x"],
        &["checkout", "-q", "-B", "main", "x"],
        &["switch", "x"],
        &["restore", "--source=x", "--worktree"],
        &["read-tree", "-m", "-u", "a", "b"],
        &["update-index", "-q", "--refresh"],
        &["commit", "--no-gpg-sign", "--file=-"],
        &["merge", "--ff-only", "x"],
        &["write-tree"],
        &["apply", "--index", "p"],
        &["apply", "--cached", "p"],
    ] {
        assert_eq!(writer_in(args), Some(args[0]), "{args:?}");
    }
    let settings = ["-c", "a=b", "-c", "core.precomposeunicode=false"];
    assert_eq!(
        writer_in(&[&settings[..], &["add", "x"]].concat()),
        Some("add")
    );
    for args in [
        &["status", "--porcelain"][..],
        &["diff", "HEAD", "--", "p"],
        &["diff", "--cached", "--name-only", "-z"],
        &["-c", "core.precomposeunicode=false", "ls-files", "-z"],
        &["diff-index", "--cached", "HEAD"],
        &["diff-tree", "a", "b"],
        &["merge-base", "a", "b"],
        &["rev-parse", "HEAD"],
        &["check-ignore", "-z", "--stdin"],
        &["fetch", "origin"],
        &["update-ref", "HEAD", "a", "b"],
        &["apply", "--check", "p"],
        // A file named as an option is.
        &["apply", "p", "--", "--index"],
        // They hand the index to a git that they start.
        &["pull", "--ff-only"],
        &["stash", "push"],
        &["cherry-pick", "x"],
        // Another option than `-c` comes first.
        &["--no-pager", "add", "x"],
        &["-C", "elsewhere", "add", "x"],
        &["--git-dir=x", "reset"],
        &["-c"],
        &[],
    ] {
        assert_eq!(writer_in(args), None, "{args:?}");
    }
}

#[test]
fn only_a_signal_git_cannot_clean_up_after_leaves_its_locks() {
    use rustix::process::Signal;
    let died_by = |signal: Signal| ExitStatus::from_raw(signal.as_raw());
    for signal in [
        Signal::KILL,
        Signal::BUS,
        Signal::SEGV,
        Signal::ABORT,
        Signal::USR1,
        Signal::ALARM,
    ] {
        assert!(died_leaving_locks(&died_by(signal)), "{signal:?}");
    }
    for signal in [
        Signal::INT,
        Signal::HUP,
        Signal::TERM,
        Signal::QUIT,
        Signal::PIPE,
    ] {
        assert!(!died_leaving_locks(&died_by(signal)), "{signal:?}");
    }
    for code in [0, 1, 128] {
        assert!(!died_leaving_locks(&ExitStatus::from_raw(code << 8)));
    }
    // And as the system reports a child that died.
    let ended = |script: &str| Command::new("sh").arg("-c").arg(script).status().unwrap();
    assert!(died_leaving_locks(&ended("kill -s KILL $$")));
    assert!(!died_leaving_locks(&ended("kill -s TERM $$")));
    assert!(!died_leaving_locks(&ended("exit 128")));
}

/// A command that writes the index gets a copy of it, in the folder that is
/// the server's lock on the checkout's own index, and what it writes is in
/// the index afterwards as git itself would have put it.
#[test]
fn a_write_runs_on_a_copy_in_the_servers_lock() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let seen = root.join("seen");
    {
        let _noting = before(
            &root,
            "add",
            &seen,
            &format!(
                "{{ cat .instafy/.git/index.lock/owner; echo \"$*\"; }} >> '{}'",
                seen.display()
            ),
        );
        ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    }
    let seen = std::fs::read_to_string(seen).unwrap();
    let mut seen = seen.lines();
    let copy = ws.join(GIT_DIR).join(LOCK).join(INDEX);
    assert_eq!(seen.next().map(Path::new), Some(copy.as_path()));
    // For whoever looks into the folder.
    let note = seen.next().unwrap();
    assert!(note.contains("workspace server holds this lock"), "{note}");
    let line = seen.next().unwrap();
    assert!(
        line.ends_with(" -c maintenance.auto=false -c gc.auto=0 add c.txt"),
        "{line}"
    );

    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// Another git is refused the lock that the server holds in the words and
/// with the code that it has for a lock of git's own. What removes that file,
/// as those words tell people to, does not remove the server's folder.
#[test]
fn the_servers_lock_stops_another_git_as_gits_own_does() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    let index = index_bytes(&ws);
    let refused = || {
        let output = plain(&ws).args(["add", "c.txt"]).output().unwrap();
        assert_eq!(output.status.code(), Some(128), "{output:?}");
        String::from_utf8(output.stderr).unwrap()
    };
    std::fs::write(&lock, "").unwrap();
    let by_gits_own = refused();
    assert!(by_gits_own.contains("index.lock': File exists."));
    std::fs::remove_file(&lock).unwrap();

    let run = take(&ws);
    assert_eq!(refused(), by_gits_own);
    assert!(std::fs::remove_file(&lock).is_err());
    let folder = lock.symlink_metadata().unwrap();
    assert!(folder.is_dir());
    assert_eq!(folder.permissions().mode() & 0o777, 0o700);
    assert_eq!(std::fs::read(index_of(&run)).unwrap(), index);
    assert!(!run.settle(None).unwrap());
    assert_eq!(index_bytes(&ws), index);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// Git reads a file again only where the index is no newer than what it holds
/// for that file, so a copy dated now would hide an edit.
#[test]
fn the_copy_has_the_times_and_the_permissions_of_the_index() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let index = ws.join(GIT_DIR).join(INDEX);
    touch(&index);
    std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o640)).unwrap();
    let run = take(&ws);
    let copy = index_of(&run);
    let (made, kept) = (
        std::fs::metadata(&copy).unwrap(),
        std::fs::metadata(&index).unwrap(),
    );
    assert_eq!(made.modified().unwrap(), kept.modified().unwrap());
    assert_eq!(made.permissions(), kept.permissions());
    assert_eq!(std::fs::read(&copy).unwrap(), index_bytes(&ws));
    // Nothing was written, so nothing goes in.
    assert!(!run.settle(None).unwrap());
    assert_eq!(
        std::fs::metadata(&index).unwrap().modified().unwrap(),
        kept.modified().unwrap()
    );
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A git that dies by a signal it cannot clean up after leaves its lock: on
/// the copy, in the server's lock, which goes. The checkout's index is as it
/// was and has no lock, and git is asked once more, and no more than that.
#[test]
fn a_git_killed_while_it_writes_leaves_no_lock_and_is_asked_once_more() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    ig(&ws, &["add", "c.txt"]);
    let staged = index_bytes(&ws);
    let seen = root.join("seen");
    for signal in ["KILL", "BUS"] {
        let _ = std::fs::remove_file(&seen);
        let kill = format!(": > \"$GIT_INDEX_FILE.lock\"; kill -s {signal} $$");
        let _killed = before(&root, "reset", &seen, &kill);
        let output = ws_git(&ws).run(&["reset", "-q", "--", "c.txt"]).unwrap();
        assert!(died_leaving_locks(&output.status), "{signal}: {output:?}");
        assert_eq!(lines(&seen), 2, "{signal}");
        assert_eq!(index_bytes(&ws), staged, "{signal}");
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{signal}: {left:?}");
    }

    // Killed the first time only, the command does what it was asked.
    let _ = std::fs::remove_file(&seen);
    let once_only = format!(
        "[ \"$(wc -l < '{}')\" -gt 1 ] || {{ : > \"$GIT_INDEX_FILE.lock\"; kill -s KILL $$; }}",
        seen.display()
    );
    let _killed = before(&root, "reset", &seen, &once_only);
    ws_git(&ws).ok(&["reset", "-q", "--", "c.txt"]).unwrap();
    assert_eq!(lines(&seen), 2);
    assert_eq!(entries(&ws), entries(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// Git is asked again only after a kill that left the index as it was. A
/// commit that was killed may have moved the branch, a command that is to run
/// once runs once, and a git that was stopped, or that refused, has given its
/// answer.
#[test]
fn a_command_is_asked_again_only_after_a_kill_that_changed_nothing() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let seen = root.join("seen");
    let reset: &[&str] = &["reset", "-q", "--", "c.txt"];
    let cases: [(&[&str], &str, bool); 4] = [
        (
            &["commit", "--no-gpg-sign", "--file=-"],
            "kill -s KILL $$",
            false,
        ),
        (reset, "kill -s KILL $$", true),
        (reset, "kill -s PIPE $$", false),
        (reset, "exit 1", false),
    ];
    for (args, then, single_attempt) in cases {
        let case = format!("{args:?}, {then}, {single_attempt}");
        let _ = std::fs::remove_file(&seen);
        let _ended = before(&root, args[0], &seen, then);
        let opts = RunOpts {
            stdin: Some(b"a message\n"),
            single_attempt,
            ..RunOpts::default()
        };
        let output = ws_git(&ws).run_opts(args, &opts).unwrap();
        assert!(!output.status.success(), "{case}: {output:?}");
        assert_eq!(lines(&seen), 1, "{case}");
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{case}: {left:?}");
    }
}

/// What git put in place of the copy before it died goes in place of the
/// index, as with git on the index itself, and git is not asked again: also
/// when it left a lock on the copy while it wrote the next one.
#[test]
fn what_git_wrote_before_it_was_killed_goes_in() {
    for then in [
        "kill -s KILL $$",
        ": > \"$GIT_INDEX_FILE.lock\"; kill -s BUS $$",
    ] {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        let seen = root.join("seen");
        let _killed = before(&root, "add", &seen, &format!("git \"$@\"; {then}"));
        let output = ws_git(&ws).run(&["add", "c.txt"]).unwrap();
        assert!(died_leaving_locks(&output.status), "{then}: {output:?}");
        assert_eq!(lines(&seen), 1, "{then}");
        ig(&twin, &["add", "c.txt"]);
        assert_eq!(entries(&ws), entries(&twin), "{then}");
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{then}: {left:?}");
    }
}

/// `diff` refreshes the index when it is done, lock and all, where a file has
/// other times and the same bytes, unless it is told not to, as the server's
/// is. That one prints what the other prints, and leaves the index as it was.
#[test]
fn a_diff_takes_no_lock_and_leaves_the_index_alone() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    for repository in [&ws, &twin] {
        // One file that no commit has, and one with other times only.
        std::fs::write(repository.join("new.txt"), "new\n").unwrap();
        ig(repository, &["add", "new.txt"]);
        touch(&repository.join("a.txt"));
    }
    let (index, twins) = (index_bytes(&ws), index_bytes(&twin));
    let args = [
        "diff",
        "--no-ext-diff",
        "--patch",
        "--no-color",
        "HEAD",
        "--",
    ];
    let shown = ws_git(&ws).stdout(&args).unwrap();
    let gits = plain(&twin).args(args).output().unwrap();
    assert_eq!(shown, String::from_utf8_lossy(&gits.stdout).trim_end());
    assert!(shown.contains("+two, changed") && shown.contains("+new"));
    assert!(!shown.contains("a.txt"), "{shown}");
    assert_ne!(index_bytes(&twin), twins, "git had nothing to refresh");
    assert_eq!(index_bytes(&ws), index);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// Git looks into a repository that is nested in the folder, and that the
/// index has as a submodule, when it checks a branch out and when it diffs
/// the folder. That repository is somebody else's: no lock is taken there,
/// and its index stays as it was.
#[test]
fn a_repository_nested_in_the_folder_keeps_its_index() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let nested = ws.join("nested");
    std::fs::create_dir(&nested).unwrap();
    git_in(&nested, &["init", "-q"]);
    git_in(&nested, &["config", "user.name", "Someone"]);
    git_in(&nested, &["config", "user.email", "someone@example.com"]);
    std::fs::write(nested.join("x.txt"), "x\n").unwrap();
    git_in(&nested, &["add", "x.txt"]);
    git_in(&nested, &["commit", "-q", "-m", "theirs"]);
    let entry = format!("160000,{},nested", git_in(&nested, &["rev-parse", "HEAD"]));
    ig(&ws, &["update-index", "--add", "--cacheinfo", &entry]);
    ig(&ws, &["commit", "-q", "-m", "a submodule"]);
    touch(&nested.join("x.txt"));
    let index = std::fs::read(nested.join(".git").join(INDEX)).unwrap();
    for args in [&["checkout", "main"][..], &["diff", "HEAD", "--", "nested"]] {
        ws_git(&ws).ok(args).unwrap();
        let now = std::fs::read(nested.join(".git").join(INDEX)).unwrap();
        assert_eq!(now, index, "{args:?}");
    }
}

/// `status` is told to take no lock, so it leaves the index as it was, also
/// where a file has other times and the same bytes.
#[test]
fn a_status_takes_no_lock_and_leaves_the_index_alone() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    ig(&ws, &["add", "c.txt"]);
    touch(&ws.join("c.txt"));
    let index = index_bytes(&ws);
    let seen = root.join("seen");
    let _noting = GitWrapper::install(
        &root,
        &format!(
            "case \" $* \" in *\" status \"*) echo \"locks=$GIT_OPTIONAL_LOCKS\" >> '{}';; esac",
            seen.display()
        ),
    );
    let listed = ws_git(&ws)
        .stdout(&["status", "--porcelain", "--untracked-files=no"])
        .unwrap();
    assert_eq!(listed, "M  c.txt");
    assert_eq!(std::fs::read_to_string(&seen).unwrap(), "locks=0\n");
    assert_eq!(index_bytes(&ws), index);
}

/// Commands that take no lock, as the server runs them: those that read the
/// index or the folder, those that read or write only what else the
/// repository holds, and those that talk to a remote.
const READS: &[&[&str]] = &[
    &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    &["diff", "--no-ext-diff", "--patch", "HEAD", "--", "c.txt"],
    &["diff", "--cached", "--name-only", "-z"],
    &["diff", "--no-ext-diff", "HEAD", "HEAD", "--", "c.txt"],
    &["diff-index", "--cached", "-z", "--raw", "HEAD"],
    &["ls-files", "-z", "--", "c.txt"],
    &["check-ignore", "-z", "--stdin"],
    &["rev-parse", "--verify", "HEAD"],
    &["rev-list", "--max-count=1", "HEAD"],
    &["log", "-1", "--format=%s", "HEAD"],
    &["ls-tree", "-r", "-z", "HEAD"],
    &["cat-file", "-e", "HEAD"],
    &["diff-tree", "-r", "HEAD", "HEAD"],
    &["merge-base", "--is-ancestor", "HEAD", "HEAD"],
    &["for-each-ref", "--format=%(refname)"],
    &["update-ref", "refs/instafy/kept", "HEAD"],
    &["fetch", "--prune", "nowhere"],
    &["ls-remote", "--heads", "nowhere"],
    &["push", "--porcelain", "nowhere", "HEAD"],
];

/// What must never happen: a command that takes no lock dies, by a signal git
/// cannot clean up after, while another process has taken the lock on the
/// index meanwhile. That lock is not this command's, and stays. A command
/// that writes the index then finds it in use, and git is not started for it.
#[test]
fn a_killed_reader_leaves_a_lock_taken_meanwhile_where_it_is() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    let index = index_bytes(&ws);
    let (seen, started) = (root.join("seen"), root.join("started"));
    // Killed as when memory runs out, and the two that read the folder also
    // as when a file is cut short under them.
    let killed = READS.iter().map(|args| (args, "KILL"));
    for (args, signal) in killed.chain(READS[..2].iter().map(|args| (args, "BUS"))) {
        let case = format!("{args:?} {signal}");
        let _ = std::fs::remove_file(&seen);
        let theirs = format!("printf theirs > .instafy/.git/index.lock; kill -s {signal} $$");
        let output = {
            let _killed = before(&root, args[0], &seen, &theirs);
            ws_git(&ws).run(args).unwrap()
        };
        assert!(died_leaving_locks(&output.status), "{case}: {output:?}");
        assert_eq!(lines(&seen), 1, "{case}");
        assert_eq!(std::fs::read(&lock).unwrap(), b"theirs", "{case}");

        let refused = {
            let _noting = before(&root, "reset", &started, ":");
            ws_git(&ws)
                .run_opts(&["reset", "-q", "--", "c.txt"], &once())
                .unwrap()
        };
        assert_eq!(refused.status.code(), Some(128), "{case}");
        assert!(!started.exists(), "{case}: git ran on an index in use");
        assert_eq!(std::fs::read(&lock).unwrap(), b"theirs", "{case}");
        assert_eq!(index_bytes(&ws), index, "{case}");
        std::fs::remove_file(&lock).unwrap();
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{case}: {left:?}");
    }
}

/// A command that writes while the server holds the lock, and another
/// process that tries to take the lock meanwhile as git does, creating the
/// file only if it is not there: that process is refused, and no lock is
/// left when the command was killed.
#[test]
fn nobody_takes_the_lock_while_a_command_of_the_servers_writes() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let seen = root.join("seen");
    let taken = root.join("taken");
    let theirs = format!(
        "if (set -C; : > .instafy/.git/index.lock) 2> /dev/null; then : > '{}'; fi; kill -s KILL $$",
        taken.display()
    );
    let _killed = before(&root, "reset", &seen, &theirs);
    let output = ws_git(&ws).run(&["reset", "-q", "--", "c.txt"]).unwrap();
    assert!(died_leaving_locks(&output.status), "{output:?}");
    assert_eq!(lines(&seen), 2);
    assert!(!taken.exists(), "the lock was taken twice");
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// The answer for a command that is not started is the one git gives when it
/// finds the lock: the callers wait and ask again on its words.
#[test]
fn a_busy_answer_reads_as_gits_own() {
    // By the path the system gave, which may lead through a link.
    let dir = tempfile::tempdir().unwrap();
    let ws = checkout(dir.path(), "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    std::fs::write(&lock, "held").unwrap();
    let ours = ws_git(&ws)
        .run_opts(&["reset", "-q", "--", "c.txt"], &once())
        .unwrap();
    let gits = plain(&ws)
        .args(["reset", "-q", "--", "c.txt"])
        .output()
        .unwrap();
    assert_eq!(ours.status.code(), gits.status.code());
    assert_eq!(ours.status.code(), Some(128));
    assert!(ours.stdout.is_empty());
    let (ours, gits) = (
        String::from_utf8_lossy(&ours.stderr),
        String::from_utf8_lossy(&gits.stderr),
    );
    assert_eq!(ours.lines().next(), gits.lines().next());
    for said in [&ours, &gits] {
        assert!(said.contains("index.lock': File exists."), "{said}");
        assert!(
            said.contains("Another git process seems to be running"),
            "{said}"
        );
    }
    assert_eq!(std::fs::read(&lock).unwrap(), b"held");
}

/// What is at `index.lock` and is no folder is a git's lock, in use or not, or
/// unknown, and so is a folder whose `owner` is no file. It is never removed,
/// changed, followed or waited on, and no command that writes the index
/// starts.
#[test]
fn what_the_server_did_not_put_at_the_path_of_the_lock_is_never_touched() {
    use std::os::unix::fs::symlink;
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    let index = index_bytes(&ws);
    let started = root.join("started");
    let _noting = before(&root, "reset", &started, ":");
    let refused = |case: &str| {
        let output = ws_git(&ws)
            .run_opts(&["reset", "-q", "--", "c.txt"], &once())
            .unwrap();
        assert_eq!(output.status.code(), Some(128), "{case}: {output:?}");
        assert!(!started.exists(), "{case}: git ran on an index in use");
        recover_checkout(&ws);
        assert_eq!(index_bytes(&ws), index, "{case}");
    };

    // As git makes it, while git writes it, and as anybody may.
    for content in [
        "",
        "DIRC\0\0\0\x02\0\0\0\x01",
        "owned by another git process",
    ] {
        std::fs::write(&lock, content).unwrap();
        refused(content);
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), content);
        std::fs::remove_file(&lock).unwrap();
    }

    // Links: to a file, to a folder that looks as a dead server's lock does,
    // to an empty one, and to nothing.
    let (file, folder) = (root.join("file"), root.join("folder"));
    let (empty, nothing) = (root.join("empty"), root.join("nothing"));
    std::fs::write(&file, "theirs").unwrap();
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join(OWNER), "theirs").unwrap();
    std::fs::write(folder.join(INDEX), "not an index").unwrap();
    std::fs::create_dir(&empty).unwrap();
    for target in [&file, &folder, &empty, &nothing] {
        symlink(target, &lock).unwrap();
        refused(&format!("a link to {target:?}"));
        assert_eq!(&std::fs::read_link(&lock).unwrap(), target);
        std::fs::remove_file(&lock).unwrap();
    }
    assert_eq!(std::fs::read(folder.join(OWNER)).unwrap(), b"theirs");
    assert_eq!(std::fs::read(folder.join(INDEX)).unwrap(), b"not an index");
    assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);
    assert!(!nothing.exists());

    // A pipe, which is not waited on.
    let made = Command::new("mkfifo").arg(&lock).status();
    assert!(made.expect("mkfifo is available on Unix").success());
    assert!(never_waiting_on(&lock, || is_busy(&ws)));
    refused("a pipe");
    std::fs::remove_file(&lock).unwrap();

    // A folder whose `owner` is a link, or a folder.
    let owner = lock.join(OWNER);
    std::fs::create_dir(&lock).unwrap();
    symlink(&file, &owner).unwrap();
    refused("a link at `owner`");
    assert_eq!(std::fs::read_link(&owner).unwrap(), file);
    assert_eq!(std::fs::read(&file).unwrap(), b"theirs");
    std::fs::remove_file(&owner).unwrap();
    std::fs::create_dir(&owner).unwrap();
    refused("a folder at `owner`");
    assert!(owner.is_dir());
}

/// Somebody removes the server's lock while git runs, as `rm -rf` does. A git
/// that has not taken its own lock in it by then fails as it does where that
/// is removed, and says so itself. One that has written its index does not
/// know that it is gone, so the command fails. Whatever is at the path by
/// then, a git's lock or another server's, is not this command's and stays,
/// and no index goes in past it.
#[test]
fn a_lock_that_was_removed_while_git_ran_fails_the_command() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    let index = index_bytes(&ws);
    let seen = root.join("seen");
    let add = |then: &str| {
        let then = then.replace("LOCK", ".instafy/.git/index.lock");
        let _removed = before(&root, "add", &seen, &then);
        let answer = ws_git(&ws).run_opts(&["add", "c.txt"], &once());
        assert_eq!(index_bytes(&ws), index, "{then}");
        answer.map_err(|error| format!("{error:#}"))
    };
    let early = add("rm -rf LOCK").unwrap();
    assert_eq!(early.status.code(), Some(128), "{early:?}");
    let said = String::from_utf8_lossy(&early.stderr);
    assert!(said.contains("index.lock/index.lock"), "{said}");
    assert!(!lock.exists());

    for (late, is_folder) in [
        ("rm -rf LOCK", None),
        ("rm -rf LOCK && : > LOCK", Some(false)),
        ("rm -rf LOCK && mkdir LOCK", Some(true)),
        // What git wrote is there, but under this lock no more.
        ("mv LOCK ../moved-$$ && : > LOCK", Some(false)),
    ] {
        for (end, succeeded) in [("exit", true), ("kill -s KILL $$", false)] {
            match add(&format!("git \"$@\" && {late}; {end}")) {
                Err(error) if succeeded => {
                    assert!(error.contains("was removed while git ran"), "{error}");
                }
                // It has said itself that it failed.
                Ok(output) if !succeeded => assert!(died_leaving_locks(&output.status)),
                answer => panic!("{late}, {end}: {answer:?}"),
            }
            let found = lock.symlink_metadata().ok().map(|found| found.is_dir());
            assert_eq!(found, is_folder, "{late}, {end}");
            match found {
                Some(true) => std::fs::remove_dir(&lock).unwrap(),
                Some(false) => std::fs::remove_file(&lock).unwrap(),
                None => {}
            }
        }
    }

    // Not all of the lock is gone yet, but what git wrote is.
    let error = add("git \"$@\" && rm LOCK/index; exit").unwrap_err();
    assert!(error.contains("was removed while git ran"), "{error}");
    recover_when_free(&ws);
    assert_eq!(index_bytes(&ws), index);
}

/// An `rm -rf` that comes as git starts can empty the server's lock and then
/// fail to remove it, for git's own lock is in it by then. Git takes an index
/// that is not there for an empty one, and writes one that holds next to
/// nothing. No server puts that in place. The `commit` of an apply has moved
/// the branch by then, and the apply takes that back.
#[test]
fn what_git_wrote_in_a_lock_that_was_emptied_never_goes_in() {
    let emptied = "( cd .instafy/.git/index.lock && rm owner copy index )";
    for command in ["add", "reset", "commit"] {
        for a_write_is_next in [true, false] {
            let case = format!("{command}, {a_write_is_next}");
            let (_dir, root) = sandbox();
            let ws = checkout(&root, "ws");
            let (head, held) = (ig(&ws, &["rev-parse", "HEAD"]), entries(&ws));
            {
                let _emptied = before(&root, command, &root.join("seen"), emptied);
                if command == "commit" {
                    let applied = ["c.txt".to_string()];
                    let made = crate::git::commit_apply_locally(&ws, &applied, &[], "an apply");
                    assert!(made.is_err(), "{case}");
                    let moves = ig(&ws, &["reflog", "--format=%gs"]);
                    assert!(moves.contains("commit: an apply"), "{moves}");
                } else {
                    let args = [command, "--", "c.txt"];
                    let error = ws_git(&ws).run_opts(&args, &once()).unwrap_err();
                    let error = format!("{error:#}");
                    assert!(error.contains("was removed while git ran"), "{error}");
                }
            }
            if a_write_is_next {
                assert!(when_free(&ws, REFRESH).status.success(), "{case}");
            } else {
                recover_when_free(&ws);
            }
            assert_eq!(entries(&ws), held, "{case}");
            assert_eq!(ig(&ws, &["rev-parse", "HEAD"]), head, "{case}");
            let left = index_leftovers(&ws);
            assert!(left.is_empty(), "{case}: {left:?}");
        }
    }
}

/// What git wrote is not thrown away when it cannot go in place of the
/// index: it stays in its folder, under the lock, and no other command writes
/// meanwhile. The next command that can puts it in place.
#[test]
fn an_index_of_gits_that_cannot_go_in_waits_under_the_lock() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let index = ws.join(GIT_DIR).join(INDEX);
    let seen = root.join("seen");
    // While git runs, a folder takes the place of the index: no file can be
    // renamed over it.
    let swap = "rm .instafy/.git/index && mkdir .instafy/.git/index";
    {
        let _swapped = before(&root, "add", &seen, swap);
        let error = ws_git(&ws).run(&["add", "c.txt"]).unwrap_err();
        let error = format!("{error:#}");
        assert!(
            error.contains("failed to put in place the index"),
            "{error}"
        );
    }
    assert!(ws.join(GIT_DIR).join(LOCK).exists());
    assert!(is_busy(&ws));
    assert!(index.is_dir());

    std::fs::remove_dir(&index).unwrap();
    assert!(when_free(&ws, REFRESH).status.success());
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// An index that is reached through a link, or that is no file, is not
/// copied, and no command of the server's writes it: the link is not
/// followed and a pipe is not waited on. A `diff` is answered as git does.
#[test]
fn an_index_that_is_no_file_is_refused() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let index = ws.join(GIT_DIR).join(INDEX);
    let elsewhere = root.join("elsewhere");
    std::fs::rename(&index, &elsewhere).unwrap();
    let kept = std::fs::read(&elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &index).unwrap();
    assert!(ws_git(&ws).run(&["add", "c.txt"]).is_err());
    let shown = ws_git(&ws).stdout(&["diff", "HEAD", "--", "c.txt"]);
    assert!(shown.unwrap().contains("+two, changed"));
    assert!(index.symlink_metadata().unwrap().is_symlink());
    assert_eq!(std::fs::read(&elsewhere).unwrap(), kept);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
    std::fs::remove_file(&index).unwrap();
    let made = Command::new("mkfifo").arg(&index).status();
    assert!(made.expect("mkfifo is available on Unix").success());
    let taken = never_waiting_on(&index, || {
        IndexRun::checkout(&ws, &["add", "c.txt"]).map(|_| ())
    });
    assert!(taken.is_err());
    let error = ws_git(&ws).run(&["add", "c.txt"]).unwrap_err();
    assert!(format!("{error:#}").contains("is not a file"), "{error:#}");
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A git that cannot be started ran nothing, so the server's lock goes at
/// once: the server removes it as its own, and does not leave it to be
/// found as the lock of a server that is gone.
#[test]
fn a_git_that_cannot_start_leaves_no_lock() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    // The repository's config is read by a git that starts, so that the
    // next command begins with its own git.
    ws_git(&ws).ok(&["rev-parse", "HEAD"]).unwrap();
    let found = crate::test_support::index_lock_recoveries();
    let missing = Some(root.join("no-such-git"));
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = missing);
    let answer = ws_git(&ws).run(&["add", "c.txt"]);
    crate::git::GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
    let error = format!("{:#}", answer.unwrap_err());
    assert!(error.contains("failed to start git"), "{error}");
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
    assert_eq!(crate::test_support::index_lock_recoveries(), found);
}

/// Where there is no repository, git says so itself.
#[test]
fn a_command_where_no_repository_is_runs_as_git_runs_it() {
    let (_dir, root) = sandbox();
    let output = ws_git(&root).run(&["add", "c.txt"]).unwrap();
    assert_eq!(output.status.code(), Some(128), "{output:?}");
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(said.contains("not a git repository"), "{said}");
}

/// [`recover_checkout`], once the lock is free ([`when_free`]).
fn recover_when_free(ws: &Path) {
    let end = Instant::now() + Duration::from_secs(30);
    while ws.join(GIT_DIR).join(LOCK).exists() {
        assert!(Instant::now() < end, "the lock stayed");
        recover_checkout(ws);
        std::thread::yield_now();
    }
}

/// A server that dies leaves a lock that the next one clears, at whatever
/// instant it died from making the folder to removing it. What its git wrote
/// goes in, and nothing else does: no part of a copy, and no copy either,
/// which may not be whole once a computer lost power.
#[test]
fn a_dead_servers_lock_goes_with_what_its_git_wrote_in_place() {
    fn gone(lock: &Path, names: &[&str]) {
        for name in names {
            std::fs::remove_file(lock.join(name)).unwrap();
        }
    }
    fn cut(copy: PathBuf) {
        let copy = std::fs::File::options().write(true).open(copy).unwrap();
        copy.set_len(3).unwrap();
    }
    fn go_in(lock: &Path) {
        std::fs::rename(lock.join(INDEX), lock.with_file_name(INDEX)).unwrap();
    }
    // What is made of a lock whose git has not begun, or has written its
    // index.
    let instants: [(&str, bool, fn(&Path)); 11] = [
        ("the folder", false, |lock| {
            gone(lock, &[INDEX, COPY, OWNER])
        }),
        ("and `owner`", false, |lock| gone(lock, &[INDEX, COPY])),
        ("and a part of `copy`", false, |lock| {
            gone(lock, &[INDEX]);
            cut(lock.join(COPY));
        }),
        ("and all of `copy`", false, |lock| gone(lock, &[INDEX])),
        ("and its second name", false, |lock| cut(lock.join(COPY))),
        ("and no `copy` beside that yet", false, |lock| {
            gone(lock, &[COPY]);
            cut(lock.join(INDEX));
        }),
        ("and git's lock", false, |lock| {
            std::fs::write(lock.join(LOCK), "half").unwrap();
        }),
        ("git's index", true, |_| {}),
        ("after that went in", true, go_in),
        ("after `copy` went", true, |lock| {
            go_in(lock);
            gone(lock, &[COPY]);
        }),
        ("after `owner` went", true, |lock| {
            go_in(lock);
            gone(lock, &[COPY, OWNER]);
        }),
    ];
    for (instant, written, leave) in instants {
        for a_write_is_next in [true, false] {
            let case = format!("{instant}, {a_write_is_next}");
            let (_dir, root) = sandbox();
            let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
            let lock = ws.join(GIT_DIR).join(LOCK);
            let run = take(&ws);
            if written {
                stage_on_the_copy(&ws, &run);
                ig(&twin, &["add", "c.txt"]);
            }
            abandon(run);
            leave(&lock);
            // A command that takes no lock leaves it.
            ws_git(&ws).ok(&["rev-parse", "HEAD"]).unwrap();
            assert!(lock.exists(), "{case}");
            if a_write_is_next {
                assert!(when_free(&ws, REFRESH).status.success(), "{case}");
            } else {
                recover_when_free(&ws);
            }
            assert_eq!(entries(&ws), entries(&twin), "{case}");
            let left = index_leftovers(&ws);
            assert!(left.is_empty(), "{case}: {left:?}");
        }
    }
}

/// A server that dies while it copies the index: when it panics there nothing
/// is cleaned up, as when it is killed. The part that it leaves is not called
/// `index`, so it never goes in.
#[test]
fn a_part_of_a_copy_never_goes_in() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let index = index_bytes(&ws);
    {
        let _dies = change_while_copying(|copy| {
            std::fs::write(copy, "DIRC, a part").unwrap();
            panic!("the server dies while it copies the index");
        });
        let died =
            std::panic::catch_unwind(|| IndexRun::checkout(&ws, &["add", "c.txt"]).map(|_| ()));
        assert!(died.is_err());
    }
    assert_eq!(index_leftovers(&ws), [LOCK]);
    let run = take_when_free(&ws);
    assert_eq!(index_bytes(&ws), index);
    assert_eq!(std::fs::read(index_of(&run)).unwrap(), index);
    assert!(!run.settle(None).unwrap());
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// Where a file system makes no second name of a file, as here where that
/// name is taken, the copy has only the one that git is given. A command does
/// what it always does, and a server that dies leaves a whole index.
#[test]
fn a_copy_with_one_name_does_as_well() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let index = index_bytes(&ws);
    let _taken = change_while_copying(|copy| {
        std::fs::write(copy.with_file_name(INDEX), "taken").unwrap();
    });
    let run = take(&ws);
    let copy = index_of(&run).with_file_name(COPY);
    assert_eq!(std::fs::read(copy).unwrap(), b"");
    assert_eq!(std::fs::read(index_of(&run)).unwrap(), index);
    // The copy is known, so it does not go in and git is asked again.
    assert!(run.settle(Some(&ExitStatus::from_raw(9))).unwrap());
    abandon(take(&ws));
    recover_when_free(&ws);
    assert_eq!(index_bytes(&ws), index);
    ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A checkout that has no index yet: there is nothing to copy, and the index
/// that git writes goes in, also from the lock of a server that died.
#[test]
fn a_checkout_with_no_index_gets_the_one_git_writes() {
    let (_dir, root) = sandbox();
    let ws = root.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    init_workspace_repo(&ws);
    std::fs::write(ws.join("c.txt"), "one\n").unwrap();
    let index = ws.join(GIT_DIR).join(INDEX);
    assert!(!index.exists());

    // A server that died before its git wrote anything leaves no index.
    let run = take(&ws);
    assert!(!index_of(&run).exists());
    abandon(run);
    recover_when_free(&ws);
    assert!(!index.exists());

    // One that died after its git wrote the first index leaves that one.
    let run = take(&ws);
    stage_on_the_copy(&ws, &run);
    abandon(run);
    assert!(when_free(&ws, REFRESH).status.success());
    assert!(entries(&ws).ends_with("\tc.txt"), "{}", entries(&ws));
    std::fs::remove_file(&index).unwrap();

    // And a command of a server that lives writes the first index.
    ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    assert!(entries(&ws).ends_with("\tc.txt"), "{}", entries(&ws));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A server that dies while its git runs: that git has `owner` open, so the
/// lock is in use until it is done, and nobody else writes meanwhile.
/// Then the next command puts in place what that git wrote.
#[test]
fn a_dead_servers_lock_stays_while_its_git_runs() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let lock = ws.join(GIT_DIR).join(LOCK);
    let run = take(&ws);
    let copy_lock = index_of(&run).with_extension("lock");
    let add = "echo started; read line; exec git --git-dir .instafy/.git --work-tree . add c.txt";
    let mut git = start_under(&ws, &run, add);
    abandon(run);
    assert!(is_busy(&ws));
    assert!(lock.exists());

    drop(git.stdin.take());
    assert!(git.wait().unwrap().success());
    assert!(when_free(&ws, REFRESH).status.success());
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    assert!(!copy_lock.exists());
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A lock that is dropped and not settled, as after a panic, while its git
/// still runs: nothing that git uses is removed, and nobody else writes. The
/// lock goes once that git is done.
#[test]
fn a_lock_dropped_while_its_git_runs_stays_until_that_git_is_done() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let listed = entries(&ws);
    let lock = ws.join(GIT_DIR).join(LOCK);
    let run = take(&ws);
    let copy_lock = index_of(&run).with_extension("lock");
    let hold = ": > \"$GIT_INDEX_FILE.lock\"; echo started; read line; exit 0";
    let mut git = start_under(&ws, &run, hold);
    drop(run);
    assert!(lock.exists() && copy_lock.exists());
    assert!(is_busy(&ws));
    assert!(lock.exists() && copy_lock.exists());

    drop(git.stdin.take());
    assert!(git.wait().unwrap().success());
    // What the index holds, and not its bytes: with git 2.34 each refresh of
    // the server's writes it anew.
    assert!(when_free(&ws, REFRESH).status.success());
    assert_eq!(entries(&ws), listed);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A lock that is dropped and not settled once its git is done goes at once.
#[test]
fn a_lock_dropped_after_its_git_is_done_goes_at_once() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    // A child that another test starts can hold the lock's descriptor for a
    // moment, and the lock stays then: so more than one try.
    let gone_at_once = (0..200).any(|_| {
        let run = take(&ws);
        let mut git = start_under(&ws, &run, "echo started");
        assert!(git.wait().unwrap().success());
        drop(run);
        let gone = !lock.exists();
        assert!(when_free(&ws, REFRESH).status.success());
        gone
    });
    assert!(gone_at_once);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A command that is stopped at its deadline has been reaped by then, so the
/// server's lock goes, with git's own lock on the copy in it.
#[test]
fn a_write_stopped_at_its_deadline_leaves_no_lock() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let index = index_bytes(&ws);
    let seen = root.join("seen");
    let pid = root.join("pid");
    let slow = format!(
        "echo $$ > '{}'; : > \"$GIT_INDEX_FILE.lock\"; exec sleep 30",
        pid.display()
    );
    let _slow = before(&root, "reset", &seen, &slow);
    // With more time where a busy computer does not start it in less.
    let started = SOON.into_iter().any(|soon| {
        let opts = RunOpts {
            deadline: Some(Instant::now() + soon),
            ..RunOpts::default()
        };
        let error = ws_git(&ws)
            .run_opts(&["reset", "-q", "--", "c.txt"], &opts)
            .unwrap_err();
        assert!(
            format!("{error:#}").contains("ran out of time"),
            "{error:#}"
        );
        assert_eq!(index_bytes(&ws), index);
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{left:?}");
        let pid = std::fs::read_to_string(&pid).unwrap_or_default();
        let pid = pid.trim().parse().ok();
        pid.and_then(rustix::process::Pid::from_raw)
            .is_some_and(|pid| {
                assert!(rustix::process::test_kill_process(pid).is_err(), "it runs");
                true
            })
    });
    assert!(started);
}

/// An index of the server's own is used by one git at a time, so the lock a
/// git left on it when it was killed is that git's, and goes: after a signal
/// git cannot clean up after, also the one that stops it at a deadline, and
/// never otherwise. No such index is in the repository folder itself, where
/// the checkout's own index is: a lock there stays, whatever the index is
/// called, also by a name that a disk which ignores case takes for the
/// checkout's own.
#[test]
fn the_lock_a_killed_git_left_on_a_temporary_index_goes() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let git = ws_git(&ws);
    let scratch = temp_index_dir(&git).unwrap();
    let index = scratch.path().join("index.of-a-save");
    let lock = scratch.path().join("index.of-a-save.lock");
    let seen = root.join("seen");
    // What a git has done that holds the lock on its index.
    let locked = ": > \"$GIT_INDEX_FILE.lock\"";
    let read_tree = |index: &Path, then: &str, deadline: Option<Duration>| {
        let _ = std::fs::remove_file(&seen);
        let _ended = before(&root, "read-tree", &seen, then);
        let opts = RunOpts {
            index_file: Some(index),
            single_attempt: true,
            deadline: deadline.map(|after| Instant::now() + after),
            ..RunOpts::default()
        };
        let _ = git.run_opts(&["read-tree", "HEAD"], &opts);
    };
    for (then, stays) in [
        ("kill -s KILL $$", false),
        ("kill -s BUS $$", false),
        ("kill -s TERM $$", true),
        ("kill -s PIPE $$", true),
        ("exit 1", true),
    ] {
        read_tree(&index, &format!("{locked}; {then}"), None);
        assert_eq!(lines(&seen), 1, "{then}");
        assert_eq!(lock.exists(), stays, "{then}");
        let _ = std::fs::remove_file(&lock);
    }
    // A git that does not stop on the first signal at its deadline is
    // killed, and its lock goes. It ignores that signal before it takes the
    // lock: stopped by it, it would rightly leave the lock where it is.
    let there = root.join("there");
    let ignoring = format!(
        "trap '' TERM; {locked}; : > '{}'; exec sleep 30",
        there.display()
    );
    assert!(SOON.into_iter().any(|soon| {
        read_tree(&index, &ignoring, Some(soon));
        assert!(!lock.exists());
        there.exists()
    }));

    let killed = format!("{locked}; kill -s KILL $$");
    for name in [INDEX, "INDEX", "index.of-a-save"] {
        let lock = ws.join(GIT_DIR).join(format!("{name}.lock"));
        read_tree(&ws.join(GIT_DIR).join(name), &killed, None);
        assert_eq!(lines(&seen), 1, "{name}");
        assert!(lock.exists(), "{name}");
        std::fs::remove_file(&lock).unwrap();
    }
}

/// `owner` goes last of what is in the lock, or another server would be at
/// work in the folder by the time the rest goes.
#[test]
fn all_that_is_in_a_lock_goes_before_owner() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    let run = take(&ws);
    // Nobody can remove this as a file: there the removal ends.
    std::fs::create_dir(lock.join(LOCK)).unwrap();
    assert!(!run.settle(None).unwrap());
    assert!(lock.join(OWNER).exists());
}

/// On NFS an exclusive `flock` is granted only on a file that is open for
/// writing, so that is how the server opens an `owner` that it finds. It
/// writes nothing into that one, which may be another file's second name.
#[test]
fn an_owner_that_was_there_is_opened_for_writing_and_stays_as_it_is() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    std::fs::create_dir(&lock).unwrap();
    std::fs::write(lock.join(OWNER), "theirs").unwrap();
    let Taken::Own(held) = Held::take(&GitDir::open(&ws).unwrap()).unwrap() else {
        panic!("the index is in use");
    };
    let how = rfs::fcntl_getfl(&held.owner).unwrap();
    assert!(how.contains(OFlags::RDWR), "{how:?}");
    assert_eq!(std::fs::read(lock.join(OWNER)).unwrap(), b"theirs");
}

/// A server that cannot finish its copy gives the lock back only while it is
/// still its own. Here somebody has removed `owner` meanwhile, and another
/// server is at work in the folder.
#[test]
fn a_copy_that_fails_gives_back_no_lock_of_another_server() {
    use std::cell::RefCell;
    use std::rc::Rc;
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let index = index_bytes(&ws);
    let other = Rc::new(RefCell::new(None));
    let _meanwhile = change_while_copying({
        let (ws, other) = (ws.clone(), Rc::clone(&other));
        move |copy| {
            std::fs::remove_file(copy.with_file_name(OWNER)).unwrap();
            // On a thread where nothing happens while it copies.
            let taken = std::thread::scope(|scope| scope.spawn(|| take(&ws)).join());
            *other.borrow_mut() = Some(taken.unwrap());
        }
    });
    assert!(IndexRun::checkout(&ws, &["add", "c.txt"]).is_err());
    let other = other.borrow_mut().take().unwrap();
    assert_eq!(std::fs::read(index_of(&other)).unwrap(), index);
    assert!(!other.settle(Some(&ExitStatus::from_raw(0))).unwrap());
    assert_eq!(index_bytes(&ws), index);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

const LOOKS: &str = "INSTAFY_TEST_INDEX_LOCK_LOOKS";

/// Run by [`only_the_git_of_a_lock_keeps_its_descriptor`] in a process of its
/// own, in a checkout. For each `<number>=<path>` it was given, descriptor
/// `number` must be open on the file at `path`, and for each
/// `!<number>=<path>` it must not.
#[test]
fn a_child_looks_at_its_descriptors() {
    let Some(wanted) = std::env::var_os(LOOKS) else {
        return;
    };
    for item in wanted.to_str().unwrap().split(',') {
        let (number, path) = item.split_once('=').unwrap();
        let (number, open) = match number.strip_prefix('!') {
            Some(number) => (number, false),
            None => (number, true),
        };
        // SAFETY: the descriptor is only asked what it is open on. When the
        // number names none, `fstat` says so, and that is the answer.
        let descriptor = unsafe { BorrowedFd::borrow_raw(number.parse().unwrap()) };
        let file = rfs::stat(path).unwrap();
        let found = rfs::fstat(descriptor).is_ok_and(|held| same(&held, &file));
        assert_eq!(found, open, "{item}");
    }
}

/// The git that a lock was taken for has `owner` open, whatever else runs
/// meanwhile. No other process that the server starts while it holds the lock
/// has, and none has a descriptor of the folders: once the server and its git
/// are gone the lock is free, whatever else still runs.
#[test]
fn only_the_git_of_a_lock_keeps_its_descriptor() {
    use std::os::fd::AsRawFd as _;
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let run = take(&ws);
    let Kind::Write { lock, .. } = &run.0 else {
        panic!("no lock was taken");
    };
    let held = lock.held.as_ref().unwrap();
    let owner = held.owner.as_raw_fd();
    let folders = format!(
        "!{}={GIT_DIR},!{}={GIT_DIR}/{LOCK}",
        lock.git_dir.fd.as_raw_fd(),
        held.folder.as_raw_fd()
    );
    let looks = |as_its_git: bool, wanted: String| {
        let test = "checkout_index::tests::a_child_looks_at_its_descriptors";
        let mut command = Command::new("sh");
        command
            .current_dir(&ws)
            .env(LOOKS, wanted)
            .arg("-c")
            .arg("exec \"$1\" \"$2\" --exact --test-threads=1")
            .arg("sh")
            .arg(std::env::current_exe().unwrap())
            .arg(test)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if as_its_git {
            crate::git::point_at_index(&mut command, &run);
        }
        command.status().unwrap()
    };
    let owner = format!("{owner}={GIT_DIR}/{LOCK}/{OWNER}");
    let its_git = looks(true, format!("{owner},{folders}"));
    assert!(its_git.success(), "{its_git}");
    let another = looks(false, format!("!{owner},{folders}"));
    assert!(another.success(), "{another}");
    assert!(!run.settle(None).unwrap());
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A server that has opened the lock of one that is gone, and gets its `flock`
/// only when another server has the lock: in a new folder, or with an `owner`
/// of its own in the same one. The `flock` is that of a file which nobody
/// uses any more. The server looks again, and finds the index in use.
#[test]
fn a_lock_that_another_server_took_meanwhile_is_not_taken_again() {
    use std::cell::RefCell;
    use std::rc::Rc;
    for replaced in [LOCK, OWNER] {
        let (_dir, root) = sandbox();
        let ws = checkout(&root, "ws");
        let lock = ws.join(GIT_DIR).join(LOCK);
        let index = index_bytes(&ws);
        std::fs::create_dir(&lock).unwrap();
        std::fs::write(lock.join(OWNER), "").unwrap();
        let others = Rc::new(RefCell::new(Vec::new()));
        let _meanwhile = at_flock({
            let (ws, lock, others) = (ws.clone(), lock.clone(), Rc::clone(&others));
            move || {
                if others.borrow().is_empty() {
                    match replaced {
                        LOCK => std::fs::rename(&lock, root.join("moved")).unwrap(),
                        _ => std::fs::remove_file(lock.join(OWNER)).unwrap(),
                    }
                    others.borrow_mut().push(take(&ws));
                }
                Ok(())
            }
        });
        assert!(is_busy(&ws), "{replaced}");
        let other = others.borrow_mut().pop().unwrap();
        assert_eq!(
            std::fs::read(index_of(&other)).unwrap(),
            index,
            "{replaced}"
        );
        assert!(!other.settle(None).unwrap(), "{replaced}");
        let left = index_leftovers(&ws);
        assert!(left.is_empty(), "{replaced}: {left:?}");
    }
}

/// A lock that goes away once the server has opened it: the server takes a
/// new one. When that happens each time, it gives up in the end, and says
/// that the index is in use.
#[test]
fn a_lock_that_goes_away_is_taken_anew_a_few_times() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = ws.join(GIT_DIR).join(LOCK);
    for (mut times, busy) in [(1, false), (usize::MAX, true)] {
        let lock = lock.clone();
        let _goes = at_flock(move || {
            if times > 0 {
                times -= 1;
                std::fs::remove_dir_all(&lock).unwrap();
            }
            Ok(())
        });
        assert_eq!(is_busy(&ws), busy);
        recover_when_free(&ws);
    }
}

/// Where the file system has no `flock`, a lock that was left behind could
/// never be told from one in use. A command that writes the index then runs
/// as git runs it, on the index itself: the server's own lock is gone before
/// git starts, and nothing is left. A lock that another process holds, or a
/// folder that this command did not make, is still an answer that the index
/// is in use, and stays.
#[test]
fn where_there_is_no_flock_a_write_runs_as_git_runs_it() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let lock = ws.join(GIT_DIR).join(LOCK);
    let _none = crate::test_support::without_flock();
    let seen = root.join("seen");
    {
        let locked = format!(
            "if [ -e .instafy/.git/index.lock ]; then echo locked >> '{}'; fi",
            seen.display()
        );
        let _noting = before(&root, "add", &seen, &locked);
        ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    }
    // It was given no index of its own, and found no lock.
    assert_eq!(std::fs::read_to_string(&seen).unwrap(), "\n");
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");

    let started = root.join("started");
    let _noting = before(&root, "reset", &started, ":");
    let refused = || {
        let output = ws_git(&ws)
            .run_opts(&["reset", "-q", "--", "c.txt"], &once())
            .unwrap();
        assert_eq!(output.status.code(), Some(128), "{output:?}");
        assert!(!started.exists(), "git ran on an index in use");
        assert_eq!(entries(&ws), entries(&twin));
    };
    std::fs::create_dir(&lock).unwrap();
    refused();
    // The folder stays as it was, with nothing of the server's in it.
    assert_eq!(std::fs::read_dir(&lock).unwrap().count(), 0);
    std::fs::write(lock.join(OWNER), "theirs").unwrap();
    refused();
    assert_eq!(std::fs::read(lock.join(OWNER)).unwrap(), b"theirs");
    std::fs::remove_dir_all(&lock).unwrap();
    std::fs::write(&lock, "held").unwrap();
    refused();
    assert_eq!(std::fs::read(&lock).unwrap(), b"held");
}

/// A command that fails after it wrote the index, as a `checkout` does whose
/// branch cannot be written: what it wrote goes in place of the index all
/// the same, as with git on the index itself, which has moved the files by
/// then.
#[test]
fn what_git_wrote_before_it_failed_goes_in() {
    let (_dir, root) = sandbox();
    let ws = two_versions(&root, "ws", &[]);
    let twin = two_versions(&root, "twin", &[]);
    for repository in [&ws, &twin] {
        let branch = repository.join(GIT_DIR).join("refs/heads/work.lock");
        std::fs::write(branch, "").unwrap();
    }
    let args = ["checkout", "-q", "-B", "work", "next"];
    let ours = ws_git(&ws).run_opts(&args, &once()).unwrap();
    let gits = plain(&twin).args(args).output().unwrap();
    assert!(!gits.status.success(), "{gits:?}");
    assert_eq!(ours.status.code(), gits.status.code(), "{ours:?}");
    // Git had written the index of `next` by then, which has no such file.
    assert!(!entries(&twin).contains("dir/d.txt"), "{}", entries(&twin));
    assert_eq!(state(&ws), state(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// The lock that a killed git left on a temporary index goes in a repository
/// that only the server uses too, as the mirrors of the hosted git are, and
/// stays after a signal that git cleans up after.
#[test]
fn the_lock_a_killed_git_left_on_a_temporary_index_of_a_bare_repository_goes() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let git_dir = ws.join(GIT_DIR);
    let git = crate::workspace_git::WorkspaceGit::bare(&git_dir, None);
    let scratch = temp_index_dir(&git).unwrap();
    let index = scratch.path().join(INDEX);
    let lock = scratch.path().join(LOCK);
    let seen = root.join("seen");
    for (signal, stays) in [("KILL", false), ("TERM", true)] {
        let _ = std::fs::remove_file(&seen);
        let then = format!(": > \"$GIT_INDEX_FILE.lock\"; kill -s {signal} $$");
        let _ended = before(&root, "read-tree", &seen, &then);
        let opts = RunOpts {
            index_file: Some(&index),
            single_attempt: true,
            ..RunOpts::default()
        };
        let output = git.run_opts(&["read-tree", "HEAD"], &opts).unwrap();
        assert!(!output.status.success(), "{signal}: {output:?}");
        assert_eq!(lines(&seen), 1, "{signal}");
        assert_eq!(lock.exists(), stays, "{signal}");
        let _ = std::fs::remove_file(&lock);
    }
}

const TAKER: &str = "INSTAFY_TEST_INDEX_LOCK_TAKER";
const TURNS: usize = 25;

/// Takes the lock on the index of `ws` for [`TURNS`] turns, and in each adds
/// one to the number in `count`. A turn taken while another holds the lock
/// would find the `holder` file there, or lose that other's addition.
fn take_turns(ws: &Path, count: &Path, end: Instant) {
    let holder = count.with_extension("holder");
    let mut turns = 0;
    while turns < TURNS {
        assert!(Instant::now() < end, "no turn in time");
        match IndexRun::checkout(ws, REFRESH).unwrap() {
            Start::Run(run) => {
                std::fs::File::create_new(&holder).expect("two hold the lock");
                let held: usize = std::fs::read_to_string(count).unwrap().parse().unwrap();
                std::fs::write(count, (held + 1).to_string()).unwrap();
                std::fs::remove_file(&holder).unwrap();
                run.settle(None).unwrap();
                turns += 1;
            }
            Start::Busy(_) => std::thread::yield_now(),
        }
    }
}

/// Run by [`takers_never_hold_the_lock_together`] in processes of their own.
#[test]
fn a_process_takes_its_turns() {
    if let Some(ws) = std::env::var_os(TAKER) {
        let ws = PathBuf::from(ws);
        let count = ws.parent().unwrap().join("count");
        take_turns(&ws, &count, Instant::now() + Duration::from_secs(120));
    }
}

/// Many that take the lock at once, in threads and in processes, never hold
/// it together, and each gets its turns.
#[test]
fn takers_never_hold_the_lock_together() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let count = root.join("count");
    std::fs::write(&count, "0").unwrap();
    let end = Instant::now() + Duration::from_secs(120);
    let (threads, processes) = (4, 3);
    let test = "checkout_index::tests::a_process_takes_its_turns";
    let mut others: Vec<Child> = (0..processes)
        .map(|_| {
            Command::new(std::env::current_exe().unwrap())
                .args([test, "--exact", "--test-threads=1"])
                .env(TAKER, &ws)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        })
        .collect();
    let in_time = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                take_turns(&ws, &count, end);
                in_time.fetch_add(1, Ordering::SeqCst);
            });
        }
    });
    assert_eq!(in_time.load(Ordering::SeqCst), threads);
    for other in &mut others {
        let status = loop {
            match other.try_wait().unwrap() {
                Some(status) => break status,
                None if Instant::now() < end => std::thread::yield_now(),
                None => {
                    let _ = other.kill();
                    panic!("a process did not get its turns in time");
                }
            }
        };
        assert!(status.success(), "{status}");
    }
    let held: usize = std::fs::read_to_string(&count).unwrap().parse().unwrap();
    assert_eq!(held, (threads + processes) * TURNS);
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// A checkout with `main` and, one commit ahead of it, `next`, and with
/// edits that no commit holds.
fn two_versions(root: &Path, name: &str, prepare: &[&str]) -> PathBuf {
    let ws = checkout(root, name);
    std::fs::create_dir_all(ws.join("dir")).unwrap();
    std::fs::write(ws.join("b.txt"), "b\n").unwrap();
    std::fs::write(ws.join("dir/d.txt"), "d\n").unwrap();
    ig(&ws, &["add", "b.txt", "c.txt", "dir/d.txt"]);
    ig(&ws, &["commit", "-q", "-m", "two"]);
    std::fs::write(ws.join("b.txt"), "b, next\n").unwrap();
    ig(&ws, &["rm", "-q", "dir/d.txt"]);
    ig(&ws, &["add", "b.txt"]);
    ig(&ws, &["commit", "-q", "-m", "next"]);
    ig(&ws, &["branch", "next"]);
    ig(&ws, &["reset", "-q", "--hard", "HEAD~1"]);
    if !prepare.is_empty() {
        ig(&ws, prepare);
    }
    std::fs::write(ws.join("a.txt"), "a, edited\n").unwrap();
    std::fs::write(ws.join("new.txt"), "new\n").unwrap();
    ws
}

/// What a command left in a checkout: the index, the branch and its tree,
/// and the files.
fn state(ws: &Path) -> String {
    let files: Vec<String> = ["a.txt", "b.txt", "c.txt", "dir/d.txt", "new.txt"]
        .iter()
        .map(|path| format!("{path}: {:?}", std::fs::read_to_string(ws.join(path)).ok()))
        .collect();
    let status = ig(ws, &["status", "--porcelain", "--untracked-files=all"]);
    let status: Vec<&str> = status
        .lines()
        .filter(|line| !line.contains(" .instafy/"))
        .collect();
    [
        entries(ws),
        ig(ws, &["symbolic-ref", "HEAD"]),
        ig(ws, &["rev-parse", "HEAD^{tree}"]),
        status.join("\n"),
        files.join("\n"),
    ]
    .join("\n--\n")
}

/// The local commit of an apply puts the index back as it found it. What the
/// git of a server that died wrote of the index goes in place before that, or
/// the commit would undo it: here a move of the branch, whose files would be
/// staged to go back.
#[test]
fn a_local_commit_keeps_what_the_git_of_a_dead_server_did() {
    let (_dir, root) = sandbox();
    let ws = two_versions(&root, "ws", &[]);
    let twin = two_versions(&root, "twin", &[]);
    let forward = ["checkout", "-q", "-B", "main", "next"];
    let run = take(&ws);
    let moved = plain(&ws)
        .env("GIT_INDEX_FILE", index_of(&run))
        .args(forward)
        .output()
        .unwrap();
    assert!(moved.status.success(), "{moved:?}");
    abandon(run);
    // A child that another test starts can keep the lock in use for a moment.
    let owner = File::open(ws.join(GIT_DIR).join(LOCK).join(OWNER)).unwrap();
    rfs::flock(&owner, FlockOperation::LockExclusive).unwrap();
    rfs::flock(&owner, FlockOperation::Unlock).unwrap();
    let moved = plain(&twin).args(forward).output().unwrap();
    assert!(moved.status.success(), "{moved:?}");

    for repository in [&ws, &twin] {
        std::fs::write(repository.join("new.txt"), "applied\n").unwrap();
        let applied = ["new.txt".to_string()];
        let made = crate::git::commit_apply_locally(repository, &applied, &[], "an apply");
        assert!(made.unwrap().is_some());
    }
    assert_eq!(state(&ws), state(&twin));
    let left = index_leftovers(&ws);
    assert!(left.is_empty(), "{left:?}");
}

/// The commands with which the server writes a checkout's index leave, on a
/// copy and under its own lock, what git leaves on the index itself: in the
/// index, on the branch and in the folder, also where the index is split or
/// of another version, and where git refuses.
#[test]
fn writers_on_a_copy_leave_what_git_leaves_on_the_index_itself() {
    for prepare in [
        &[][..],
        &["update-index", "--split-index", "--untracked-cache"],
        &["update-index", "--index-version", "4"],
    ] {
        let (_dir, root) = sandbox();
        let ws = two_versions(&root, "ws", prepare);
        let twin = two_versions(&root, "twin", prepare);
        assert_eq!(state(&ws), state(&twin), "{prepare:?}");
        let by_name = ["--pathspec-from-file=-", "--pathspec-file-nul"];
        let saved = format!("100644 {}\tc.txt\0", ig(&ws, &["rev-parse", "main:c.txt"]));
        let refused = ["read-tree", "-m", "-u", "HEAD", "next"];
        let given = root.join("given");
        let _noting = GitWrapper::install(
            &root,
            &format!("echo \"$GIT_INDEX_FILE\" >> '{}'", given.display()),
        );
        let steps: Vec<(Vec<&str>, &[u8])> = vec![
            (vec!["checkout", "-q", "-B", "work", "main~1"], b""),
            (vec!["read-tree", "-m", "-u", "HEAD", "main"], b""),
            (
                [&["add", "--force"][..], &by_name].concat(),
                b"a.txt\0new.txt\0",
            ),
            ([&["reset", "-q"][..], &by_name].concat(), b"new.txt\0"),
            (
                [&["rm", "--cached", "-r", "--ignore-unmatch"][..], &by_name].concat(),
                b"c.txt\0",
            ),
            (vec!["update-index", "-z", "--index-info"], saved.as_bytes()),
            (vec!["commit", "--no-gpg-sign", "--file=-"], b"three\n"),
            (REFRESH.to_vec(), b""),
            // Refused: `b.txt` is edited by then, and `next` changes it.
            (refused.to_vec(), b""),
            (
                [&["restore", "--source=next", "--worktree"][..], &by_name].concat(),
                b"b.txt\0",
            ),
            ([&["checkout", "HEAD"][..], &by_name].concat(), b"b.txt\0"),
            (vec!["read-tree", "--reset", "HEAD"], b""),
            (vec!["read-tree", "-m", "-u", "work", "next"], b""),
            (vec!["write-tree"], b""),
        ];
        for (args, stdin) in &steps {
            let case = format!("{prepare:?}, {args:?}");
            if args[..] == refused {
                for repository in [&ws, &twin] {
                    std::fs::write(repository.join("b.txt"), "b, edited\n").unwrap();
                }
            }
            let opts = RunOpts {
                stdin: Some(stdin),
                literal_pathspecs: true,
                ..RunOpts::default()
            };
            let ours = ws_git(&ws).run_opts(args, &opts).unwrap();
            // Each of them was given a copy, and none the index itself.
            let index = std::fs::read_to_string(&given).unwrap();
            let index = index.lines().last().unwrap();
            assert!(
                index.ends_with(&format!("/{GIT_DIR}/{LOCK}/{INDEX}")),
                "{case}: {index}"
            );
            let plain = [
                &["--git-dir", ".instafy/.git", "--work-tree", "."],
                &args[..],
            ]
            .concat();
            let gits = git_output(&twin, &plain, Some(stdin));
            assert_eq!(ours.status.code(), gits.status.code(), "{case}: {ours:?}");
            assert_eq!(
                ours.status.success(),
                args[..] != refused,
                "{case}: {ours:?}"
            );
            if args[0] == "write-tree" {
                assert_eq!(ours.stdout, gits.stdout, "{case}");
            }
            assert_eq!(state(&ws), state(&twin), "{case}");
            let left = index_leftovers(&ws);
            assert!(left.is_empty(), "{case}: {left:?}");
        }
        let next = ig(&ws, &["rev-parse", "next^{tree}"]);
        assert_eq!(ig(&ws, &["write-tree"]), next, "{prepare:?}");
    }
}
