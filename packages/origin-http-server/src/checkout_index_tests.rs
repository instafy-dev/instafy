//! The lock on a checkout's index against real git, and against what other
//! processes can leave at its path.

use std::cell::RefCell;
use std::io::{BufRead as _, BufReader};
use std::os::unix::fs::symlink;
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::time::{Duration, Instant};

use super::*;
use crate::test_support::{
    change_while_copying, file_system, git_output, ig, index_leftovers, init_workspace_repo, touch,
    ws_git, GitWrapper,
};
use crate::workspace_git::RunOpts;

const REFRESH: &[&str] = &["update-index", "-q", "--refresh"];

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

fn index_of(ws: &Path) -> PathBuf {
    ws.join(GIT_DIR).join(INDEX)
}

fn lock_of(ws: &Path) -> PathBuf {
    ws.join(GIT_DIR).join(LOCK)
}

fn index_bytes(ws: &Path) -> Vec<u8> {
    std::fs::read(index_of(ws)).unwrap()
}

/// What the index holds, as plain git lists it.
fn entries(ws: &Path) -> String {
    ig(ws, &["ls-files", "-s"])
}

#[track_caller]
fn no_lock_is_left(ws: &Path) {
    let left = index_leftovers(ws);
    assert!(left.is_empty(), "{left:?}");
}

/// For a command that answers at once when the index is in use.
fn once() -> RunOpts<'static> {
    RunOpts {
        single_attempt: true,
        ..RunOpts::default()
    }
}

/// How often a command noted itself in the file at `path`.
fn times(path: &Path) -> usize {
    let noted = std::fs::read_to_string(path).unwrap_or_default();
    noted.lines().count()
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

/// The lock on the index of `ws` for a git that stages `c.txt`, or `None` when
/// the index is in use.
fn try_take(ws: &Path) -> Option<IndexRun> {
    match IndexRun::start(ws, &["add", "c.txt"]).unwrap() {
        Start::Run(run) => Some(run),
        Start::Busy(_) => None,
    }
}

fn take(ws: &Path) -> IndexRun {
    try_take(ws).expect("the index is in use")
}

fn is_busy(ws: &Path) -> bool {
    try_take(ws).is_none()
}

/// What a server leaves that dies while its git runs: the lock with all that
/// is in it, and no descriptor of its own.
fn abandon(mut run: IndexRun) {
    drop(run.0.take());
}

/// Tries `done` again for at most half a minute. A lock that was let go of can
/// look in use for a moment: a child that another test starts has a copy of
/// every descriptor of this process until it runs its own program.
#[track_caller]
fn in_the_end(mut done: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(30);
    while !done() {
        assert!(Instant::now() < end, "the index stayed in use");
        std::thread::yield_now();
    }
}

/// The index is in use each time that somebody asks for a while, and not only
/// for such a moment.
#[track_caller]
fn stays_busy(ws: &Path) {
    for _ in 0..20 {
        assert!(is_busy(ws));
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Clears the lock that a server left, as another one does at its start, or as
/// its next command that writes the index does.
#[track_caller]
fn clear_what_is_left(ws: &Path, by_a_write: bool) {
    in_the_end(|| {
        if by_a_write {
            return ws_git(ws)
                .run_opts(REFRESH, &once())
                .unwrap()
                .status
                .success();
        }
        recover_checkout(ws);
        !lock_of(ws).exists()
    });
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

/// Runs plain git on the copy in the server's lock, as the server's git does.
fn on_the_copy(ws: &Path, args: &[&str]) {
    let mut command = plain(ws);
    command
        .env("GIT_INDEX_FILE", lock_of(ws).join(INDEX))
        .args(args);
    let output = command.output().unwrap();
    assert!(output.status.success(), "{output:?}");
}

/// What `run` answers, unless it waits for somebody to open the other end of a
/// pipe that it came upon.
fn without_waiting<T: Send + 'static>(run: impl FnOnce() -> T + Send + 'static) -> T {
    let (answer, answered) = std::sync::mpsc::channel();
    std::thread::spawn(move || answer.send(run()));
    let answered = answered.recv_timeout(Duration::from_secs(30));
    answered.expect("it waits for the other end of a pipe")
}

fn make_pipe(path: &Path) {
    let made = Command::new("mkfifo").arg(path).status();
    assert!(made.expect("mkfifo is available on Unix").success());
}

#[test]
fn only_a_command_that_may_write_the_index_is_a_writer() {
    let writer = |line: &str| {
        let args: Vec<&str> = line.split_whitespace().collect();
        writer_in(&args).map(str::to_string)
    };
    for line in [
        "add --force --pathspec-from-file=-",
        "rm --cached -r x",
        "mv a b",
        "reset -q --keep x",
        "checkout -q -B main x",
        "switch x",
        "restore --source=x --worktree y",
        "read-tree -m -u a b",
        "update-index -q --refresh",
        "commit --no-gpg-sign --file=-",
        "merge --ff-only x",
        "write-tree",
        "apply --index p",
        "apply --cached p",
    ] {
        assert_eq!(writer(line).as_deref(), line.split(' ').next(), "{line}");
    }
    assert_eq!(writer("-c a=b -c c=d add x").as_deref(), Some("add"));
    for line in [
        "status --porcelain",
        "diff --cached --name-only -z",
        "-c a=b ls-files -z",
        "diff-index --cached HEAD",
        "fetch origin",
        "update-ref HEAD a b",
        "apply --check p",
        // A file named as an option is.
        "apply p -- --index",
        // They hand the index to a git that they start.
        "pull --ff-only",
        "stash push",
        // Another option than `-c` comes first.
        "--no-pager add x",
        "-C elsewhere add x",
        "-c",
        "",
    ] {
        assert_eq!(writer(line), None, "{line}");
    }
}

/// A command that writes the index works on a copy of it, in the folder that
/// is the server's lock, and what it writes is in the index afterwards as git
/// itself would have put it.
#[test]
fn a_write_runs_on_a_copy_in_the_servers_lock() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let seen = root.join("seen");
    {
        let more = format!(
            "{{ cat .instafy/.git/index.lock/owner; echo \"$*\"; }} >> '{}'",
            seen.display()
        );
        let _noting = before(&root, "add", &seen, &more);
        ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    }
    let seen = std::fs::read_to_string(seen).unwrap();
    let seen: Vec<&str> = seen.lines().collect();
    assert_eq!(Path::new(seen[0]), lock_of(&ws).join(INDEX));
    // For whoever looks into the folder.
    assert!(seen[1].contains("server holds this lock"), "{seen:?}");
    let settings = " -c maintenance.auto=false -c gc.auto=0 add c.txt";
    assert!(seen[2].ends_with(settings), "{seen:?}");
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    no_lock_is_left(&ws);
}

/// Git reads a file again only where the index is no newer than what it holds
/// for that file, so a copy dated now would hide an edit.
#[test]
fn the_copy_has_the_times_and_the_permissions_of_the_index() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    touch(&index_of(&ws));
    let private = std::fs::Permissions::from_mode(0o640);
    std::fs::set_permissions(index_of(&ws), private).unwrap();
    let state = |path: PathBuf| {
        let found = std::fs::metadata(&path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        (found.modified().unwrap(), found.permissions(), bytes)
    };
    let index = state(index_of(&ws));
    let run = take(&ws);
    assert_eq!(state(lock_of(&ws).join(INDEX)), index);
    // Git wrote nothing, so nothing goes in.
    assert!(!run.settle(ExitStatus::default()).unwrap());
    assert_eq!(state(index_of(&ws)), index);
    no_lock_is_left(&ws);
}

/// Another git is refused the lock that the server holds, and a command of the
/// server's one that another git holds, in the same words: the callers wait and
/// ask again on them. What removes a git's lock does not remove the server's.
#[test]
fn an_index_in_use_is_refused_in_gits_own_words() {
    // By the path the system gave, which may lead through a link.
    let dir = tempfile::tempdir().unwrap();
    let ws = checkout(dir.path(), "ws");
    let refused = |output: Output| {
        assert_eq!(output.status.code(), Some(128), "{output:?}");
        assert!(output.stdout.is_empty(), "{output:?}");
        let said = String::from_utf8(output.stderr).unwrap();
        assert!(said.contains("Another git process seems to be running"));
        said.lines().next().unwrap().to_string()
    };
    let gits = || refused(plain(&ws).args(["add", "c.txt"]).output().unwrap());
    std::fs::write(lock_of(&ws), "held").unwrap();
    let words = gits();
    assert!(words.ends_with("index.lock': File exists."), "{words}");
    let ours = ws_git(&ws).run_opts(&["add", "c.txt"], &once());
    assert_eq!(refused(ours.unwrap()), words);
    assert_eq!(std::fs::read(lock_of(&ws)).unwrap(), b"held");
    std::fs::remove_file(lock_of(&ws)).unwrap();

    let run = take(&ws);
    assert_eq!(gits(), words);
    assert!(std::fs::remove_file(lock_of(&ws)).is_err());
    let folder = lock_of(&ws).symlink_metadata().unwrap();
    assert_eq!(folder.permissions().mode() & 0o777, 0o700);
    assert!(!run.settle(ExitStatus::default()).unwrap());
    no_lock_is_left(&ws);
}

/// A git that is killed leaves its lock: on the copy, in the server's lock,
/// which goes. The checkout's index is as it was, and git is asked once more,
/// and no more than that.
#[test]
fn a_git_that_is_killed_leaves_no_lock_and_is_asked_once_more() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    let index = index_bytes(&ws);
    let seen = root.join("seen");
    let killed = ": > \"$GIT_INDEX_FILE.lock\"; kill -s KILL $$";
    {
        let _killed = before(&root, "add", &seen, killed);
        let output = ws_git(&ws).run(&["add", "c.txt"]).unwrap();
        assert_eq!(output.status.signal(), Some(9), "{output:?}");
    }
    assert_eq!(times(&seen), 2);
    assert_eq!(index_bytes(&ws), index);
    no_lock_is_left(&ws);

    // Killed the first time only, the command does what it was asked.
    std::fs::remove_file(&seen).unwrap();
    let first = format!(
        "[ $(wc -l < '{}') -gt 1 ] || {{ {killed}; }}",
        seen.display()
    );
    let _killed = before(&root, "add", &seen, &first);
    ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    assert_eq!(times(&seen), 2);
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    no_lock_is_left(&ws);
}

/// Git is asked again only after a kill that left the index as it was. What
/// git put in place of the copy before it died or failed goes in place of the
/// index, as with git on the index itself. A commit that was killed may have
/// moved the branch, a command that is to run once runs once, and a git that
/// refused has given its answer.
#[test]
fn a_command_is_asked_again_only_after_a_kill_that_changed_nothing() {
    let killed_later = "git \"$@\"; : > \"$GIT_INDEX_FILE.lock\"; kill -s BUS $$";
    for (command, then, single_attempt) in [
        ("commit --no-gpg-sign --file=-", "kill -s KILL $$", false),
        ("add c.txt", "kill -s KILL $$", true),
        ("add c.txt", "exit 1", false),
        ("add c.txt", killed_later, false),
        ("add c.txt", "git \"$@\"; exit 1", false),
    ] {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        let seen = root.join("seen");
        let args: Vec<&str> = command.split(' ').collect();
        let _ended = before(&root, args[0], &seen, then);
        let opts = RunOpts {
            stdin: Some(b"a message\n"),
            single_attempt,
            ..RunOpts::default()
        };
        let output = ws_git(&ws).run_opts(&args, &opts).unwrap();
        assert!(!output.status.success(), "{command}, {then}: {output:?}");
        assert_eq!(times(&seen), 1, "{command}, {then}");
        if then.starts_with("git") {
            ig(&twin, &["add", "c.txt"]);
        }
        assert_eq!(entries(&ws), entries(&twin), "{command}, {then}");
        no_lock_is_left(&ws);
    }
}

/// `status` and `diff` refresh the index when they are done, lock and all,
/// where a file has other times and the same bytes, unless they are told not
/// to, as the server's are. Those print what the others print.
#[test]
fn a_read_takes_no_lock_and_leaves_the_index_alone() {
    for command in ["status --porcelain --untracked-files=no", "diff HEAD --"] {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        touch(&ws.join("a.txt"));
        touch(&twin.join("a.txt"));
        let (index, twins) = (index_bytes(&ws), index_bytes(&twin));
        let args: Vec<&str> = command.split(' ').collect();
        let ours = ws_git(&ws).bytes(&args).unwrap();
        let gits = plain(&twin).args(&args).output().unwrap().stdout;
        assert_eq!(ours, gits, "{command}");
        assert!(String::from_utf8(ours).unwrap().contains("c.txt"));
        assert_ne!(index_bytes(&twin), twins, "git had nothing to refresh");
        assert_eq!(index_bytes(&ws), index, "{command}");
    }
}

/// What is at `index.lock` and is no folder is a git's lock, in use or not, or
/// unknown, and so is a folder whose `owner` is no file. It is never removed,
/// changed, followed or waited on, and no command that writes the index starts.
#[test]
fn what_the_server_did_not_put_at_the_path_of_the_lock_is_never_touched() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let lock = lock_of(&ws);
    let index = index_bytes(&ws);
    let refused = |case: &str| {
        let looked_at = ws.clone();
        assert!(without_waiting(move || is_busy(&looked_at)), "{case}");
        recover_checkout(&ws);
        assert_eq!(index_bytes(&ws), index, "{case}");
    };
    std::fs::write(&lock, "theirs").unwrap();
    refused("a file");
    assert_eq!(std::fs::read(&lock).unwrap(), b"theirs");
    std::fs::remove_file(&lock).unwrap();

    // Links: to a file, to a folder that looks as a dead server's lock does,
    // and to nothing.
    let (file, folder) = (root.join("file"), root.join("folder"));
    std::fs::write(&file, "theirs").unwrap();
    std::fs::create_dir(&folder).unwrap();
    let names = [OWNER, COPY, INDEX];
    for name in names {
        std::fs::write(folder.join(name), name).unwrap();
    }
    for target in [&file, &folder, &root.join("nothing")] {
        symlink(target, &lock).unwrap();
        refused(&format!("a link to {target:?}"));
        assert_eq!(&std::fs::read_link(&lock).unwrap(), target);
        std::fs::remove_file(&lock).unwrap();
    }
    for name in names {
        assert_eq!(std::fs::read(folder.join(name)).unwrap(), name.as_bytes());
    }
    assert!(!root.join("nothing").exists());

    make_pipe(&lock);
    refused("a pipe");
    std::fs::remove_file(&lock).unwrap();

    let owner = lock.join(OWNER);
    std::fs::create_dir(&lock).unwrap();
    symlink(&file, &owner).unwrap();
    refused("a link at `owner`");
    assert_eq!(std::fs::read(&file).unwrap(), b"theirs");
    std::fs::remove_file(&owner).unwrap();
    std::fs::create_dir(&owner).unwrap();
    refused("a folder at `owner`");
    assert!(owner.is_dir());
}

/// Somebody removes the server's lock while git runs, as `rm -rf` does. A git
/// that has written its index by then does not know that it is gone, so the
/// command fails. Whatever is at the path, a git's lock or another server's,
/// is not this command's and stays, and no index goes in past it.
#[test]
fn a_lock_that_was_removed_while_git_ran_fails_the_command() {
    for (removed, is_folder) in [
        ("rm -rf LOCK", None),
        ("rm -rf LOCK; : > LOCK", Some(false)),
        ("rm -rf LOCK; mkdir LOCK", Some(true)),
        // What git wrote is there, but under this lock no more.
        ("mv LOCK moved; : > LOCK", Some(false)),
        // Not all of the lock is gone yet, but what git wrote is.
        ("rm LOCK/index", Some(true)),
    ] {
        for end in ["exit", "kill -s KILL $$"] {
            let (_dir, root) = sandbox();
            let ws = checkout(&root, "ws");
            let index = index_bytes(&ws);
            let then = format!("git \"$@\"; {removed}; {end}");
            let then = then.replace("LOCK", ".instafy/.git/index.lock");
            let _removed = before(&root, "add", &root.join("seen"), &then);
            match ws_git(&ws).run_opts(&["add", "c.txt"], &once()) {
                // It has said itself that it failed.
                Ok(output) => assert!(end != "exit" && !output.status.success(), "{then}"),
                Err(error) => {
                    let error = format!("{error:#}");
                    assert!(error.contains("was removed while git ran"), "{error}");
                    assert_eq!(end, "exit", "{then}");
                }
            }
            let found = lock_of(&ws).symlink_metadata().ok();
            assert_eq!(found.map(|found| found.is_dir()), is_folder, "{then}");
            recover_checkout(&ws);
            assert_eq!(index_bytes(&ws), index, "{then}");
        }
    }
}

/// An `rm -rf` that comes as git starts can empty the server's lock and then
/// fail to remove it, for git's own lock is in it by then. Git takes an index
/// that is not there for an empty one, and writes one that holds next to
/// nothing. No server puts that in place. The `commit` of an apply has moved
/// the branch by then, and the apply takes that back.
#[test]
fn what_git_wrote_in_a_lock_that_was_emptied_never_goes_in() {
    let emptied = "( cd .instafy/.git/index.lock && rm owner copy index )";
    for (command, by_a_write) in [("add", true), ("add", false), ("commit", false)] {
        let (_dir, root) = sandbox();
        let ws = checkout(&root, "ws");
        let (head, held) = (ig(&ws, &["rev-parse", "HEAD"]), entries(&ws));
        {
            let _emptied = before(&root, command, &root.join("seen"), emptied);
            let failed = if command == "commit" {
                let applied = ["c.txt".to_string()];
                crate::git::commit_apply_locally(&ws, &applied, &[], "an apply").is_err()
            } else {
                ws_git(&ws).run_opts(&["add", "c.txt"], &once()).is_err()
            };
            assert!(failed, "{command}");
        }
        clear_what_is_left(&ws, by_a_write);
        assert_eq!(entries(&ws), held, "{command}");
        assert_eq!(ig(&ws, &["rev-parse", "HEAD"]), head, "{command}");
        no_lock_is_left(&ws);
    }
}

/// What git wrote is not thrown away when it cannot go in place of the index,
/// here as a folder is there by then. It waits in the server's lock, no other
/// command writes meanwhile, and the next one that can puts it in place.
#[test]
fn an_index_of_gits_that_cannot_go_in_waits_under_the_lock() {
    let (_dir, root) = sandbox();
    let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
    {
        let swap = "rm .instafy/.git/index && mkdir .instafy/.git/index";
        let _swapped = before(&root, "add", &root.join("seen"), swap);
        let error = ws_git(&ws).run(&["add", "c.txt"]).unwrap_err();
        assert!(format!("{error:#}").contains("failed to put in place"));
    }
    stays_busy(&ws);
    std::fs::remove_dir(index_of(&ws)).unwrap();
    clear_what_is_left(&ws, true);
    ig(&twin, &["add", "c.txt"]);
    assert_eq!(entries(&ws), entries(&twin));
    no_lock_is_left(&ws);
}

/// An index that is a link, or no file, is not copied, and no command of the
/// server's writes it: a link is not followed and a pipe is not waited on.
#[test]
fn an_index_that_is_no_file_is_refused() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let refused = || {
        let asked = ws.clone();
        let failed = move || IndexRun::start(&asked, &["add", "c.txt"]).is_err();
        assert!(without_waiting(failed));
        in_the_end(|| {
            recover_checkout(&ws);
            index_leftovers(&ws).is_empty()
        });
    };
    let elsewhere = root.join("elsewhere");
    std::fs::rename(index_of(&ws), &elsewhere).unwrap();
    symlink(&elsewhere, index_of(&ws)).unwrap();
    refused();
    std::fs::remove_file(index_of(&ws)).unwrap();
    make_pipe(&index_of(&ws));
    refused();
}

/// Where there is no repository, git says so itself.
#[test]
fn a_command_where_no_repository_is_runs_as_git_runs_it() {
    let (_dir, root) = sandbox();
    let output = ws_git(&root).run(&["add", "c.txt"]).unwrap();
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(said.contains("not a git repository"), "{said}");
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
    /// What is made of a lock whose git has not begun, or has written its
    /// index; and whether that index is put in place.
    type Instant = (&'static str, bool, fn(&Path));
    let instants: [Instant; 11] = [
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
    for (nth, (instant, written, leave)) in instants.into_iter().enumerate() {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        let run = take(&ws);
        if written {
            on_the_copy(&ws, &["add", "c.txt"]);
            ig(&twin, &["add", "c.txt"]);
        }
        abandon(run);
        leave(&lock_of(&ws));
        // A command that takes no lock leaves it.
        ws_git(&ws).ok(&["rev-parse", "HEAD"]).unwrap();
        assert!(lock_of(&ws).exists(), "{instant}");
        clear_what_is_left(&ws, nth % 2 == 0);
        assert_eq!(entries(&ws), entries(&twin), "{instant}");
        no_lock_is_left(&ws);
    }
}

/// What git had done to the files when it was killed goes back to what it was:
/// a file that it had written, also in part, or removed. What was there before
/// git began, and all that is not as git left it, is somebody's and stays.
#[test]
fn only_what_git_did_to_the_files_is_taken_back() {
    /// How the folder came by what it holds: before git began, or since then
    /// in the file that was there, or in a new one.
    #[derive(Clone, Copy, PartialEq)]
    enum How {
        Before,
        Within,
        Anew,
    }
    use How::{Anew, Before, Within};
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let new = "a line of others\n".repeat(1000);
    let new = new.as_str();
    let (page, edited) = (&new[..4096], format!("{new}own\n"));
    let edited = edited.as_str();
    let (old, long) = ("old\n", "a line of old\n".repeat(1000));
    let long = long.as_str();
    let crlf = "a line of other\r\n".repeat(1000);
    std::fs::write(ws.join(".gitattributes"), "*.bat text eol=crlf\n").unwrap();
    // Each path in the tree that the folder had, in the one that git was to
    // bring, and in the folder now; and whether that stays.
    let cases = [
        ("untouched", old, new, old, Before, true),
        ("whole", old, new, new, Anew, false),
        ("in-part", old, new, page, Anew, false),
        ("empty", old, new, "", Anew, false),
        ("begun", old, new, "", Anew, false),
        ("removed", old, new, "-", Anew, false),
        ("deleted", old, "-", "-", Anew, false),
        ("put-back-in-part", long, new, &long[..4096], Anew, false),
        ("added", "-", new, new, Anew, false),
        ("added-in-part", "-", new, page, Anew, false),
        ("to-come", "-", new, "-", Anew, true),
        ("edited", old, new, edited, Anew, true),
        ("shortened", old, new, &new[..100], Anew, true),
        ("added-and-edited", "-", new, edited, Anew, true),
        ("another", old, new, &long[..4096], Anew, true),
        ("edited-now", old, new, edited, Anew, true),
        ("emptied-to-write", old, new, "", Anew, true),
        ("made-to-run", old, new, new, Anew, true),
        ("link", "-> old", "-> new", "-> new", Anew, false),
        ("link-edited", "-> old", "-> new", "-> own", Anew, true),
        ("behind-a-link/file", old, new, new, Anew, true),
        ("emptied", old, new, "", Before, true),
        ("emptied-since", old, new, "", Within, true),
        ("being-written", old, new, page, Within, true),
        ("the-same-edit", old, new, new, Before, true),
        ("there-already", "-", new, new, Before, true),
        ("file-to-folder", old, "-", "-", Anew, false),
        ("file-to-folder/deep/new", "-", new, new, Anew, false),
        ("folder-to-file/old", old, "-", "-", Anew, false),
        ("folder-to-file", "-", new, new, Anew, false),
        ("in-use", old, "-", "-", Anew, true),
        ("in-use/new", "-", new, new, Anew, false),
        ("in-use/own", "-", "-", edited, Anew, true),
        // One file, on a disk that does not tell their names apart.
        ("Case.md", long, "-", "-", Anew, false),
        ("case.md", "-", new, page, Anew, false),
        // Git keeps it with other ends of lines. The part ends between two bytes of
        // such an end.
        ("run.bat", "old\r\n", &crlf, &crlf[..4096], Anew, false),
        // That the folder is gone is staged.
        ("gone/old", old, "-", "-", Before, true),
        ("gone", "-", new, new, Anew, false),
    ];
    let remove = |path: &str| {
        let _ = std::fs::remove_dir_all(ws.join(path.split('/').next().unwrap()));
        let _ = std::fs::remove_file(ws.join(path));
    };
    let write = |path: &str, content: &str| {
        std::fs::create_dir_all(ws.join(path).parent().unwrap()).unwrap();
        match content.strip_prefix("-> ") {
            Some(to) => symlink(to, ws.join(path)).unwrap(),
            None => std::fs::write(ws.join(path), content).unwrap(),
        }
    };
    let trees = [1, 2].map(|column| {
        cases.iter().for_each(|case| remove(case.0));
        for case in &cases {
            let content = [case.1, case.2][column - 1];
            if content != "-" {
                write(case.0, content);
            }
        }
        ig(&ws, &["read-tree", "--empty"]);
        ig(&ws, &["add", "-A", "--", ":!.instafy"]);
        if column == 2 {
            let module = format!("160000,{},module", "a".repeat(40));
            ig(&ws, &["update-index", "--add", "--cacheinfo", &module]);
        }
        ig(&ws, &["write-tree"])
    });
    ig(&ws, &["read-tree", &trees[0]]);
    ig(&ws, &["update-index", "--force-remove", "gone/old"]);
    cases.iter().for_each(|case| remove(case.0));
    // Git went by the attributes in the tree, not by these.
    let rules = "*.bat text eol=crlf\nadded text eol=crlf\n";
    std::fs::write(ws.join(".gitattributes"), rules).unwrap();
    for (path, before, _, found, how, _) in cases {
        let there = if how == Before { found } else { before };
        if there != "-" {
            write(path, there);
        }
    }
    // The clock by which a file system dates its files can go in ticks.
    let tick = || std::thread::sleep(Duration::from_millis(30));
    tick();
    let run = take(&ws);
    assert!(run.moves(Some(&trees[0]), &trees[1], None).unwrap());
    for case in cases.iter().filter(|case| case.4 == Anew) {
        remove(case.0);
    }
    // Somebody put a link there meanwhile.
    std::fs::create_dir(ws.join("elsewhere")).unwrap();
    symlink("elsewhere", ws.join("behind-a-link")).unwrap();
    for (path, _, _, found, how, _) in cases {
        if how != Before && found != "-" {
            write(path, found);
        }
    }
    // Linux dates a file anew before it takes the first bytes.
    let begun = File::options().write(true).open(ws.join("begun")).unwrap();
    let made = begun.metadata().unwrap().modified().unwrap();
    begun.set_modified(made + Duration::from_millis(5)).unwrap();
    // Somebody types into this one when the server has just read it.
    write("edited-now", new);
    tick();
    write("emptied-to-write", new);
    write("emptied-to-write", "");
    let runs = std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(ws.join("made-to-run"), runs).unwrap();
    let typed = edited.to_string();
    let _typed = change_while_copying(move |file| {
        if file.ends_with("edited-now") {
            std::fs::write(file, &typed).unwrap();
        }
    });
    // What git makes of a submodule.
    std::fs::create_dir(ws.join("module")).unwrap();
    abandon(run);
    clear_what_is_left(&ws, false);
    for (path, before, _, found, _, stays) in cases {
        let expected = if stays { found } else { before };
        let at = ws.join(path);
        let named = std::fs::read_dir(at.parent().unwrap())
            .is_ok_and(|mut entries| entries.any(|entry| entry.unwrap().path() == at));
        let link = std::fs::read_link(&at).map(|to| format!("-> {}", to.display()));
        let now = link.or_else(|_| std::fs::read_to_string(at));
        let now = now.ok().filter(|_| named);
        let now = now.unwrap_or("-".to_string());
        assert!(now == expected, "{path}: {:?}", &now[..now.len().min(40)]);
    }
    // The folder of git's own files may not take every name.
    assert!(!is_or_begins(&ws.join("untouched"), &ws.join("to-come")).unwrap());
}

/// A server that dies while it moves the checkout, or makes the first one,
/// leaves nothing of that, or all of it once git had written its index: at
/// whatever instant it died. Nothing of it stays either when somebody has
/// committed meanwhile, but all of it when the agent has made a branch there.
#[test]
fn a_move_that_a_server_died_in_ends_or_is_taken_back() {
    fn git_ends(ws: &Path, from: &str, to: &str) {
        let note = std::fs::read_to_string(lock_of(ws).join(MOVE)).unwrap();
        match note.split(' ').nth(2) {
            Some(_) => on_the_copy(ws, &["checkout", "-q", "next"]),
            None => on_the_copy(ws, &["read-tree", "-m", "-u", from, to]),
        }
    }
    fn index_goes_in(ws: &Path) {
        std::fs::rename(lock_of(ws).join(INDEX), index_of(ws)).unwrap();
    }
    fn branch_follows(ws: &Path, to: &str) {
        ig(ws, &["update-ref", "HEAD", to]);
    }
    fn git_is_killed(ws: &Path, from: &str, to: &str) {
        git_ends(ws, from, to);
        ig(ws, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    }
    fn commit_meanwhile(ws: &Path, from: &str) {
        let commit = ["commit-tree", "-m", "meanwhile"];
        let parent = ["-p", "HEAD"];
        let first = ig(ws, &["for-each-ref", "refs/heads/main"]).is_empty();
        let parent = if first { &[][..] } else { &parent[..] };
        let tree = ig(ws, &["rev-parse", &format!("{from}^{{tree}}")]);
        let made = ig(ws, &[&commit[..], parent, &[tree.as_str()]].concat());
        ig(ws, &["update-ref", "HEAD", &made]);
    }
    /// The folder of a checkout, `from` and `to`; and whether that is a move.
    type Instant = (&'static str, bool, fn(&Path, &str, &str));
    let instants: [Instant; 8] = [
        ("git has not begun", false, |_, _, _| {}),
        ("git has ended", true, git_ends),
        ("its index went in", true, |ws, from, to| {
            git_ends(ws, from, to);
            index_goes_in(ws);
        }),
        ("the branch has moved", true, |ws, from, to| {
            git_ends(ws, from, to);
            index_goes_in(ws);
            branch_follows(ws, to);
        }),
        ("the note is gone", true, |ws, from, to| {
            git_ends(ws, from, to);
            index_goes_in(ws);
            branch_follows(ws, to);
            std::fs::remove_file(lock_of(ws).join(MOVE)).unwrap();
        }),
        ("somebody committed", false, |ws, from, to| {
            git_ends(ws, from, to);
            commit_meanwhile(ws, from);
        }),
        ("and git's index is in", false, |ws, from, to| {
            git_ends(ws, from, to);
            commit_meanwhile(ws, from);
            index_goes_in(ws);
        }),
        ("and the old index is back", false, |ws, from, to| {
            git_ends(ws, from, to);
            commit_meanwhile(ws, from);
            std::fs::remove_file(lock_of(ws).join(INDEX)).unwrap();
            let copy = lock_of(ws).join(COPY);
            if std::fs::metadata(&copy).unwrap().len() > 0 {
                std::fs::rename(copy, index_of(ws)).unwrap();
            }
        }),
    ];
    // One that takes no lock on the index.
    const GO_ON: &[&str] = &["checkout", "-b", "topic"];
    let more: [Instant; 3] = [
        ("the agent has gone on", true, |ws, from, to| {
            git_ends(ws, from, to);
            ig(ws, GO_ON);
        }),
        ("git is killed before it goes there", false, git_is_killed),
        ("and its index went in", false, |ws, from, to| {
            git_is_killed(ws, from, to);
            index_goes_in(ws);
        }),
    ];
    // A move, a first checkout, and both of a git that goes to another branch,
    // last of all.
    let next = Some("next");
    for (first, onto, instants) in [
        (false, None, &instants[..]),
        (true, None, &instants),
        (false, next, &instants[..5]),
        (false, next, &more),
        (true, next, &instants[..5]),
        (true, next, &more),
    ] {
        for &(instant, moved, leave) in instants {
            let (_dir, root) = sandbox();
            let [ws, twin] = ["ws", "twin"].map(|name| {
                let ws = two_versions(&root, name, &[]);
                if first {
                    // As a checkout is before its first one: no commit on the
                    // branch, no index, and no files but somebody's own.
                    ig(&ws, &["update-ref", "-d", "HEAD"]);
                    std::fs::remove_file(index_of(&ws)).unwrap();
                    for path in ["a.txt", "b.txt", "c.txt", "dir/d.txt"] {
                        std::fs::remove_file(ws.join(path)).unwrap();
                    }
                }
                ws
            });
            let to = ig(&ws, &["rev-parse", "next"]);
            let commit = (!first).then(|| ig(&ws, &["rev-parse", "HEAD"]));
            let from = commit.clone().unwrap_or(ws_git(&ws).empty_tree().unwrap());
            if moved {
                let plain: &[&str] = match (first, onto) {
                    (_, Some(_)) => &["checkout", "-q", "next"],
                    (true, _) => &["checkout", "-q", "-B", "main", "next"],
                    (false, _) => &["reset", "-q", "--keep", "next"],
                };
                ig(&twin, plain);
                if instant == "the agent has gone on" {
                    ig(&twin, GO_ON);
                }
            } else if first && onto.is_none() && instant != "git has not begun" {
                commit_meanwhile(&twin, &from);
            }
            let run = take(&ws);
            assert!(run.moves(commit.as_deref(), &to, onto).unwrap());
            leave(&ws, &from, &to);
            abandon(run);
            // A git that is killed does not say where the checkout is.
            for killed in ["", "rev-parse"] {
                let kill = format!("case \"$*\" in *'{killed}'*) kill -s KILL $$;; esac");
                let _killed = GitWrapper::install(&root, &kill);
                recover_checkout(&ws);
            }
            clear_what_is_left(&ws, false);
            let now = |ws: &Path| match ig(ws, &["for-each-ref", "refs/heads/main"]).is_empty() {
                true => entries(ws) + &ig(ws, &["status", "-s", "-b", "--", ":!.instafy"]),
                false => state(ws),
            };
            let case = format!("{instant}, first: {first}, onto: {onto:?}");
            assert_eq!(now(&ws), now(&twin), "{case}");
            let head = ig(
                &ws,
                &["for-each-ref", "--format=%(objectname)", "refs/heads/main"],
            );
            assert_eq!(head == to, moved && onto.is_none(), "{case}");
            no_lock_is_left(&ws);
        }
    }
    // Where two branches are at one commit, the name says which one it is.
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let head = ig(&ws, &["rev-parse", "HEAD"]);
    let gone = |branch| ws_git(&ws).has_gone(branch, Some(&head), &head).unwrap();
    assert_eq!([gone("main"), gone("next")], [true, false]);
    let _killed = GitWrapper::install(&root, "kill -s KILL $$");
    ws_git(&ws).on_branch("main").unwrap_err();
}

/// A note that is not whole, or that somebody else made, is no word to git.
#[test]
fn a_note_that_names_no_two_commits_is_let_be() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let leak = root.join("leak");
    let option = format!("--output={} HEAD", leak.display());
    for note in ["", "0123", "0123 01", &option, "a link"] {
        abandon(take(&ws));
        let at = lock_of(&ws).join(MOVE);
        match note {
            "a link" => std::os::unix::fs::symlink(ws.join("c.txt"), at).unwrap(),
            _ => std::fs::write(at, note).unwrap(),
        }
        clear_what_is_left(&ws, false);
        assert!(!leak.exists());
    }
}

/// A checkout that has no index yet: there is nothing to copy, and the index
/// that git writes goes in, also from the lock of a server that died.
#[test]
fn a_checkout_with_no_index_gets_the_one_git_writes() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    std::fs::remove_file(index_of(&ws)).unwrap();
    // A git that writes none, and a server that died before its git wrote
    // anything, leave no index.
    assert!(!take(&ws).settle(ExitStatus::default()).unwrap());
    abandon(take(&ws));
    clear_what_is_left(&ws, false);
    assert!(!index_of(&ws).exists());
    // One that died after its git wrote the first index leaves that one.
    let run = take(&ws);
    on_the_copy(&ws, &["add", "c.txt"]);
    abandon(run);
    clear_what_is_left(&ws, false);
    assert!(entries(&ws).ends_with("\tc.txt"), "{}", entries(&ws));
    std::fs::remove_file(index_of(&ws)).unwrap();
    // And a command of a server that lives writes the first index.
    ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
    assert!(entries(&ws).ends_with("\tc.txt"), "{}", entries(&ws));
    no_lock_is_left(&ws);
}

/// The git that a lock was taken for keeps it in use as long as it runs, also
/// when the server is gone, or has dropped the lock and not settled it. The
/// next command then puts in place what that git wrote. No other program that
/// the server started meanwhile keeps the lock in use.
#[test]
fn a_lock_is_in_use_as_long_as_its_git_runs() {
    for leave in [abandon, drop::<IndexRun> as fn(IndexRun)] {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        let add = "echo started; read line
            exec git --git-dir .instafy/.git --work-tree . add c.txt";
        let mut git = Command::new("sh");
        for key in crate::git::REPOSITORY_ENV {
            git.env_remove(key);
        }
        git.args(["-c", add]).current_dir(&ws);
        git.stdin(Stdio::piped()).stdout(Stdio::piped());
        let start = crate::git::start_on_index(&ws, &["add", "c.txt"], &mut git);
        let Start::Run(run) = start.unwrap() else {
            panic!("the index is in use");
        };
        let mut git = git.spawn().unwrap();
        let mut line = String::new();
        let mut said = BufReader::new(git.stdout.take().unwrap());
        said.read_line(&mut line).unwrap();
        assert_eq!(line, "started\n");
        let mut other = Command::new("sh");
        other.args(["-c", "read line"]).stdin(Stdio::piped());
        let mut other = other.spawn().unwrap();

        leave(run);
        stays_busy(&ws);
        drop(git.stdin.take());
        assert!(git.wait().unwrap().success());
        clear_what_is_left(&ws, true);
        ig(&twin, &["add", "c.txt"]);
        assert_eq!(entries(&ws), entries(&twin));
        no_lock_is_left(&ws);
        assert!(other.try_wait().unwrap().is_none());
        drop(other.stdin.take());
        other.wait().unwrap();
    }
}

/// A lock that is dropped and not settled, as when git cannot be started, goes
/// at once when nothing runs under it.
#[test]
fn a_lock_that_is_not_settled_goes_at_once() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    // Not when a child of another test has the lock's descriptor for a moment
    // ([`in_the_end`]): so more than one try.
    let gone_at_once = (0..200).any(|_| {
        drop(take(&ws));
        let gone = !lock_of(&ws).exists();
        clear_what_is_left(&ws, false);
        gone
    });
    assert!(gone_at_once);
}

/// The note goes first of what is in the lock: without the rest it would say
/// that nothing was moved. `owner` goes last, or another server would be at
/// work in the folder by the time the rest goes.
#[test]
fn what_is_in_a_lock_goes_between_the_note_and_owner() {
    let (_dir, root) = sandbox();
    let ws = two_versions(&root, "ws", &[]);
    let [from, to] = ["HEAD", "next"].map(|commit| ig(&ws, &["rev-parse", commit]));
    let run = take(&ws);
    assert!(run.moves(Some(&from), &to, None).unwrap());
    on_the_copy(&ws, &["read-tree", "-m", "-u", &from, &to]);
    // Nobody can remove this as a file: there the removal ends.
    std::fs::create_dir(lock_of(&ws).join(LOCK)).unwrap();
    assert!(run.end(ExitStatus::default()).unwrap());
    assert!(!lock_of(&ws).join(MOVE).exists());
    assert!(lock_of(&ws).join(OWNER).exists());
}

/// On NFS an exclusive `flock` is granted only on a file that is open for
/// writing, so that is how the server opens an `owner` that it finds. It
/// writes nothing into that one, which may be another file's second name.
#[test]
fn an_owner_that_was_there_is_opened_for_writing_and_stays_as_it_is() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    std::fs::create_dir(lock_of(&ws)).unwrap();
    std::fs::write(lock_of(&ws).join(OWNER), "theirs").unwrap();
    let run = take(&ws);
    let how = rfs::fcntl_getfl(&run.0.as_ref().unwrap().held.owner).unwrap();
    assert!(how.contains(OFlags::RDWR), "{how:?}");
    let owner = std::fs::read(lock_of(&ws).join(OWNER)).unwrap();
    assert_eq!(owner, b"theirs");
}

/// A server that has opened the lock of one that is gone, and gets its `flock`
/// only when another server has the lock: in a new folder, or with an `owner`
/// of its own in the same one. The `flock` is that of a file which nobody
/// uses any more. The server looks again, and finds the index in use.
#[test]
fn a_lock_that_another_server_took_meanwhile_is_not_taken_again() {
    for replaced in [LOCK, OWNER] {
        let (_dir, root) = sandbox();
        let ws = checkout(&root, "ws");
        let index = index_bytes(&ws);
        std::fs::create_dir(lock_of(&ws)).unwrap();
        std::fs::write(lock_of(&ws).join(OWNER), "").unwrap();
        let others = Rc::new(RefCell::new(None));
        let _meanwhile = file_system({
            let (ws, others) = (ws.clone(), Rc::clone(&others));
            move || {
                if others.borrow().is_none() {
                    match replaced {
                        LOCK => std::fs::rename(lock_of(&ws), root.join("moved")).unwrap(),
                        _ => std::fs::remove_file(lock_of(&ws).join(OWNER)).unwrap(),
                    }
                    *others.borrow_mut() = Some(take(&ws));
                }
                Ok(())
            }
        });
        assert!(is_busy(&ws), "{replaced}");
        let other = others.borrow_mut().take().unwrap();
        let copy = std::fs::read(lock_of(&ws).join(INDEX)).unwrap();
        assert_eq!(copy, index, "{replaced}");
        assert!(!other.settle(ExitStatus::default()).unwrap(), "{replaced}");
        no_lock_is_left(&ws);
    }
}

/// A lock that goes away once the server has opened it: the server takes a
/// new one. When that happens each time, it gives up in the end, and says
/// that the index is in use.
#[test]
fn a_lock_that_goes_away_is_taken_anew_a_few_times() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    for (mut goes, busy) in [(1, false), (usize::MAX, true)] {
        let lock = lock_of(&ws);
        let _goes = file_system(move || {
            if goes > 0 {
                goes -= 1;
                std::fs::remove_dir_all(&lock).unwrap();
            }
            Ok(())
        });
        assert_eq!(is_busy(&ws), busy);
    }
}

/// Where the file system has no `flock`, a lock that was left behind could
/// never be told from one in use, and where it gives a file no second name,
/// the copy not from what git writes. A command that writes the index then runs
/// as git runs it, on the index itself, and the server's own lock is gone
/// before git starts. A lock that another process holds, or a folder that this
/// command did not make, still says that the index is in use, and stays.
#[test]
fn where_the_file_system_cannot_do_it_a_write_runs_as_git_runs_it() {
    for (nth, errno) in [Errno::NOLCK, Errno::PERM].into_iter().enumerate() {
        let (_dir, root) = sandbox();
        let (ws, twin) = (checkout(&root, "ws"), checkout(&root, "twin"));
        // The `flock` is asked for first, and then the second name.
        let mut asked = 0..;
        let _cannot = file_system(move || match asked.next() == Some(nth) {
            true => Err(errno),
            false => Ok(()),
        });
        let seen = root.join("seen");
        let locked = format!("ls -d .instafy/.git/index.lock >> '{}'", seen.display());
        let noting = before(&root, "add", &seen, &locked);
        ws_git(&ws).ok(&["add", "c.txt"]).unwrap();
        drop(noting);
        // It was given no index of its own, and found no lock.
        assert_eq!(std::fs::read_to_string(&seen).unwrap(), "\n");
        ig(&twin, &["add", "c.txt"]);
        assert_eq!(entries(&ws), entries(&twin));
        no_lock_is_left(&ws);
    }

    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let _none = file_system(|| Err(Errno::NOLCK));
    std::fs::create_dir(lock_of(&ws)).unwrap();
    assert!(is_busy(&ws));
    // The folder stays as it was, with nothing of the server's in it.
    assert_eq!(std::fs::read_dir(lock_of(&ws)).unwrap().count(), 0);
    let owner = lock_of(&ws).join(OWNER);
    std::fs::write(&owner, "theirs").unwrap();
    assert!(is_busy(&ws));
    assert_eq!(std::fs::read(&owner).unwrap(), b"theirs");
}

/// The checkout moves there all the same, as `reset --keep` moves it.
#[test]
fn where_the_file_system_cannot_do_it_the_checkout_still_moves() {
    let (_dir, root) = sandbox();
    let [ws, twin] = ["ws", "twin"].map(|name| {
        let ws = two_versions(&root, name, &[]);
        ig(&ws, &["add", "a.txt"]);
        ws
    });
    let _none = file_system(|| Err(Errno::NOLCK));
    let [from, to] = ["main", "next"].map(|name| ig(&ws, &["rev-parse", name]));
    ws_git(&ws).move_branch(Some(&from), &to, true).unwrap();
    ig(&twin, &["reset", "-q", "--keep", "next"]);
    assert_eq!(state(&ws), state(&twin));
    no_lock_is_left(&ws);
}

/// Many that take the lock at once never hold it together, and each gets its
/// turns. For the system, two that opened `owner` each are as two processes.
#[test]
fn takers_never_hold_the_lock_together() {
    let (_dir, root) = sandbox();
    let ws = checkout(&root, "ws");
    let (count, holder) = (root.join("count"), root.join("holder"));
    std::fs::write(&count, "0").unwrap();
    std::thread::scope(|scope| {
        for _ in 0..6 {
            scope.spawn(|| {
                for _ in 0..25 {
                    let mut run = None;
                    in_the_end(|| {
                        run = try_take(&ws);
                        run.is_some()
                    });
                    std::fs::File::create_new(&holder).expect("two hold the lock");
                    let held = std::fs::read_to_string(&count).unwrap();
                    let held: usize = held.parse().unwrap();
                    std::fs::write(&count, (held + 1).to_string()).unwrap();
                    std::fs::remove_file(&holder).unwrap();
                    run.unwrap().settle(ExitStatus::default()).unwrap();
                }
            });
        }
    });
    assert_eq!(std::fs::read_to_string(&count).unwrap(), "150");
    no_lock_is_left(&ws);
}

/// A checkout with `main` and, one commit ahead of it, `next`, and with edits
/// that no commit holds. The index is of the same size at both.
fn two_versions(root: &Path, name: &str, prepare: &[&str]) -> PathBuf {
    let ws = checkout(root, name);
    std::fs::create_dir_all(ws.join("dir")).unwrap();
    std::fs::write(ws.join("b.txt"), "b\n").unwrap();
    std::fs::write(ws.join("dir/d.txt"), "d\n").unwrap();
    ig(&ws, &["add", "b.txt", "c.txt", "dir/d.txt"]);
    ig(&ws, &["commit", "-q", "-m", "two"]);
    std::fs::write(ws.join("b.txt"), "b, next\n").unwrap();
    ig(&ws, &["mv", "dir/d.txt", "dir/e.txt"]);
    ig(&ws, &["commit", "-q", "-a", "-m", "next"]);
    ig(&ws, &["branch", "next"]);
    ig(&ws, &["reset", "-q", "--hard", "HEAD~1"]);
    if !prepare.is_empty() {
        ig(&ws, prepare);
    }
    std::fs::write(ws.join("a.txt"), "a, edited\n").unwrap();
    std::fs::write(ws.join("new.txt"), "new\n").unwrap();
    ws
}

/// What a command left in a checkout: the index, the branch and its tree, and
/// the files.
fn state(ws: &Path) -> String {
    let names = [
        "a.txt",
        "b.txt",
        "c.txt",
        "dir/d.txt",
        "dir/e.txt",
        "new.txt",
    ];
    let files = names.map(|name| std::fs::read_to_string(ws.join(name)).ok());
    let status = ig(
        ws,
        &[
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--",
            ":!.instafy",
        ],
    );
    let head = ig(ws, &["rev-parse", "--symbolic-full-name", "HEAD"]);
    let tree = ig(ws, &["rev-parse", "HEAD^{tree}"]);
    format!("{}\n{head} {tree}\n{status}\n{files:?}", entries(ws))
}

/// The local commit of an apply puts the index back as it found it. What the
/// git of a server that died wrote of the index goes in place before that, or
/// the commit would undo it: here a move of the branch, whose files would be
/// staged to go back. While a move is not done there is no such commit.
#[test]
fn a_local_commit_keeps_what_the_git_of_a_dead_server_did() {
    let (_dir, root) = sandbox();
    let ws = two_versions(&root, "ws", &[]);
    let twin = two_versions(&root, "twin", &[]);
    let forward = ["checkout", "-q", "-B", "main", "next"];
    let run = take(&ws);
    on_the_copy(&ws, &forward);
    abandon(run);
    // A child that another test starts can keep the lock in use for a moment.
    let owner = File::open(lock_of(&ws).join(OWNER)).unwrap();
    rfs::flock(&owner, FlockOperation::LockExclusive).unwrap();
    rfs::flock(&owner, FlockOperation::Unlock).unwrap();
    ig(&twin, &forward);

    for repository in [&ws, &twin] {
        std::fs::write(repository.join("new.txt"), "applied\n").unwrap();
        let applied = ["new.txt".to_string()];
        let made = crate::git::commit_apply_locally(repository, &applied, &[], "an apply");
        assert!(made.unwrap().is_some());
    }
    assert_eq!(state(&ws), state(&twin));
    no_lock_is_left(&ws);

    let moving = take(&ws);
    moving.moves(None, &"0".repeat(40), None).unwrap();
    let error = crate::git::commit_apply_locally(&ws, &[], &[], "an apply").unwrap_err();
    assert!(error.to_string().contains("on its way"), "{error}");
}

/// The commands with which the server writes a checkout's index leave, on a
/// copy and under its own lock, what git leaves on the index itself: in the
/// index, on the branch and in the folder, also where the index is split or
/// of another version, and where git refuses.
#[test]
fn writers_on_a_copy_leave_what_git_leaves_on_the_index_itself() {
    let refused = "read-tree -m -u HEAD next";
    for prepare in [
        &[][..],
        &["update-index", "--split-index", "--untracked-cache"],
        &["update-index", "--index-version", "4"],
    ] {
        let (_dir, root) = sandbox();
        let ws = two_versions(&root, "ws", prepare);
        let twin = two_versions(&root, "twin", prepare);
        assert_eq!(state(&ws), state(&twin), "{prepare:?}");
        let saved = format!("100644 {}\tc.txt\0", ig(&ws, &["rev-parse", "main:c.txt"]));
        let given = root.join("given");
        let _noting = GitWrapper::install(
            &root,
            &format!("echo \"$GIT_INDEX_FILE\" >> '{}'", given.display()),
        );
        // `BY-NAME` stands for the paths that git reads from its input.
        for (command, stdin) in [
            ("checkout -q -B work main~1", ""),
            ("read-tree -m -u HEAD main", ""),
            ("add --force BY-NAME", "a.txt\0new.txt\0"),
            ("reset -q BY-NAME", "new.txt\0"),
            ("rm --cached -r --ignore-unmatch BY-NAME", "c.txt\0"),
            ("update-index -z --index-info", &saved),
            ("commit --no-gpg-sign --file=-", "three\n"),
            ("update-index -q --refresh", ""),
            // Refused: `b.txt` is edited by then, and `next` changes it.
            (refused, ""),
            ("restore --source=next --worktree BY-NAME", "b.txt\0"),
            ("checkout HEAD BY-NAME", "b.txt\0"),
            ("read-tree --reset HEAD", ""),
            ("read-tree -m -u work next", ""),
            ("write-tree", ""),
        ] {
            let case = format!("{prepare:?}, {command}");
            if command == refused {
                for repository in [&ws, &twin] {
                    std::fs::write(repository.join("b.txt"), "b, edited\n").unwrap();
                }
            }
            let by_name = "--pathspec-from-file=- --pathspec-file-nul";
            let command = command.replace("BY-NAME", by_name);
            let args: Vec<&str> = command.split(' ').collect();
            let opts = RunOpts {
                stdin: Some(stdin.as_bytes()),
                literal_pathspecs: true,
                ..RunOpts::default()
            };
            let ours = ws_git(&ws).run_opts(&args, &opts).unwrap();
            // Each of them was given a copy, and none the index itself.
            let index = std::fs::read_to_string(&given).unwrap();
            let index = index.lines().last().unwrap();
            assert!(index.ends_with("/index.lock/index"), "{case}: {index}");
            let checkout = ["--git-dir", ".instafy/.git", "--work-tree", "."];
            let plain = [&checkout, &args[..]].concat();
            let gits = git_output(&twin, &plain, Some(stdin.as_bytes()));
            assert_eq!(ours.status.code(), gits.status.code(), "{case}: {ours:?}");
            if command == "write-tree" {
                assert_eq!(ours.stdout, gits.stdout, "{case}");
            }
            assert_eq!(ours.status.success(), command != refused, "{case}");
            assert_eq!(state(&ws), state(&twin), "{case}");
            no_lock_is_left(&ws);
        }
        let next = ig(&ws, &["rev-parse", "next^{tree}"]);
        assert_eq!(ig(&ws, &["write-tree"]), next, "{prepare:?}");
    }
}
