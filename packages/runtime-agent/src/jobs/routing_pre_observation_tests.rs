//! What a routing pre-observation accepts and refuses in real folders, what the accepted commands
//! leave behind, and how a command is stopped.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::time::SystemTime;

use serde_json::json;
use tempfile::TempDir;

use super::super::tests::test_lease_job;
use super::super::{
    routing_pre_observation_commands_for_workspace as commands_for,
    run_agent_routing_pre_observation, run_single_agent_routing_pre_observation_command as observe,
};
use super::*;

/// Accepted in a folder with a repository in `.git`, and with `instafy` before `git` in one that has
/// it in `.instafy/.git`.
const ACCEPTED: &[&str] = &[
    "git status",
    "git status --short",
    "git status --short --branch",
    "git status -sb",
    "git status --porcelain=v2 -uall -- src",
    "git diff",
    "git diff --stat",
    "git diff --cached",
    "git diff HEAD~1 -- src",
    "git diff main..topic --name-status --no-renames",
    "git log --oneline -5",
    "git log -p -1",
    "git log --oneline -n 10",
    "git log --format=\"%h %s\" -3",
    "git log --since=\"2 days ago\" --oneline",
    "git log --pretty=tformat:'%H %an, %aI:%d%n100%% %s' --date=iso --max-count=2",
    "git log --format=reference --author='Ada L' --grep=second @{u}..HEAD",
    "git log --format= --name-only -- README.md",
    "git log --after=2001-01-01 --before=2099-01-01 --until=2099-01-01 --oneline",
    "git show --stat HEAD",
    "git show HEAD:README.md",
    "git show HEAD^ --no-patch --format=fuller",
    "git branch",
    "git branch -a",
    "git branch -vv",
    "git branch --show-current",
    "git remote",
    "git remote -v",
    "git remote get-url origin",
    "git rev-parse HEAD",
    "git rev-parse --abbrev-ref HEAD",
    "git rev-parse --short HEAD",
    "git rev-parse --short=12 --verify HEAD~1",
    "git rev-parse --abbrev-ref --symbolic-full-name @{u}",
    "git ls-files",
    "git ls-files src",
    "git ls-files -o --exclude-standard",
    "git ls-files -s -- '*.rs' .",
    "bash -lc 'git status --short --branch'",
    "sh -lc \"git log --oneline -n 3\"",
    "ls",
    "ls -la",
    "ls -la src",
    "ls -1 -- src/ ./README.md",
    "pwd",
    "find . -type f | wc -l",
    "find . -type f -not -path './node_modules/*' | wc -l",
    "bash -lc 'find ./src -type d | wc -l'",
    "find . -type f | wc -l && find . -type d | wc -l",
    "pwd && git status --short && ls -la src",
];

/// Refused, and accepted for as long as the check read only the word after `git` and nothing that
/// stood after `ls`.
const REFUSED: &[&str] = &[
    // They write a file.
    "git diff --output=out.txt",
    "git diff --output out.txt",
    "git diff --outp=out.txt",
    "git log -p --output=out.txt",
    "git show HEAD --output=../out.txt",
    // They change branches or remotes, or ask a server.
    "git branch made",
    "git branch -v made",
    "git branch -- made",
    "git branch -D topic",
    "git branch -rd origin/main",
    "git branch -m topic other",
    "git branch --edit-description",
    "git branch --set-upstream-to=origin/main",
    "git remote add other https://git.example.invalid/other.git",
    "git remote remove origin",
    "git remote rename origin other",
    "git remote set-url origin https://git.example.invalid/other.git",
    "git remote show origin",
    "git remote prune origin",
    "git remote update",
    "git remote -v update",
    // They read outside the folder, or tell whether a file is there.
    "git diff --no-index README.md new.txt",
    "git diff README.md ../beside.txt",
    "git diff /etc/hosts README.md",
    "git diff -O/etc/hosts",
    "git log -O/etc/hosts",
    "git log -- ../beside.txt",
    "git log -- src/../../beside.txt",
    "git show HEAD:/etc/hosts",
    "git show HEAD:../beside.txt",
    "git show 'HEAD@{2020-01-01 00:00:00}:/etc/hosts'",
    "git show 'HEAD:src\\..\\..\\beside.txt'",
    "git show 'HEAD:.. '",
    "git ls-files --exclude-from=/etc/hosts",
    "git ls-files -X/etc/hosts",
    "git ls-files ..",
    "git status ~/notes",
    "git rev-parse --resolve-git-dir /etc",
    "git rev-parse --show-superproject-working-tree",
    "ls /",
    "ls -la /etc",
    "ls ..",
    "ls src/../..",
    "ls -- ..",
    "ls ...",
    "ls '.. /beside'",
    "ls '\\etc'",
    "ls ~",
    // They look behind a tracked folder that has become a link, or tell what a link leads to.
    "git ls-files --deleted",
    "git ls-files -d",
    "git ls-files --modified",
    "git ls-files -m",
    "git ls-files --cached --ignored --exclude-standard",
    "git ls-files -ci --exclude-standard",
    "ls -F",
    "ls -lF",
    // They start another program, or git once more.
    "git log --show-signature",
    "git log --format=%G?",
    "git log --pretty=format:'%h %GK'",
    "git log --format='%(describe)'",
    "git log -p --ext-diff",
    "git show --textconv",
    "git diff --submodule=log",
    "git log --alternate-refs",
    // Formats that are not on the list; git looks the first one up in its configuration.
    "git log --format=mine",
    "git log --pretty=email",
    "git log --pretty",
    "git log --format=%",
    "git log --format=%a",
    "git log --format=%aN",
    "git log --format='%C(auto)%h'",
    "git log --format='tformat:%h\t%s'",
    "git log --date=format:%s",
    // Options that are shortened, not on the list or without the value they need.
    "git status --shor",
    "git status --short=yes",
    "git status -sz",
    "git status -u=no",
    "git diff --cach",
    "git diff --stat=200",
    "git log --branches=topic",
    "git log --stdin",
    "git log -L1,1:README.md",
    "git log -n",
    "git log -n many",
    "git log -n -- 5",
    "git log -1234567",
    "git log --max-count 5",
    "git log --since yesterday",
    "git log --since=",
    "git log --since='1 day @{now}'",
    "git log --author=",
    "git log --grep='a\tb'",
    "git branch --list 'to*'",
    "git branch -vc",
    "git remote --verb",
    "git remote get-url",
    "git remote get-url --push origin",
    "git remote get-url ../origin",
    "git remote get-url origin other",
    "git rev-parse --short=x HEAD",
    "git ls-files --recurse-submodules",
    "ls -R",
    "ls -laL",
    "ls --all",
    "ls -",
    "ls 'a\tb'",
    // Words that are options, or that git does not read as a path from the folder.
    "git diff -- --cached",
    "git log -- README.md -- src",
    "ls -- -R",
    "git show :README.md",
    "git log :/first",
    "git log -- ':(top)src'",
    "git diff -- ':!src'",
    // A chain is as good as its worst command, and holds three at most.
    "git status && git branch made",
    "bash -lc 'git branch made'",
    "sh -lc \"ls ..\"",
    "pwd && ls && git status && git diff --stat",
];

/// Refused, and not accepted before either.
const REFUSED_BEFORE: &[&str] = &[
    "git",
    "git -C src status",
    "git -c core.pager=cat log",
    "git --git-dir=.git status",
    "git fetch",
    "git push",
    "git config --list",
    "git commit -m made",
    "git status > out.txt",
    "git status; pwd",
    "git log $(pwd)",
    "git log 'first",
    "git status && rm -rf src",
    "ls | wc -l",
    "pwd src",
    "cat README.md",
    "find .. -type f | wc -l",
    "find . -type f -delete | wc -l",
    "find . -type f",
];

/// Keeps out the git configuration of the machine and of the person who runs the tests.
const NO_OTHER_CONFIG: [(&str, &str); 3] = [
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("XDG_CONFIG_HOME", "/dev/null"),
];

/// Prepares a test, and leaves nothing running behind it.
fn git(dir: &Path, arguments: &str) {
    let output = crate::git_env::git_command()
        .current_dir(dir)
        .envs(NO_OTHER_CONFIG)
        .args(["-c", "user.name=Ada L", "-c", "user.email=ada@localhost"])
        .args(["-c", "maintenance.auto=false", "-c", "gc.auto=0"])
        .args(arguments.split(' '))
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "git {arguments}: {said}");
}

/// A folder whose repository holds two commits, a second branch and a remote, and which has a file
/// in every state. The index is out of date for one that did not change.
fn space(repository: &str) -> TempDir {
    let space = tempfile::tempdir().unwrap();
    let dir = space.path();
    let git = |arguments: &str| git(dir, arguments);
    let write = |path: &str, text: &str| fs::write(dir.join(path), text).unwrap();

    git("init -q -b main");
    fs::create_dir(dir.join("src")).unwrap();
    write("src/a.rs", "// a\n");
    write("README.md", "hello\n");
    write(".gitignore", "*.log\n");
    git("add .");
    git("commit -q -m first");
    git("branch topic");
    write("README.md", "hello again\n");
    git("commit -q -a -m second");
    git("remote add origin https://git.example.invalid/space.git");
    git("update-ref refs/remotes/origin/main HEAD~1");
    git("branch --set-upstream-to=origin/main");
    write("src/b.rs", "// staged\n");
    git("add src/b.rs");
    write("README.md", "changed\n");
    write("new.txt", "untracked\n");
    write("debug.log", "ignored\n");
    let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    let unchanged = fs::File::options().write(true).open(dir.join("src/a.rs"));
    unchanged.unwrap().set_modified(long_ago).unwrap();
    if repository != ".git" {
        fs::create_dir(dir.join(".instafy")).unwrap();
        fs::rename(dir.join(".git"), dir.join(repository)).unwrap();
    }
    space
}

/// Runs an accepted line with what the runtime would run, and checks that it leaves every file as
/// it was: the folder's, the repository's and, unless it is `git diff`, the index.
async fn run(dir: &Path, line: &str) -> Vec<Output> {
    let commands = commands_for(dir, line);
    assert!(!commands.is_empty(), "refused: {line}");
    let files = || files(dir, line.contains("git diff"));
    let before = files();
    let mut outputs = Vec::new();
    for command in commands {
        outputs.push(output_of(dir, &command.program, &command.args).await);
    }
    assert!(files() == before, "changed a file: {line}");
    outputs
}

/// Runs `program` in `dir` like a pre-observation, with no git configuration but the repository's.
async fn output_of(dir: &Path, program: &str, arguments: &[impl AsRef<OsStr>]) -> Output {
    let mut process = Command::new(program);
    for key in origin_http_server::git::REPOSITORY_ENV {
        process.env_remove(key);
    }
    process
        .args(arguments)
        .current_dir(dir)
        .envs(NO_OTHER_CONFIG);
    let output = output_within(&mut process, dir, Duration::from_secs(60)).await;
    output.expect("ends in time").expect("starts")
}

/// What every file and folder in `dir` holds, but for git's index when it may be `any_index`.
fn files(dir: &Path, any_index: bool) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut folders = vec![dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path.clone());
                files.insert(path, Vec::new());
            } else if !(any_index && path.ends_with(".git/index")) {
                let content = fs::read(&path).unwrap();
                files.insert(path, content);
            }
        }
    }
    files
}

#[tokio::test]
async fn every_accepted_command_runs_and_changes_nothing() {
    let own = space(".git");
    let instafy = space(".instafy/.git");
    for line in ACCEPTED {
        let mut outputs = run(own.path(), line).await;
        if line.starts_with("git ") {
            outputs.extend(run(instafy.path(), &format!("instafy {line}")).await);
        }
        for output in outputs {
            let said = String::from_utf8_lossy(&output.stderr);
            assert_eq!(output.status.code(), Some(0), "{line}: {said}");
        }
    }
}

#[tokio::test]
async fn git_knows_every_listed_option_and_changes_nothing() {
    // git knows them and asks for something more.
    const INCOMPLETE: [&str; 3] = [
        "git show --graph",
        "git rev-parse --short",
        "git rev-parse --verify",
    ];
    let space = space(".git");
    for (subcommand, accepted) in GIT {
        let options = accepted.options.iter().flat_map(|some| some.split(' '));
        let letters = accepted.letters.chars().map(|letter| format!("-{letter}"));
        for option in options.map(str::to_string).chain(letters) {
            let line = format!("git {subcommand} {option}");
            for output in run(space.path(), &line).await {
                // For an option or a value it does not know, git fails, and rev-parse prints it.
                let said = String::from_utf8_lossy(&output.stderr);
                let known = (output.status.success() || INCOMPLETE.contains(&line.as_str()))
                    && !output.stdout.starts_with(option.as_bytes());
                assert!(known, "{line}: {said}");
            }
        }
    }
}

#[test]
fn everything_that_is_not_on_the_lists_is_refused() {
    let spaces = [space(".git"), space(".instafy/.git")];
    let accepted = |line: &str| {
        let mut commands = spaces.iter().map(|space| commands_for(space.path(), line));
        commands.any(|commands| !commands.is_empty())
    };
    let mut wrong = Vec::new();
    for line in REFUSED.iter().chain(REFUSED_BEFORE) {
        for line in [line.to_string(), format!("instafy {line}")] {
            if accepted(&line) {
                wrong.push(line);
            }
        }
    }
    assert!(wrong.is_empty(), "accepted: {wrong:#?}");
    let inside = spaces[0].path().join("src");
    assert!(!accepted(&format!("ls {}", inside.display())));
}

#[test]
fn a_long_command_is_refused_unless_it_names_no_path() {
    let space = space(".git");
    let accepted = |line: &str| !commands_for(space.path(), line).is_empty();
    let long = "b/".repeat(5_000);
    for line in [
        format!("ls {long}"),
        format!("ls{}", " src".repeat(5_000)),
        format!("git show HEAD:{long}"),
        format!("find ./{long} -type f | wc -l"),
    ] {
        assert!(!accepted(&line), "accepted: {}...", &line[..20]);
    }
    for line in [
        format!("instafy automations create --name Morning --prompt {long}"),
        "instafy agents capacity --json".to_string(),
        "instafy agents status 8beaf901-8c46-49d9-a08b-c8e0043d5dc2".to_string(),
    ] {
        assert!(accepted(&line), "refused: {}...", &line[..20]);
    }
}

#[test]
fn paths_and_values_are_accepted_up_to_their_longest_length() {
    let space = space(".git");
    let accepted = |line: String| !commands_for(space.path(), &line).is_empty();
    for (start, part, most) in [
        ("ls", " src", 333),
        ("git log --since=", "1", 64),
        ("git log --grep=", "a", 200),
    ] {
        let line = |parts: usize| format!("{start}{}", part.repeat(parts));
        assert!(accepted(line(most)), "refused: {start}");
        assert!(!accepted(line(most + 1)), "accepted: {start}");
    }
}

#[tokio::test]
async fn git_reads_only_a_repository_of_the_folder_itself() {
    let outer = space(".git");
    let folder = outer.path().join("src");
    for line in [
        "git status",
        "git log -1",
        "ls && git status",
        "instafy git status",
    ] {
        assert!(commands_for(&folder, line).is_empty(), "accepted: {line}");
    }
    assert!(!commands_for(&folder, "ls").is_empty());
    // Where the runtime does not read the repository itself, the command would start the CLI.
    assert!(commands_for(outer.path(), "instafy git status").is_empty());

    // It has what looks like a repository and is none, so git would look further up.
    fs::create_dir(folder.join(".git")).unwrap();
    for output in run(&folder, "git rev-parse --show-toplevel").await {
        assert_eq!(output.status.code(), Some(128));
        assert_eq!(String::from_utf8_lossy(&output.stdout), "");
    }
    // The job itself runs it like that too, and passes on what git says.
    let command = commands_for(&folder, "git rev-parse --show-toplevel").remove(0);
    let observation = observe(&folder, command).await;
    assert_eq!(observation.exit_code, Some(128));
    assert!(observation.output.starts_with("[stderr]"));
}

#[tokio::test]
async fn one_refused_command_leaves_them_all_to_the_main_agent() {
    let space = space(".git");
    let propose = async |commands: [&str; 2]| {
        let preflight = json!({ "observationCommands": commands });
        let payload = json!({ "metadata": { "agentRoutingPreflight": preflight } });
        let job = test_lease_job(None, payload);
        run_agent_routing_pre_observation(space.path(), &job).await
    };
    let both = propose(["ls src", "git branch"]).await.expect("runs both");
    assert_eq!(both.command, "ls src && git branch");
    assert_eq!(both.exit_code, Some(0));
    for commands in [["ls src", "git tag"], ["git tag", "ls src"]] {
        let observation = propose(commands).await;
        assert!(observation.is_none(), "{commands:?}: {observation:?}");
    }
}

#[cfg(unix)]
mod unix {
    use std::os::unix::fs::symlink;

    use super::*;
    use crate::browser_host::test_support::{eventually, process_alive};

    #[test]
    fn a_path_that_a_link_takes_out_of_the_folder_is_refused() {
        let parent = tempfile::tempdir().unwrap();
        let space = parent.path().join("space");
        fs::create_dir_all(space.join(".git")).unwrap();
        fs::create_dir(space.join("src")).unwrap();
        fs::create_dir(parent.path().join("space-beside")).unwrap();
        fs::write(parent.path().join("space-beside/private.txt"), "private\n").unwrap();
        for (link, target) in [
            ("inside", "src"),
            ("out", "../space-beside"),
            ("file", "../space-beside/private.txt"),
            ("up", ".."),
            ("gone", "../space-beside/none"),
            ("nowhere", "none"),
            ("loop", "loop"),
        ] {
            symlink(target, space.join(link)).unwrap();
        }

        for line in [
            "ls inside",
            "ls none/at/all",
            "git log -- inside/a.rs",
            "git show HEAD:inside",
            "find ./inside/ -type f | wc -l",
        ] {
            assert!(!commands_for(&space, line).is_empty(), "refused: {line}");
        }
        for line in [
            "ls out",
            "ls out/",
            "ls out/private.txt",
            "ls out/none/at/all",
            "ls -la src file",
            "ls -- up",
            "ls gone",
            "ls gone/",
            "ls gone/.",
            "ls nowhere",
            "ls loop",
            "git status out",
            "git diff README.md file",
            "git log -- up/space-beside",
            "git ls-files -o src out",
            "git rev-parse gone",
            "git show HEAD:out/private.txt",
            "git show 'HEAD@{2020-01-01 00:00:00}:out/private.txt'",
            "find ./out -type f | wc -l",
            "find ./out/ -type f | wc -l",
        ] {
            assert!(commands_for(&space, line).is_empty(), "accepted: {line}");
        }

        // An option behind a path is one more path to the `ls` of macOS.
        for option in ["-A", "--"] {
            let line = format!("ls src {option}");
            assert!(!commands_for(&space, &line).is_empty(), "refused: {line}");
            symlink("../space-beside", space.join(option)).unwrap();
            assert!(commands_for(&space, &line).is_empty(), "accepted: {line}");
        }
    }

    /// The commands look a path up from the folder, and the check from the root. A path that fits
    /// only from the folder could go through a link that the check does not see.
    #[test]
    fn a_path_that_is_too_long_from_the_root_is_refused() {
        let parent = tempfile::tempdir().unwrap();
        let mut space = parent.path().canonicalize().unwrap();
        while space.as_os_str().len() + 200 < libc::PATH_MAX as usize {
            space.push("s".repeat(100));
        }
        fs::create_dir_all(space.join(".git")).unwrap();
        let deep = format!("{0}/{0}", "d".repeat(100));
        let script = format!("mkdir -p {deep} && ln -s / {deep}/link");
        let made = std::process::Command::new("sh")
            .args(["-c", &script])
            .current_dir(&space)
            .status();
        assert!(made.unwrap().success());
        for line in [
            format!("ls {deep}/link"),
            format!("git diff HEAD:README.md {deep}/link/etc/hosts"),
            format!("find ./{deep}/link/ -type f | wc -l"),
        ] {
            assert!(commands_for(&space, &line).is_empty(), "accepted: {line}");
        }
        assert!(!commands_for(&space, "ls ddd").is_empty());
    }

    #[test]
    fn a_repository_in_instafy_that_lies_elsewhere_is_not_read() {
        let other = space(".git");
        let repository = other.path().join(".git");
        let parent = tempfile::tempdir().unwrap();
        let folder = |name: &str| parent.path().join(name);
        fs::create_dir(folder("linked")).unwrap();
        symlink(other.path(), folder("linked/.instafy")).unwrap();
        fs::create_dir_all(folder("link/.instafy")).unwrap();
        symlink(&repository, folder("link/.instafy/.git")).unwrap();
        fs::create_dir_all(folder("file/.instafy")).unwrap();
        let names_it = format!("gitdir: {}\n", repository.display());
        fs::write(folder("file/.instafy/.git"), names_it).unwrap();
        for name in ["linked", "link", "file"] {
            for line in ["git status", "instafy git status"] {
                let commands = commands_for(&folder(name), line);
                assert!(commands.is_empty(), "accepted: {line} in {name}");
            }
        }
    }

    #[tokio::test]
    async fn git_reads_a_linked_worktree() {
        let main = space(".git");
        let parent = tempfile::tempdir().unwrap();
        let worktree = parent.path().join("worktree");
        let add = format!("worktree add -q {} topic", worktree.display());
        git(main.path(), &add);
        assert!(worktree.join(".git").is_file());
        for output in run(&worktree, "git log --oneline -1").await {
            assert_eq!(output.status.code(), Some(0));
        }
    }

    /// git takes the folders above which it is not to look as a list with a colon between them.
    #[test]
    fn git_is_refused_below_a_folder_with_a_colon_in_its_name() {
        let parent = tempfile::tempdir().unwrap();
        let folder = parent.path().join("up:per/space");
        fs::create_dir_all(folder.join(".git")).unwrap();
        assert!(commands_for(&folder, "git status").is_empty());
        assert!(!commands_for(&folder, "ls").is_empty());
    }

    #[tokio::test]
    async fn git_asks_no_server_for_what_a_clone_left_out() {
        let origin = space(".git");
        git(origin.path(), "config uploadpack.allowFilter true");
        let clones = tempfile::tempdir().unwrap();
        let clone = clones.path().join("clone");
        let address = format!("file://{}", origin.path().display());
        git(
            clones.path(),
            &format!("clone -q --filter=blob:none {address} clone"),
        );
        // `run` checks that no file was added.
        for output in run(&clone, "git log -p -1").await {
            assert_eq!(output.status.code(), Some(128));
        }

        // A git that does not know the first of the two variables goes by the second alone. This
        // address asks for a transport with an empty name, for which git starts `git remote-`.
        git(&clone, "config remote.origin.url ::x");
        git(&clone, "config alias.remote- !:>started");
        let script = "test \"$GIT_NO_LAZY_FETCH\" = 1 && unset GIT_NO_LAZY_FETCH && git log -p -1";
        let output = output_of(&clone, "sh", &["-c", script]).await;
        assert_eq!(output.status.code(), Some(128));
        assert!(!clone.join("started").exists());
    }

    #[tokio::test]
    async fn a_command_is_checked_once_more_before_it_runs() {
        let parent = tempfile::tempdir().unwrap();
        let space = parent.path().join("space");
        fs::create_dir_all(space.join("src")).unwrap();
        let command = commands_for(&space, "ls src").remove(0);
        fs::remove_dir(space.join("src")).unwrap();
        symlink("..", space.join("src")).unwrap();
        let observation = observe(&space, command).await;
        assert_eq!(observation.exit_code, None);
        assert!(observation.output.starts_with("not run"));
    }

    fn sh(dir: &Path, script: &str) -> Command {
        let mut process = Command::new("sh");
        process.args(["-c", script]).current_dir(dir);
        process
    }

    /// The process ids a script wrote down: its own and that of what it started.
    fn pids(dir: &Path) -> Option<Vec<i32>> {
        let pids = fs::read_to_string(dir.join("pids")).ok()?;
        let pids = pids.lines().map(|pid| pid.parse().unwrap());
        Some(pids.collect::<Vec<_>>()).filter(|pids| pids.len() == 2)
    }

    async fn all_gone(pids: &[i32]) {
        eventually(
            "what was stopped to be gone",
            Duration::from_secs(30),
            || !pids.iter().any(|pid| process_alive(*pid)),
        )
        .await;
    }

    #[tokio::test]
    async fn a_command_at_its_limit_ends_with_all_it_started() {
        let stop = async |script: &str| {
            let space = tempfile::tempdir().unwrap();
            let dir = space.path();
            let mut limit = Duration::from_millis(250);
            let pids = loop {
                let result = output_within(&mut sh(dir, script), dir, limit).await;
                assert!(result.is_err(), "not stopped: {script}");
                if let Some(pids) = pids(dir) {
                    break pids;
                }
                // The script had not got that far: the machine is slow.
                limit *= 2;
            };
            all_gone(&pids).await;
            space
        };
        let (listens, starts_one_that_listens, _, _) = tokio::join!(
            // It is told to end before it is killed: that is when git removes its lock.
            stop(
                "trap 'echo > told; exit 1' TERM; echo $$ > pids; \
                 sleep 600 & echo $! >> pids; wait"
            ),
            // So is what it started.
            stop(
                ": > pids; sh -c \"trap 'echo > told; exit 1' TERM; echo \\$\\$ >> pids; \
                 sleep 600 & wait\" & echo $$ >> pids; wait"
            ),
            // It does not listen, and neither does what it starts.
            stop("trap '' TERM; echo $$ > pids; sleep 600 & echo $! >> pids; wait"),
            // It ends and leaves behind what does not listen.
            stop("echo $$ > pids; (trap '' TERM; exec sleep 600) & echo $! >> pids; wait"),
        );
        for space in [listens, starts_one_that_listens] {
            assert!(space.path().join("told").exists(), "killed at once");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_limit_of_an_observation_is_ten_seconds() {
        let space = tempfile::tempdir().unwrap();
        let mut command = commands_for(space.path(), "pwd").remove(0);
        (command.program, command.args) = ("sleep".to_string(), vec!["600".to_string()]);
        // The clock goes on by itself whenever there is nothing to do but wait.
        let start = tokio::time::Instant::now();
        let observation = observe(space.path(), command).await;
        assert!(observation.timed_out);
        assert!((10..=12).contains(&start.elapsed().as_secs()));
    }

    #[tokio::test]
    async fn a_command_ends_with_its_job() {
        let space = tempfile::tempdir().unwrap();
        let dir = space.path();
        let mut process = sh(dir, "echo $$ > pids; sleep 600 & echo $! >> pids; wait");
        let job = output_within(&mut process, dir, Duration::from_secs(600));
        let running = eventually("the command to run", Duration::from_secs(30), || {
            pids(dir).is_some()
        });
        tokio::select! {
            _ = job => panic!("it ended by itself"),
            _ = running => {}
        }
        all_gone(&pids(dir).unwrap()).await;
    }

    #[test]
    fn a_command_ends_with_the_runtime() {
        let runtime = || {
            let mut builder = tokio::runtime::Builder::new_current_thread();
            builder.enable_all().build().unwrap()
        };
        let space = tempfile::tempdir().unwrap();
        let dir = space.path();
        let first = runtime();
        first.block_on(async {
            let mut process = sh(dir, "echo $$ > pids; echo $$ >> pids; exec sleep 600");
            let job = output_within(&mut process, dir, Duration::from_secs(600));
            let running = eventually("the command to run", Duration::from_secs(30), || {
                pids(dir).is_some()
            });
            tokio::select! {
                _ = job => panic!("it ended by itself"),
                _ = running => {}
            }
        });
        drop(first);
        // It is a child of this process, and no runtime is left to collect it.
        let pid = pids(dir).unwrap()[0];
        let ended = || unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) } != 0;
        runtime().block_on(eventually(
            "the command to end",
            Duration::from_secs(30),
            ended,
        ));
    }

    #[tokio::test]
    async fn a_command_gets_no_input() {
        let space = tempfile::tempdir().unwrap();
        let mut process = sh(space.path(), "cat");
        // As under a runtime that has an input of its own, which does not end.
        let (input, _open) = std::io::pipe().unwrap();
        process.stdin(input);
        let output = output_within(&mut process, space.path(), Duration::from_secs(30)).await;
        let output = output.expect("ends in time").expect("starts");
        assert_eq!(output.status.code(), Some(0));
        assert_eq!(output.stdout, b"");
    }
}
