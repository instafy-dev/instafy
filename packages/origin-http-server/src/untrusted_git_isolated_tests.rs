//! Tests of [`IsolatedRepository`] and [`pinned_git_command`]: a git the
//! runtime starts on the workspace's own repository runs nothing the
//! repository names, and reads an ordinary repository as plain git does.
//!
//! The programs a fixture plants are stand-ins that only append a word to a
//! marker file. Each fixture is also read by plain git with the options the
//! runtime passed before, which has to write the marker: that half shows the
//! fixture works, and is what fails without the isolation.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, UNIX_EPOCH};

use super::{
    list_untrusted_worktree_status, pinned_git_command, pinned_git_command_in, IsolatedRepository,
    MAX_GIT_CONFIG_BYTES, MAX_GIT_EXCLUDE_BYTES, MAX_GIT_SHALLOW_BYTES,
};
use crate::test_support::{install_script, plain_git};

/// The status the runtime reads.
const STATUS: &[&str] = &[
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=all",
];

/// What the runtime's put-backs passed to plain git on top of naming the
/// repository: the most any of its builders switched off.
const TODAY: &[&str] = &[
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
];

/// Plain git in `dir`, for building a fixture and as the reading to compare
/// with: none of the variables that name another repository, no home, global
/// or system settings, and one identity and date, so that two repositories
/// built the same way hold the same commits.
fn plain(dir: &Path) -> Command {
    let mut command = plain_git();
    command
        .current_dir(dir)
        .env_remove("HOME")
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("GIT_NO_LAZY_FETCH")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "Fixture")
        .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_AUTHOR_DATE", "1700000000 +0000")
        .env("GIT_COMMITTER_NAME", "Fixture")
        .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_DATE", "1700000000 +0000");
    command
}

/// Runs `command` to its end with nothing to read.
fn run(command: &mut Command) -> Output {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("git starts")
}

/// What a command that has to succeed printed.
fn printed(command: &mut Command) -> String {
    let output = run(command);
    assert!(
        output.status.success(),
        "{command:?} failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .to_string()
}

fn git(dir: &Path, args: &[&str]) -> String {
    printed(plain(dir).args(args))
}

fn write(path: &Path, contents: impl AsRef<[u8]>) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

/// Writes `contents`, as long as the old, over a tracked file and gives the
/// file another time than the index holds. git then cannot tell by the size
/// whether the file changed and has to read it, which is when a clean filter
/// runs.
fn rewrite_for_a_second_look(path: &Path, contents: &str) {
    assert_eq!(
        std::fs::metadata(path).unwrap().len(),
        contents.len() as u64,
        "{path:?}: the new contents must be as long as the old"
    );
    std::fs::write(path, contents).unwrap();
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(1_000_000_000))
        .unwrap();
}

/// A repository a test built: its work tree and its `.git` entry.
struct Repo {
    work_tree: PathBuf,
    git_entry: PathBuf,
}

impl Repo {
    /// Plain git on this repository, named the way the runtime named it.
    fn plain(&self) -> Command {
        let mut command = plain(&self.work_tree);
        command
            .arg("--git-dir")
            .arg(&self.git_entry)
            .arg("--work-tree")
            .arg(&self.work_tree);
        command
    }

    fn git(&self, args: &[&str]) -> String {
        printed(self.plain().args(args))
    }

    fn isolated(&self) -> IsolatedRepository {
        IsolatedRepository::open(&self.work_tree, &self.git_entry).expect("the repository opens")
    }

    fn file(&self, path: &str) -> PathBuf {
        self.work_tree.join(path)
    }
}

/// The canonical layout: the repository is `<root>/.instafy/.git` and the
/// work tree is `<root>`.
fn canonical_without_a_commit(root: &Path) -> Repo {
    std::fs::create_dir_all(root.join(".instafy")).unwrap();
    let repo = Repo {
        work_tree: root.to_path_buf(),
        git_entry: root.join(".instafy").join(".git"),
    };
    repo.git(&["init", "-q", "-b", "main"]);
    repo
}

fn canonical(root: &Path) -> Repo {
    let repo = canonical_without_a_commit(root);
    seed(&repo);
    repo
}

/// A folder with a repository of its own at `<root>/.git`, made with
/// `init_options` as well.
fn own_with(root: &Path, init_options: &[&str]) -> Option<Repo> {
    std::fs::create_dir_all(root).unwrap();
    let made = run(plain(root)
        .args(["init", "-q", "-b", "main"])
        .args(init_options));
    if !made.status.success() {
        return None;
    }
    let repo = Repo {
        work_tree: root.to_path_buf(),
        git_entry: root.join(".git"),
    };
    seed(&repo);
    Some(repo)
}

fn own(root: &Path) -> Repo {
    own_with(root, &[]).expect("git makes a repository")
}

/// The first commit, and an ignore rule the repository keeps for itself.
fn seed(repo: &Repo) {
    write(&repo.file("a.txt"), "alpha\n");
    write(&repo.file("b.txt"), "beta\n");
    write(&repo.file("d.txt"), "delta\n");
    write(&repo.file("sub/c.txt"), "gamma\n");
    write(&repo.file(".gitignore"), "*.log\n");
    repo.git(&[
        "add",
        "--",
        "a.txt",
        "b.txt",
        "d.txt",
        "sub/c.txt",
        ".gitignore",
    ]);
    repo.git(&["commit", "-q", "-m", "base"]);
    let exclude = repo.git(&["rev-parse", "--git-path", "info/exclude"]);
    let exclude = repo.work_tree.join(exclude);
    let mut rules = std::fs::read_to_string(&exclude).unwrap_or_default();
    rules.push_str("local-only\n/.instafy/space.json\n");
    write(&exclude, rules);
}

/// A few changes of the kinds every layout has to tell apart: a changed
/// file, a new one, one `.gitignore` leaves out and one the repository's own
/// exclude file leaves out.
fn touch_up(repo: &Repo) {
    write(&repo.file("a.txt"), "ALPHA changed\n");
    write(&repo.file("new.txt"), "new\n");
    write(&repo.file("x.log"), "ignored\n");
    write(&repo.file("local-only"), "kept out by info/exclude\n");
}

/// Leaves the work tree and the index in every state a status tells apart.
fn unsettle(repo: &Repo) {
    // Line endings and encodings by attribute, which need no program.
    write(
        &repo.file(".gitattributes"),
        "* text=auto\ncrlf.txt text eol=crlf\nbin.dat -text\nlatin.txt working-tree-encoding=ISO-8859-1\n",
    );
    write(&repo.file("crlf.txt"), "one\r\ntwo\r\n");
    write(&repo.file("auto.txt"), "x\r\ny\r\n");
    write(&repo.file("bin.dat"), [1u8, 2, b'\r', b'\n']);
    write(&repo.file("latin.txt"), b"caf\xe9\n");
    repo.git(&[
        "add",
        "--",
        ".gitattributes",
        "crlf.txt",
        "auto.txt",
        "bin.dat",
        "latin.txt",
    ]);
    repo.git(&["commit", "-q", "-m", "attributes"]);
    write(&repo.file("crlf.txt"), "one\r\ntwo\r\nthree\r\n");
    write(&repo.file("auto.txt"), "x\ny\n");
    write(&repo.file("latin.txt"), b"caf\xe9 au lait\n");

    // Staged, changed, deleted, intent-to-add, a mode change and a link.
    write(&repo.file("staged.txt"), "staged\n");
    repo.git(&["add", "--", "staged.txt"]);
    std::fs::remove_file(repo.file("d.txt")).unwrap();
    write(&repo.file("later.txt"), "added later\n");
    repo.git(&["add", "-N", "--", "later.txt"]);
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(repo.file("b.txt"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    std::os::unix::fs::symlink("b.txt", repo.file("link")).unwrap();

    // A file where a folder was.
    std::fs::remove_dir_all(repo.file("sub")).unwrap();
    write(&repo.file("sub"), "now a file\n");

    // Unmerged entries.
    let blob = |path: &str| repo.git(&["rev-parse", &format!("HEAD:{path}")]);
    let stages = format!(
        "0 {zero}\ta.txt\n100644 {} 1\ta.txt\n100644 {} 2\ta.txt\n100644 {} 3\ta.txt\n",
        blob("a.txt"),
        blob("b.txt"),
        blob(".gitignore"),
        zero = "0".repeat(blob("a.txt").len()),
    );
    let unmerged = repo.work_tree.join("unmerged-entries");
    write(&unmerged, stages);
    let mut update = repo.plain();
    update
        .args(["update-index", "--index-info"])
        .stdin(std::fs::File::open(&unmerged).unwrap());
    let updated = update.output().unwrap();
    assert!(
        updated.status.success(),
        "{}",
        String::from_utf8_lossy(&updated.stderr)
    );
    std::fs::remove_file(&unmerged).unwrap();

    // Ignored by `.gitignore` and by the repository's own exclude file,
    // untracked files, also under `.instafy/`, and a nested repository.
    write(&repo.file("new.txt"), "new\n");
    write(&repo.file("x.log"), "ignored\n");
    write(&repo.file("local-only"), "kept out by info/exclude\n");
    write(&repo.file(".instafy/space.json"), "{}\n");
    write(&repo.file(".instafy/agent/logs/run.txt"), "one\n");
    write(&repo.file(".instafy/agent/logs/second.txt"), "two\n");
    let nested = repo.file("vendor/lib");
    std::fs::create_dir_all(&nested).unwrap();
    git(&nested, &["init", "-q", "-b", "main"]);
    write(&nested.join("v.txt"), "v\n");
    git(&nested, &["add", "--", "v.txt"]);
    git(&nested, &["commit", "-q", "-m", "nested"]);
}

/// What plain git and the isolated git each answer to `args`, neither taking
/// a lock it can do without: it has to be the same bytes and the same end.
fn assert_same(repo: &Repo, isolated: &IsolatedRepository, args: &[&str], what: &str) -> Output {
    let plain = run(repo
        .plain()
        .args(TODAY)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args));
    let ours = run(isolated.command().env("GIT_OPTIONAL_LOCKS", "0").args(args));
    assert_eq!(
        String::from_utf8_lossy(&ours.stdout),
        String::from_utf8_lossy(&plain.stdout),
        "{what}: git {args:?} (isolated, then plain); isolated stderr: {}",
        String::from_utf8_lossy(&ours.stderr)
    );
    assert_eq!(ours.status.code(), plain.status.code(), "{what}: {args:?}");
    ours
}

/// [`assert_same`] for a command that has to succeed and print something.
fn assert_same_answer(repo: &Repo, isolated: &IsolatedRepository, args: &[&str], what: &str) {
    let ours = assert_same(repo, isolated, args, what);
    assert!(
        ours.status.success() && !ours.stdout.is_empty(),
        "{what}: git {args:?} gave no answer: {}",
        String::from_utf8_lossy(&ours.stderr)
    );
}

/// Every file under `root` with its bytes, a link with where it points and a
/// folder by its name, `skipped` left out.
fn files(root: &Path, skipped: &[&str]) -> BTreeMap<String, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(folder) = pending.pop() {
        for entry in std::fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            let name = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .to_string();
            if skipped.contains(&name.as_str()) {
                continue;
            }
            let metadata = std::fs::symlink_metadata(&path).unwrap();
            if metadata.file_type().is_symlink() {
                let target = std::fs::read_link(&path).unwrap();
                found.insert(name, target.to_string_lossy().as_bytes().to_vec());
            } else if metadata.is_dir() {
                found.insert(format!("{name}/"), Vec::new());
                pending.push(path);
            } else {
                found.insert(name, std::fs::read(&path).unwrap());
            }
        }
    }
    found
}

/// The stand-in programs a fixture plants, kept outside every work tree.
struct Planted {
    folder: PathBuf,
    marker: PathBuf,
}

impl Planted {
    fn new(folder: &Path) -> Self {
        std::fs::create_dir_all(folder).unwrap();
        // Appends its role to the marker file. A clean or smudge filter
        // passes its input on; in every other role it reads nothing, so it
        // never waits on an input left open.
        install_script(
            &folder.join("mark"),
            "#!/bin/sh\nprintf '%s\\n' \"$2\" >> \"$1\"\ncase \"$2\" in clean|smudge) cat ;; esac\nexit 0\n",
        );
        Self {
            folder: folder.to_path_buf(),
            marker: folder.join("marker"),
        }
    }

    /// The command line a setting holds to run the stand-in as `role`.
    fn command(&self, role: &str) -> String {
        format!(
            "'{}' '{}' {role}",
            self.folder.join("mark").display(),
            self.marker.display()
        )
    }

    /// A program of its own that runs the stand-in as `role`, for where git
    /// takes a program and not a command line.
    fn program(&self, role: &str, at: &Path) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        install_script(
            at,
            &format!(
                "#!/bin/sh\nprintf '%s\\n' {role} >> '{}'\nexit 0\n",
                self.marker.display()
            ),
        );
    }

    /// The roles that ran since the marker was last forgotten.
    fn ran(&self) -> Vec<String> {
        std::fs::read_to_string(&self.marker)
            .map(|roles| roles.lines().map(str::to_string).collect())
            .unwrap_or_default()
    }

    fn forget(&self) {
        let _ = std::fs::remove_file(&self.marker);
    }
}

/// Where the attributes that name the planted filters and drivers are.
#[derive(Clone, Copy, Debug, PartialEq)]
enum NamedBy {
    /// A `.gitattributes` in the folder, which any save can write.
    TheFolder,
    /// The repository's `info/attributes` alone.
    TheGitFolder,
}

const PLANTED_ATTRIBUTES: &str = "*.txt filter=planted diff=planted merge=planted
*.inc filter=included
*.tree filter=bytree
*.srv filter=served
";

/// Three commits on top of an empty repository, with files of each kind the
/// planted attributes name. The first holds `gone.txt`, which the second
/// deletes, so nothing but a read of the first commit's tree needs its
/// contents. The last one changes `b.txt` and `g.dat` and carries a
/// signature header. The branch `merged` holds a merge both sides of which
/// changed `b.txt`.
fn commits_for_planting(repo: &Repo) {
    seed(repo);
    write(&repo.file("gone.txt"), "only in the first commit\n");
    write(&repo.file("d.inc"), "include\n");
    write(&repo.file("e.attr"), "attrfile\n");
    write(&repo.file("e.tree"), "treewide\n");
    write(&repo.file("f.srv"), "served\n");
    write(&repo.file("g.dat"), "one\n");
    repo.git(&[
        "add", "--", "gone.txt", "d.inc", "e.attr", "e.tree", "f.srv", "g.dat",
    ]);
    repo.git(&["commit", "-q", "--amend", "-m", "base"]);
    std::fs::remove_file(repo.file("gone.txt")).unwrap();
    repo.git(&["add", "-A", "--", "gone.txt"]);
    repo.git(&["commit", "-q", "-m", "second"]);

    write(&repo.file("b.txt"), "beta two\n");
    write(&repo.file("g.dat"), "two\n");
    repo.git(&["add", "--", "b.txt", "g.dat"]);
    let signed = format!(
        "tree {}\nparent {}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n not a signature\n -----END PGP SIGNATURE-----\n\nthird\n",
        repo.git(&["write-tree"]),
        repo.git(&["rev-parse", "HEAD"]),
    );
    let text = repo.work_tree.join("signed-commit");
    write(&text, signed);
    let commit = repo.git(&[
        "hash-object",
        "-t",
        "commit",
        "-w",
        "--",
        text.to_str().unwrap(),
    ]);
    std::fs::remove_file(&text).unwrap();
    repo.git(&["update-ref", "HEAD", &commit]);

    let other = repo.work_tree.join("other-side");
    write(&other, "beta on the other side\n");
    let blob = repo.git(&["hash-object", "-w", "--", other.to_str().unwrap()]);
    let index = repo.work_tree.join("other-index");
    let on_the_other_side =
        |args: &[&str]| printed(repo.plain().env("GIT_INDEX_FILE", &index).args(args));
    on_the_other_side(&["read-tree", "HEAD~1"]);
    let entry = format!("100644,{blob},b.txt");
    on_the_other_side(&["update-index", "--cacheinfo", &entry]);
    let tree = on_the_other_side(&["write-tree"]);
    std::fs::remove_file(&other).unwrap();
    std::fs::remove_file(&index).unwrap();
    let side = repo.git(&["commit-tree", &tree, "-p", "HEAD~1", "-m", "other side"]);
    let merge = [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-p",
        &side,
        "-m",
    ];
    let merge = repo.git(&[&merge[..], &["merged"]].concat());
    repo.git(&["update-ref", "refs/heads/merged", &merge]);

    // A staged file, so the index differs from the last commit.
    write(&repo.file("staged.txt"), "staged\n");
    repo.git(&["add", "--", "staged.txt"]);
}

/// Plants every kind of setting that names a program in the repository
/// `repo`, whose `.git` entry is its git folder, each running the stand-in.
fn plant(repo: &Repo, planted: &Planted, named_by: NamedBy) {
    let git_dir = &repo.git_entry;
    let set = |key: &str, value: &str| {
        repo.git(&["config", key, value]);
    };
    // Filters: by command line and as a process git talks to.
    set("filter.planted.clean", &planted.command("clean"));
    set("filter.planted.smudge", &planted.command("smudge"));
    set("filter.served.process", &planted.command("process"));
    // A diff driver, a textconv and the external diff.
    set("diff.planted.textconv", &planted.command("textconv"));
    set("diff.planted.command", &planted.command("diff-driver"));
    set("diff.external", &planted.command("diff-external"));
    // A merge driver.
    set("merge.planted.driver", &planted.command("merge-driver"));
    // The file monitor.
    set("core.fsmonitor", &planted.command("fsmonitor"));
    // The program that checks a signature.
    let gpg = planted.folder.join("gpg");
    planted.program("gpg", &gpg);
    set("gpg.program", gpg.to_str().unwrap());
    set("log.showSignature", "true");
    // A filter defined in an included file.
    let included = planted.folder.join("included.config");
    write(
        &included,
        format!(
            "[filter \"included\"]\n\tclean = {}\n",
            planted.command("included-clean")
        ),
    );
    set("include.path", included.to_str().unwrap());
    // A filter defined in the config the work tree has for itself.
    set("extensions.worktreeConfig", "true");
    write(
        &git_dir.join("config.worktree"),
        format!(
            "[filter \"bytree\"]\n\tclean = {}\n",
            planted.command("by-tree-clean")
        ),
    );
    // Attributes from a file the config points at.
    let attributes = planted.folder.join("attributes");
    write(&attributes, "*.attr filter=byfile\n");
    set("core.attributesFile", attributes.to_str().unwrap());
    set(
        "filter.byfile.clean",
        &planted.command("attributes-file-clean"),
    );
    // Hooks.
    for hook in [
        "post-index-change",
        "post-checkout",
        "reference-transaction",
    ] {
        planted.program(&format!("hook-{hook}"), &git_dir.join("hooks").join(hook));
    }
    // A promisor remote whose upload-pack is the stand-in, and one object
    // that is not there.
    set("core.repositoryformatversion", "1");
    set("extensions.partialClone", "origin");
    set("remote.origin.promisor", "true");
    set("remote.origin.url", planted.folder.to_str().unwrap());
    set("remote.origin.uploadpack", &planted.command("uploadpack"));
    let gone = repo.git(&["rev-parse", "HEAD~2:gone.txt"]);
    std::fs::remove_file(git_dir.join("objects").join(&gone[..2]).join(&gone[2..])).unwrap();

    match named_by {
        NamedBy::TheFolder => write(&repo.file(".gitattributes"), PLANTED_ATTRIBUTES),
        NamedBy::TheGitFolder => {
            write(&git_dir.join("info").join("attributes"), PLANTED_ATTRIBUTES)
        }
    }
}

/// What a turn leaves in the folder: tracked files git has to read again to
/// know whether they changed, a deleted file and new ones.
fn edits_for_planting(repo: &Repo) {
    rewrite_for_a_second_look(&repo.file("a.txt"), "ALPHA\n");
    rewrite_for_a_second_look(&repo.file("d.inc"), "INCLUDE\n");
    rewrite_for_a_second_look(&repo.file("e.attr"), "ATTRFILE\n");
    rewrite_for_a_second_look(&repo.file("e.tree"), "TREEWIDE\n");
    rewrite_for_a_second_look(&repo.file("f.srv"), "SERVED\n");
    std::fs::remove_file(repo.file("d.txt")).unwrap();
    write(&repo.file("new.txt"), "new\n");
    write(&repo.file("newdir/n.txt"), "n\n");
}

/// A repository with everything planted and a turn's edits in its folder,
/// and with the planted `.gitattributes` in the folder when that is what
/// names the filters.
fn planted_repository(root: &Path, planted: &Planted, named_by: NamedBy) -> Repo {
    let repo = canonical_without_a_commit(root);
    commits_for_planting(&repo);
    plant(&repo, planted, named_by);
    edits_for_planting(&repo);
    repo
}

/// The same repository with nothing planted in its git folder. Its folder
/// holds the same files, the `.gitattributes` included.
fn unplanted_twin(root: &Path, named_by: NamedBy) -> Repo {
    let repo = canonical_without_a_commit(root);
    commits_for_planting(&repo);
    if named_by == NamedBy::TheFolder {
        write(&repo.file(".gitattributes"), PLANTED_ATTRIBUTES);
    }
    edits_for_planting(&repo);
    repo
}

/// Every command the runtime runs on the workspace's own repository, through
/// the isolated builder on a repository with every kind of program planted:
/// none of them runs, and each command answers as plain git answers on the
/// same repository with nothing planted. Plain git with the options the
/// runtime passed before runs the planted programs from the same fixture.
#[test]
fn an_isolated_git_runs_nothing_the_repository_names() {
    /// Makes the merge once more, which asks a merge driver.
    const REMERGE: &[&str] = &["show", "--remerge-diff", "merged"];

    for named_by in [NamedBy::TheFolder, NamedBy::TheGitFolder] {
        let temp = tempfile::tempdir().unwrap();
        let planted = Planted::new(&temp.path().join("planted-programs"));
        let repo = planted_repository(&temp.path().join("planted"), &planted, named_by);
        let twin = unplanted_twin(&temp.path().join("twin"), named_by);
        planted.forget();
        let knows_remerge = run(twin.plain().args(REMERGE)).status.success();
        if !knows_remerge {
            eprintln!("skipped: this git does not know --remerge-diff");
        }

        let own_index = |side: &Repo, name: &str| {
            let copy = temp.path().join(name);
            std::fs::copy(side.git_entry.join("index"), &copy).unwrap();
            copy
        };
        let (our_index, their_index) = (
            own_index(&repo, "isolated-index"),
            own_index(&twin, "twin-index"),
        );
        // What a turn folder's snapshot passes, so the runtime's own folder
        // stays out of the tree.
        let add: &[&str] = &[
            "add",
            "-A",
            "--",
            ".",
            ":(top,glob,exclude)\\.instafy",
            ":(top,glob,exclude)\\.instafy/**",
        ];
        // The arguments, and whether the command runs on an index of its own.
        let commands: &[(&[&str], bool)] = &[
            (STATUS, false),
            (&["diff"], false),
            (&["diff", "HEAD~1", "HEAD"], false),
            (&["diff", "--cached", "--name-only"], false),
            (&["cat-file", "--filters", "HEAD:a.txt"], false),
            (&["ls-tree", "-z", "--full-tree", "HEAD"], false),
            (
                &["diff-tree", "-r", "-z", "--name-only", "HEAD", "HEAD~1"],
                false,
            ),
            (&["ls-files", "--stage", "-z"], false),
            (&["show", "HEAD"], false),
            (REMERGE, false),
            (&["log", "-p", "-1"], false),
            (&["log", "-1", "--pretty=%s"], false),
            (&["rev-list", "--count", "HEAD"], false),
            (&["update-index", "-q", "--refresh"], false),
            (add, true),
            (&["write-tree"], true),
            (&["diff", "--cached", "--name-only"], true),
            (
                &[
                    "--literal-pathspecs",
                    "restore",
                    "--worktree",
                    "--staged",
                    "--",
                    "a.txt",
                    "d.txt",
                ],
                false,
            ),
            (
                &[
                    "--literal-pathspecs",
                    "clean",
                    "-fd",
                    "--",
                    "new.txt",
                    "newdir",
                ],
                false,
            ),
            (STATUS, false),
        ];
        for (args, on_an_index_of_its_own) in commands {
            if *args == REMERGE && !knows_remerge {
                continue;
            }
            // One isolated repository for each command, as the runtime
            // opens them.
            let isolated = repo.isolated();
            let mut ours = isolated.command();
            ours.env("GIT_OPTIONAL_LOCKS", "0").args(*args);
            let mut theirs = twin.plain();
            theirs
                .args(TODAY)
                .env("GIT_OPTIONAL_LOCKS", "0")
                .args(*args);
            if *on_an_index_of_its_own {
                ours.env("GIT_INDEX_FILE", &our_index);
                theirs.env("GIT_INDEX_FILE", &their_index);
            }
            let ours = run(&mut ours);
            assert_eq!(
                planted.ran(),
                Vec::<String>::new(),
                "{named_by:?}: git {args:?} ran what the repository names"
            );
            let theirs = run(&mut theirs);
            assert!(
                ours.status.success(),
                "{named_by:?}: git {args:?} failed: {}",
                String::from_utf8_lossy(&ours.stderr)
            );
            assert_eq!(
                String::from_utf8_lossy(&ours.stdout),
                String::from_utf8_lossy(&theirs.stdout),
                "{named_by:?}: git {args:?} (isolated on the planted repository, then plain on its twin)"
            );
            assert_eq!(ours.status.code(), theirs.status.code(), "git {args:?}");
        }
        // The put-back wrote the files as they were saved.
        assert_eq!(std::fs::read(repo.file("a.txt")).unwrap(), b"alpha\n");
        assert_eq!(std::fs::read(repo.file("d.txt")).unwrap(), b"delta\n");
        assert!(!repo.file("new.txt").exists() && !repo.file("newdir").exists());

        // An object that is not there is not fetched from the promisor
        // remote the repository names.
        let isolated = repo.isolated();
        let missing = run(isolated
            .command()
            .args(["cat-file", "-p", "HEAD~2:gone.txt"]));
        assert!(!missing.status.success());
        assert_eq!(planted.ran(), Vec::<String>::new());

        // The fixture works: the same settings run their programs for plain
        // git with the options the runtime passed before. A stand-in is no
        // filter process, so git gives up at the file that names one, after
        // the files before it.
        let control = planted_repository(&temp.path().join("control"), &planted, named_by);
        let control_index = own_index(&control, "control-index");
        let before: &[(&[&str], bool, &[&str])] = &[
            (STATUS, false, &["clean"]),
            (&["diff"], false, &["clean"]),
            (
                &["diff", "HEAD~1", "HEAD"],
                false,
                &["diff-driver", "diff-external"],
            ),
            (&["cat-file", "--filters", "HEAD:a.txt"], false, &["smudge"]),
            (
                add,
                true,
                &[
                    "clean",
                    "included-clean",
                    "attributes-file-clean",
                    "by-tree-clean",
                    "process",
                ],
            ),
            (REMERGE, false, &["merge-driver"]),
            (&["log", "-p", "-1"], false, &["textconv", "gpg"]),
            (
                &["cat-file", "-p", "HEAD~2:gone.txt"],
                false,
                &["uploadpack"],
            ),
            (
                &[
                    "--literal-pathspecs",
                    "restore",
                    "--worktree",
                    "--staged",
                    "--",
                    "a.txt",
                    "d.txt",
                ],
                false,
                &["smudge"],
            ),
        ];
        let assert_ran = |args: &[&str], roles: &[&str]| {
            for role in roles {
                assert!(
                    planted.ran().iter().any(|ran| ran == role),
                    "{named_by:?}: plain git {args:?} ran {:?}, not the planted {role}",
                    planted.ran()
                );
            }
        };
        for (args, on_an_index_of_its_own, roles) in before {
            if *args == REMERGE && !knows_remerge {
                continue;
            }
            planted.forget();
            let mut command = control.plain();
            command
                .args(TODAY)
                .env("GIT_OPTIONAL_LOCKS", "0")
                .args(*args);
            if *on_an_index_of_its_own {
                command.env("GIT_INDEX_FILE", &control_index);
            }
            run(&mut command);
            assert_ran(args, roles);
        }
        // And with no option at all, as the scaffold and the pre-observation
        // ran git, the file monitor and a hook run too.
        planted.forget();
        std::fs::copy(control.git_entry.join("index"), &control_index).unwrap();
        write(&control.file("another.txt"), "another\n");
        let unpinned: &[&str] = &["add", "-A", "--", "another.txt"];
        run(control
            .plain()
            .env("GIT_INDEX_FILE", &control_index)
            .args(unpinned));
        assert_ran(unpinned, &["fsmonitor", "hook-post-index-change"]);
    }
}

/// An isolated status is the plain status of an ordinary repository, byte
/// for byte, in every state a status tells apart: for the canonical layout
/// and for a folder's own `.git`, whose config may not move the work tree.
#[test]
fn an_isolated_status_is_the_plain_status_of_an_ordinary_repository() {
    let temp = tempfile::tempdir().unwrap();
    let elsewhere = temp.path().join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    for (what, repo) in [
        ("canonical", canonical(&temp.path().join("canonical"))),
        ("a folder's own .git", own(&temp.path().join("own"))),
    ] {
        unsettle(&repo);
        repo.git(&["config", "core.worktree", elsewhere.to_str().unwrap()]);
        let isolated = repo.isolated();
        let status = assert_same(&repo, &isolated, STATUS, what);
        let listed = String::from_utf8_lossy(&status.stdout).to_string();
        // The fixture is in the states it means to be in.
        for entry in [
            "UU a.txt",
            " M b.txt",
            " D d.txt",
            "A  staged.txt",
            " A later.txt",
            " M crlf.txt",
            " M latin.txt",
            "?? link",
            "?? new.txt",
            "?? vendor/lib/",
        ] {
            assert!(
                listed.split('\0').any(|line| line == entry),
                "{what}: no {entry:?} in {listed:?}"
            );
        }
        for kept_out in ["x.log", "local-only", ".instafy/space.json"] {
            assert!(
                !listed.split('\0').any(|line| line.ends_with(kept_out)),
                "{what}: {kept_out} is listed in {listed:?}"
            );
        }
        assert_same(&repo, &isolated, &["status"], what);
        assert_same(&repo, &isolated, &["status", "--short", "--branch"], what);
    }
}

/// The layouts plain git accepts for the workspace's own repository read the
/// same through the isolated builder: a linked work tree, a `.git` that is a
/// link to a folder or a file that names one, an object store that is a
/// link, a split index, a repository with no commit, a shallow clone, a
/// config with a setting that is not UTF-8, exclude rules git goes on without,
/// and the reftable and sha256 formats where this git can make them.
#[test]
fn an_isolated_git_reads_every_layout_plain_git_accepts() {
    let temp = tempfile::tempdir().unwrap();
    let at = |name: &str| temp.path().join(name);
    let check = |what: &str, repo: &Repo| {
        let isolated = repo.isolated();
        let status = assert_same(repo, &isolated, STATUS, what);
        assert!(status.status.success(), "{what}: the status failed");
        let listed = String::from_utf8_lossy(&status.stdout).to_string();
        assert!(
            listed.contains(" M a.txt\0") && listed.contains("?? new.txt\0"),
            "{what}: {listed:?}"
        );
        assert!(
            !listed.contains("x.log") && !listed.contains("local-only"),
            "{what}: {listed:?}"
        );
    };

    // A linked work tree: the folder's `.git` is a file, and its branch and
    // its exclude rules are in the repository it belongs to.
    let main = own(&at("main"));
    let linked = at("linked");
    main.git(&[
        "worktree",
        "add",
        "-q",
        "-b",
        "side",
        linked.to_str().unwrap(),
    ]);
    let linked = Repo {
        git_entry: linked.join(".git"),
        work_tree: linked,
    };
    assert!(linked.git_entry.is_file());
    touch_up(&linked);
    check("a linked work tree", &linked);
    assert_same_answer(
        &linked,
        &linked.isolated(),
        &["rev-parse", "--abbrev-ref", "HEAD"],
        "a linked work tree",
    );

    // A `.git` that is a link to a folder kept elsewhere.
    let through_a_link = own(&at("through-a-link"));
    std::fs::rename(&through_a_link.git_entry, at("kept-by-link.git")).unwrap();
    std::os::unix::fs::symlink(at("kept-by-link.git"), &through_a_link.git_entry).unwrap();
    touch_up(&through_a_link);
    check("a .git that is a link", &through_a_link);

    // A `.git` file that names a folder, by a path from where the file is.
    let through_a_file = own(&at("through-a-file"));
    std::fs::rename(&through_a_file.git_entry, at("kept-by-file.git")).unwrap();
    write(&through_a_file.git_entry, "gitdir: ../kept-by-file.git\n");
    touch_up(&through_a_file);
    check("a .git file", &through_a_file);

    // An object store that is a link.
    let linked_objects = own(&at("linked-objects"));
    let objects = linked_objects.git_entry.join("objects");
    std::fs::rename(&objects, at("objects-elsewhere")).unwrap();
    std::os::unix::fs::symlink(at("objects-elsewhere"), &objects).unwrap();
    touch_up(&linked_objects);
    check("an object store that is a link", &linked_objects);

    // A split index.
    let split = canonical(&at("split"));
    split.git(&["update-index", "--split-index"]);
    write(&split.file("b.txt"), "beta staged\n");
    split.git(&["add", "--", "b.txt"]);
    touch_up(&split);
    assert!(
        std::fs::read_dir(&split.git_entry)
            .unwrap()
            .any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("sharedindex.")),
        "the fixture has no shared index"
    );
    check("a split index", &split);

    // No commit yet.
    let unborn = canonical_without_a_commit(&at("unborn"));
    write(&unborn.file("first.txt"), "first\n");
    let isolated = unborn.isolated();
    let status = assert_same(&unborn, &isolated, STATUS, "no commit yet");
    assert!(String::from_utf8_lossy(&status.stdout).contains("?? first.txt\0"));
    let head = assert_same(
        &unborn,
        &isolated,
        &["rev-parse", "--verify", "-q", "HEAD"],
        "no commit yet",
    );
    assert!(!head.status.success());

    // A shallow clone: without the list of its cut-off commits git cannot
    // walk its history.
    let source = own(&at("source"));
    for line in ["two\n", "three\n"] {
        write(&source.file("b.txt"), line);
        source.git(&["commit", "-q", "-am", line.trim()]);
    }
    let shallow = at("shallow");
    git(
        temp.path(),
        &[
            "clone",
            "-q",
            "--depth",
            "1",
            &format!("file://{}", source.work_tree.display()),
            shallow.to_str().unwrap(),
        ],
    );
    let shallow = Repo {
        git_entry: shallow.join(".git"),
        work_tree: shallow,
    };
    assert!(shallow.git_entry.join("shallow").is_file());
    write(&shallow.git_entry.join("info/exclude"), "local-only\n");
    touch_up(&shallow);
    check("a shallow clone", &shallow);
    let isolated = shallow.isolated();
    let count = assert_same(
        &shallow,
        &isolated,
        &["rev-list", "--count", "HEAD"],
        "a shallow clone",
    );
    assert_eq!(String::from_utf8_lossy(&count.stdout), "1\n");

    // A setting that is not UTF-8, as an older program wrote a name.
    let latin = own(&at("latin"));
    let config = latin.git_entry.join("config");
    let mut settings = std::fs::read(&config).unwrap();
    settings.extend_from_slice(b"[user]\n\tname = Jos\xe9\n\temail = jose@example.invalid\n");
    write(&config, settings);
    touch_up(&latin);
    check("a setting that is not UTF-8", &latin);
    let carried = printed(latin.isolated().command().args(["config", "--list"]));
    assert!(
        carried.contains("user.email=jose@example.invalid") && !carried.contains("user.name"),
        "{carried}"
    );

    // Exclude rules git goes on without: a file linked to `/dev/null`, and one
    // it may not read (root may read it all the same).
    let no_rules = own(&at("no-rules"));
    let exclude = no_rules.git_entry.join("info").join("exclude");
    touch_up(&no_rules);
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&exclude, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    let what = "exclude rules git may not read";
    assert_same_answer(&no_rules, &no_rules.isolated(), STATUS, what);
    std::fs::remove_file(&exclude).unwrap();
    std::os::unix::fs::symlink("/dev/null", &exclude).unwrap();
    let what = "exclude rules linked to /dev/null";
    let status = assert_same(&no_rules, &no_rules.isolated(), STATUS, what);
    assert!(String::from_utf8_lossy(&status.stdout).contains("?? local-only\0"));

    // Other formats of refs and of object names.
    for (what, folder, option) in [
        ("the reftable format", "reftable", "--ref-format=reftable"),
        ("the sha256 format", "sha256", "--object-format=sha256"),
    ] {
        let Some(repo) = own_with(&at(folder), &[option]) else {
            eprintln!("skipped: this git cannot make a repository in {what}");
            continue;
        };
        touch_up(&repo);
        check(what, &repo);
        assert_same_answer(&repo, &repo.isolated(), &["rev-parse", "HEAD"], what);
    }
}

/// git reads a repository's refs from its real git folder whatever folder
/// the rest is shared from. Nothing documents that, and the isolated builder
/// leans on it: every branch and remote-tracking ref answers, loose or
/// packed, and a branch that moved after the repository was opened is read
/// where it is now.
#[test]
fn an_isolated_git_reads_refs_from_the_real_git_folder() {
    let temp = tempfile::tempdir().unwrap();
    let repo = canonical(temp.path());
    repo.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    repo.git(&["branch", "side"]);
    repo.git(&[
        "config",
        "remote.origin.url",
        "https://git.example.invalid/space.git",
    ]);
    repo.git(&[
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
    ]);
    write(&repo.file("b.txt"), "beta two\n");
    repo.git(&["commit", "-q", "-am", "second"]);

    let isolated = repo.isolated();
    let read = |what: &str| {
        for args in [
            &["branch", "-a"][..],
            &["rev-parse", "HEAD"],
            &["rev-parse", "side"],
            &["rev-parse", "origin/main"],
            &["rev-parse", "refs/remotes/origin/main"],
            &["remote", "-v"],
            &["for-each-ref", "--format=%(refname) %(objectname)"],
            &["log", "--oneline", "-1", "origin/main"],
        ] {
            assert_same_answer(&repo, &isolated, args, what);
        }
    };
    read("loose refs");

    // The branch moves on: the repository that was opened before reads it
    // where it is now, not where a copy of it was.
    write(&repo.file("b.txt"), "beta three\n");
    repo.git(&["commit", "-q", "-am", "third"]);
    let head = printed(isolated.command().args(["rev-parse", "HEAD"]));
    assert_eq!(head, repo.git(&["rev-parse", "HEAD"]));

    repo.git(&["pack-refs", "--all"]);
    assert!(!repo.git_entry.join("refs/heads/main").exists());
    read("packed refs");
    let opened_later = repo.isolated();
    for args in [&["rev-parse", "HEAD"][..], &["branch", "-a"]] {
        assert_same_answer(
            &repo,
            &opened_later,
            args,
            "opened after the refs were packed",
        );
    }
}

/// A put-back through the isolated builder leaves the files, the index and
/// the status that plain git leaves in the same repository with nothing
/// planted, and no index lock.
#[test]
fn an_isolated_restore_and_clean_leave_what_plain_git_leaves() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    let twin = unplanted_twin(&temp.path().join("twin"), NamedBy::TheGitFolder);
    for side in [&repo, &twin] {
        write(&side.file("a.txt"), "ALPHA, and longer than it was\n");
        write(&side.file("keep.txt"), "not asked for\n");
    }
    planted.forget();

    let restore: &[&str] = &[
        "--literal-pathspecs",
        "restore",
        "--worktree",
        "--staged",
        "--",
        "a.txt",
        "d.txt",
        "staged.txt",
    ];
    let clean: &[&str] = &[
        "--literal-pathspecs",
        "clean",
        "-fd",
        "--",
        "new.txt",
        "newdir",
    ];
    for args in [restore, clean] {
        let isolated = repo.isolated();
        let ours = run(isolated.command().args(args));
        let theirs = run(twin.plain().args(TODAY).args(args));
        assert!(
            ours.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&ours.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&ours.stdout),
            String::from_utf8_lossy(&theirs.stdout),
            "git {args:?}"
        );
        assert_eq!(ours.status.code(), theirs.status.code(), "git {args:?}");
    }
    assert_eq!(planted.ran(), Vec::<String>::new());

    assert_eq!(
        files(&repo.work_tree, &[".instafy"]),
        files(&twin.work_tree, &[".instafy"])
    );
    assert_eq!(std::fs::read(repo.file("a.txt")).unwrap(), b"alpha\n");
    assert!(!repo.file("staged.txt").exists() && repo.file("keep.txt").exists());
    // The index, read with nothing of the repository's able to run.
    let index = |side: &Repo| {
        side.git(&[
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "ls-files",
            "--stage",
        ])
    };
    assert_eq!(index(&repo), index(&twin));
    let status = run(repo
        .isolated()
        .command()
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(STATUS));
    let twin_status = run(twin
        .plain()
        .args(TODAY)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(STATUS));
    assert_eq!(
        String::from_utf8_lossy(&status.stdout),
        String::from_utf8_lossy(&twin_status.stdout)
    );
    assert!(!repo.git_entry.join("index.lock").exists());
    assert_eq!(planted.ran(), Vec::<String>::new());
}

/// On a disk that does not tell letter case apart, a file whose name changed
/// only in case is not a new file. git knows the disk from a setting of the
/// repository, which has to come along.
#[test]
fn a_case_only_rename_is_not_a_new_file_to_an_isolated_status() {
    let temp = tempfile::tempdir().unwrap();
    write(&temp.path().join("probe"), "");
    if !temp.path().join("PROBE").exists() {
        eprintln!("skipped: this disk tells letter case apart");
        return;
    }
    let repo = canonical(&temp.path().join("space"));
    std::fs::rename(repo.file("a.txt"), repo.file("renaming")).unwrap();
    std::fs::rename(repo.file("renaming"), repo.file("A.txt")).unwrap();
    let isolated = repo.isolated();
    let status = assert_same(&repo, &isolated, STATUS, "a case-only rename");
    let listed = String::from_utf8_lossy(&status.stdout).to_ascii_lowercase();
    assert!(!listed.contains("a.txt"), "{listed:?}");
}

/// A repository says in its config how a changed file is told by its times
/// (`core.checkStat`, `core.trustctime`). A copy of a folder says so, since
/// its files have new inodes and change times: with the two settings neither
/// plain git nor an isolated one reads a file again that kept its size and
/// modification time, and without them both read it and list it as changed.
/// The settings name no program, and have to come along.
#[test]
fn an_isolated_git_tells_a_changed_file_by_its_times_as_the_repository_says() {
    let temp = tempfile::tempdir().unwrap();
    let old = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    let at_the_old_time = |path: &Path| {
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    };
    for by_size_and_time in [true, false] {
        let repo = canonical(
            &temp
                .path()
                .join(format!("by-size-and-time-{by_size_and_time}")),
        );
        if by_size_and_time {
            repo.git(&["config", "core.checkStat", "minimal"]);
            repo.git(&["config", "core.trustctime", "false"]);
        }
        at_the_old_time(&repo.file("a.txt"));
        repo.git(&["update-index", "-q", "--refresh"]);
        // Another file of the same size and time takes its place.
        write(&repo.file("a.txt.new"), "ALPHA\n");
        at_the_old_time(&repo.file("a.txt.new"));
        std::fs::rename(repo.file("a.txt.new"), repo.file("a.txt")).unwrap();

        let isolated = repo.isolated();
        let carried = printed(isolated.command().args(["config", "--list"]));
        assert_eq!(
            carried.contains("core.checkstat=minimal") && carried.contains("core.trustctime=false"),
            by_size_and_time,
            "{carried}"
        );
        let status = assert_same(&repo, &isolated, STATUS, "a file with the times it had");
        assert_eq!(
            String::from_utf8_lossy(&status.stdout).contains(" M a.txt\0"),
            !by_size_and_time,
            "by size and time alone: {by_size_and_time}"
        );
    }
}

/// The settings an isolated git carries mean what they mean to plain git: a
/// remote has the name it was given, letter case included, its addresses are
/// in the order they are written, and the last of a setting written twice
/// counts, also when the work tree has a config of its own that says it.
#[test]
fn an_isolated_git_takes_a_setting_as_plain_git_does() {
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    let config = repo.git_entry.join("config");
    let add = |settings: &str| {
        let text = std::fs::read_to_string(&config).unwrap();
        write(&config, format!("{text}{settings}"));
    };
    add("[remote \"Upstream\"]
\turl = https://second.example.invalid/space.git
\turl = https://first.example.invalid/space.git
\tfetch = +refs/heads/*:refs/remotes/Upstream/*
\tpushurl = https://push.example.invalid/space.git
[remote \"a \\\"quoted\\\" name\"]
\turl = https://third.example.invalid/space.git
[core]
\tfilemode = false
\tfilemode = true
");
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(repo.file("b.txt"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    let changed_mode = |what: &str| {
        let status = assert_same(&repo, &repo.isolated(), STATUS, what);
        String::from_utf8_lossy(&status.stdout).contains(" M b.txt\0")
    };
    let isolated = repo.isolated();
    for args in [
        &["remote", "-v"][..],
        &["remote", "get-url", "--all", "Upstream"],
        &["config", "--get-all", "remote.Upstream.fetch"],
        &["config", "--get", "core.filemode"],
    ] {
        assert_same_answer(&repo, &isolated, args, "settings written twice");
    }
    assert!(changed_mode("the last of a setting written twice"));

    // The work tree's own config counts after the shared one, and not at all
    // unless the shared one says there is one. It says nothing about the
    // repository's format.
    write(
        &repo.git_entry.join("config.worktree"),
        "[core]\n\tfilemode = false\n\trepositoryformatversion = 7\n[extensions]\n\tobjectFormat = sha256\n",
    );
    assert!(changed_mode("a config of the work tree's own that is off"));
    add("[extensions]\n\tworktreeConfig\n");
    assert!(!changed_mode("a config of the work tree's own"));
}

/// A sparse checkout, whose folder leaves out files the index holds, reads as
/// plain git reads it, whether the repository's config says so or the work
/// tree's own. A file that a command wrote where one is left out is a change
/// like any other for a git that lists such files (2.36 and later).
#[test]
fn an_isolated_git_reads_a_sparse_checkout_as_plain_git_does() {
    let temp = tempfile::tempdir().unwrap();
    for (what, scope) in [
        ("in-the-config", "--local"),
        ("in-the-work-trees-own", "--worktree"),
    ] {
        let repo = own(&temp.path().join(what));
        if scope == "--worktree" {
            repo.git(&["config", "extensions.worktreeConfig", "true"]);
        }
        for setting in ["core.sparseCheckout", "core.sparseCheckoutCone"] {
            repo.git(&["config", scope, setting, "true"]);
        }
        write(&repo.git_entry.join("info/sparse-checkout"), "/*\n!/*/\n");
        repo.git(&["read-tree", "-mu", "HEAD"]);
        assert!(repo.file("a.txt").exists() && !repo.file("sub/c.txt").exists());
        touch_up(&repo);
        write(&repo.file("sub/c.txt"), "written by a command\n");
        write(&repo.file("sub/new.txt"), "new\n");

        let isolated = repo.isolated();
        for args in [
            STATUS,
            &["status"],
            &["diff", "--name-only"],
            &["ls-files", "-t"],
        ] {
            assert_same_answer(&repo, &isolated, args, what);
        }
        for setting in ["core.sparseCheckout", "core.sparseCheckoutCone"] {
            assert_same_answer(&repo, &isolated, &["config", "--get", setting], what);
        }
    }
}

/// The line endings that the repository's config asks for, or the work tree's
/// own, are the ones plain git gives a file and expects of it. A file that
/// nobody changed, and that only has another time, is not listed though git
/// stored it with other line endings, and a changed one is.
#[test]
fn an_isolated_git_reads_line_endings_as_plain_git_does() {
    let temp = tempfile::tempdir().unwrap();
    for (setting, value) in [
        ("core.autocrlf", "true"),
        ("core.autocrlf", "input"),
        ("core.eol", "crlf"),
    ] {
        for scope in ["--local", "--worktree"] {
            let what = format!("{setting}={value}{scope}");
            let repo = own(&temp.path().join(&what));
            if scope == "--worktree" {
                repo.git(&["config", "extensions.worktreeConfig", "true"]);
            }
            repo.git(&["config", scope, setting, value]);
            write(&repo.file(".gitattributes"), "text*.txt text\n");
            let (same, changed) = (["same.txt", "text.txt"], ["changed.txt", "text-2.txt"]);
            for name in [same, changed].concat() {
                write(&repo.file(name), "one\r\ntwo\r\n");
                repo.git(&["add", "--", name]);
            }
            repo.git(&["commit", "-q", "-m", "line endings"]);
            for (names, contents) in [(same, "one\r\ntwo\r\n"), (changed, "ONE\r\ntwo\r\n")] {
                for name in names {
                    rewrite_for_a_second_look(&repo.file(name), contents);
                }
            }

            let isolated = repo.isolated();
            let status = assert_same(&repo, &isolated, STATUS, &what);
            assert_eq!(
                String::from_utf8_lossy(&status.stdout),
                " M changed.txt\0 M text-2.txt\0?? .gitattributes\0",
                "{what}"
            );
            for args in [
                &["diff"][..],
                &["cat-file", "--filters", "HEAD:changed.txt"],
                &["cat-file", "--filters", "HEAD:text-2.txt"],
            ] {
                assert_same_answer(&repo, &isolated, args, &what);
            }
        }
    }
}

/// An index that an isolated git writes anew can be read and written by those
/// with whom the repository says it is shared, whatever this process gives a
/// new file.
#[test]
fn an_isolated_git_writes_an_index_for_those_who_share_the_repository() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    repo.git(&["config", "core.sharedRepository", "0660"]);
    let index = repo.git_entry.join("index");
    let isolated = repo.isolated();
    for (name, mut command) in [
        ("plain.txt", repo.plain()),
        ("isolated.txt", isolated.command()),
    ] {
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o600)).unwrap();
        write(&repo.file(name), "new\n");
        printed(command.args(["add", "--", name]));
        let mode = std::fs::metadata(&index).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o660, "{name}");
    }
}

/// A branch's upstream reads as plain git reads it, with how far the branch is
/// ahead of it and behind it: also for a branch whose name holds dots, a slash
/// and capital letters, and in a clone of a single branch, whose remote is
/// fetched as that branch alone.
#[test]
fn an_isolated_git_knows_a_branchs_upstream_as_plain_git_does() {
    let temp = tempfile::tempdir().unwrap();
    let source = own(&temp.path().join("source"));
    let address = format!("file://{}", source.work_tree.display());
    for branch in ["main", "Feature/v1.2.Fix"] {
        source.git(&["checkout", "-q", "-B", branch]);
        let clones = ["--no-single-branch", "--single-branch"].map(|branches| {
            let folder = format!("{}{branches}", branch.replace('/', "-"));
            let clone = ["clone", "-q", branches, "-b", branch, &address, &folder];
            git(temp.path(), &clone);
            let work_tree = temp.path().join(folder);
            let git_entry = work_tree.join(".git");
            Repo {
                work_tree,
                git_entry,
            }
        });
        source.git(&["commit", "-q", "--allow-empty", "-m", "theirs"]);
        for repo in clones {
            let what = repo.work_tree.file_name().unwrap().to_string_lossy();
            repo.git(&["fetch", "-q"]);
            repo.git(&["commit", "-q", "--allow-empty", "-m", "ours"]);
            let isolated = repo.isolated();
            let short = ["status", "--short", "--branch"];
            let status = assert_same(&repo, &isolated, &short, &what);
            assert_eq!(
                String::from_utf8_lossy(&status.stdout),
                format!("## {branch}...origin/{branch} [ahead 1, behind 1]\n"),
                "{what}"
            );
            for args in [
                &["status"][..],
                &["branch", "-vv"],
                &["rev-parse", "--abbrev-ref", "@{u}"],
                &["log", "--oneline", "@{u}..HEAD"],
            ] {
                assert_same_answer(&repo, &isolated, args, &what);
            }
        }
    }
}

/// One of every kind of setting that names a program, a file with more
/// settings or attributes, or another place, and some that would change what
/// git prints or refuses, next to the settings an isolated git is given.
const EVERY_KIND_OF_SETTING: &str = r#"
[alias]
	status = !planted
[branch "main"]
	description = planted
	merge = refs/heads/main
	mergeOptions = --strategy=planted
	pushRemote = planted
	rebase = merges
	remote = origin
[browser "planted"]
	cmd = planted
[core]
	alternateRefsCommand = planted
	askPass = planted
	attributesFile = planted
	autocrlf = true
	checkStat = minimal
	editor = planted
	eol = crlf
	excludesFile = planted
	fsmonitor = planted
	gitProxy = planted
	hooksPath = planted
	pager = planted
	safecrlf = true
	sharedRepository = group
	sparseCheckout = true
	sparseCheckoutCone = false
	sshCommand = planted
	trustctime = false
	worktree = /planted
[credential]
	helper = planted
[credential "https://git.example.invalid"]
	helper = planted
[diff]
	external = planted
	orderFile = planted
[diff "planted"]
	command = planted
	textconv = planted
[difftool "planted"]
	cmd = planted
[filter "planted"]
	clean = planted
	process = planted
	required = true
	smudge = planted
[gpg]
	program = planted
[gpg "ssh"]
	defaultKeyCommand = planted
	program = planted
[hook "planted"]
	command = planted
	event = reference-transaction
[include]
	path = planted
[includeIf "gitdir:/"]
	path = /planted
[interactive]
	diffFilter = planted
[log]
	showSignature = true
[merge "planted"]
	driver = planted
[mergetool "planted"]
	cmd = planted
[pager]
	log = planted
[protocol]
	allow = always
[protocol "ext"]
	allow = always
[remote "origin"]
	fetch = +refs/heads/*:refs/heads/*
	promisor = true
	proxy = planted
	pushurl = https://push.example.invalid/space.git
	receivepack = planted
	uploadpack = planted
	url = https://git.example.invalid/space.git
	vcs = planted
[sequence]
	editor = planted
[status]
	submoduleSummary = true
[submodule "planted"]
	update = !planted
[tar "planted"]
	command = planted
[trailer "planted"]
	cmd = planted
	command = planted
[uploadpack]
	packObjectsHook = planted
[url "ext::planted "]
	insteadOf = https://
	pushInsteadOf = https://
[user]
	email = someone@example.invalid
	name = Someone
	signingKey = planted
"#;

/// The config an isolated git reads holds the settings it is to be given, each
/// of them data, from the repository's config and from the work tree's own, and
/// nothing else that is written there.
#[test]
fn an_isolated_git_is_given_no_setting_that_names_a_program() {
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    let format = "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin\n\tworktreeConfig = true\n";
    write(
        &repo.git_entry.join("config"),
        format!("{format}{EVERY_KIND_OF_SETTING}"),
    );
    write(
        &repo.git_entry.join("config.worktree"),
        format!("{format}{EVERY_KIND_OF_SETTING}"),
    );

    let isolated = repo.isolated();
    let config = isolated.common_dir.path().join("config");
    let file = ["config", "--file", config.to_str().unwrap(), "--list"];
    let kept = git(temp.path(), &file);
    let of_each = [
        "branch.main.merge=refs/heads/main",
        "branch.main.remote=origin",
        "core.autocrlf=true",
        "core.checkstat=minimal",
        "core.eol=crlf",
        "core.sharedrepository=group",
        "core.sparsecheckout=true",
        "core.sparsecheckoutcone=false",
        "core.trustctime=false",
        "remote.origin.fetch=+refs/heads/*:refs/heads/*",
        "remote.origin.pushurl=https://push.example.invalid/space.git",
        "remote.origin.url=https://git.example.invalid/space.git",
        "user.email=someone@example.invalid",
        "user.name=Someone",
    ];
    let expected = [&["core.repositoryformatversion=1"], &of_each[..], &of_each].concat();
    assert_eq!(kept.lines().collect::<Vec<_>>(), expected);
    // What a caller can take from the home or the system config instead, and nothing else.
    let other = own(&temp.path().join("other")).isolated();
    for (key, value) in [
        ("core.excludesfile", Some("planted")),
        ("core.autocrlf", Some("true")),
        ("core.eol", Some("crlf")),
        ("core.editor", None),
    ] {
        assert_eq!(isolated.own_setting(key), value, "{key}");
        assert_eq!(other.own_setting(key), None, "{key}");
    }
}

/// A setting that says how git treats files is given in the forms git knows,
/// and left out with any other value.
#[test]
fn an_isolated_git_is_given_a_setting_in_the_forms_git_knows() {
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    for (written, given) in [
        ("autocrlf", "core.autocrlf=true"),
        ("autocrlf = Input", "core.autocrlf=input"),
        ("autocrlf = off", "core.autocrlf=false"),
        ("autocrlf = sometimes", ""),
        ("eol = CRLF", "core.eol=crlf"),
        ("eol = lf", "core.eol=lf"),
        ("eol = native", "core.eol=native"),
        ("eol = cr", ""),
        ("sharedRepository", "core.sharedrepository=true"),
        ("sharedRepository = 2", "core.sharedrepository=2"),
        ("sharedRepository = 0640", "core.sharedrepository=0640"),
        ("sharedRepository = 0440", ""),
        ("sharedRepository = everyone", ""),
    ] {
        let config = repo.git_entry.join("config");
        write(&config, format!("[core]\n\t{written}\n"));
        let isolated = repo.isolated();
        let file = isolated.common_dir.path().join("config");
        let list = ["config", "--file", file.to_str().unwrap(), "--list"];
        assert_eq!(git(temp.path(), &list), given, "{written}");
    }
}

/// A status through the isolated builder, run as the runtime runs it, leaves
/// every file of the real git folder as it was, with programs planted or
/// not.
#[test]
fn an_isolated_status_changes_nothing_in_the_git_folder() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    planted.forget();
    let before = files(&repo.git_entry, &[]);
    let isolated = repo.isolated();
    let status = run(isolated
        .command()
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(STATUS));
    assert!(status.status.success());
    assert!(String::from_utf8_lossy(&status.stdout).contains(" M a.txt\0"));
    drop(isolated);
    assert_eq!(files(&repo.git_entry, &[]), before);
    assert_eq!(planted.ran(), Vec::<String>::new());
}

/// The folder git shares its settings from is the runtime's own: outside the
/// work tree, closed to other users, holding only what was written as data,
/// and gone with the value. A temporary folder inside the work tree is
/// refused, and nothing is made there.
#[test]
fn the_temporary_folder_is_outside_the_work_tree_and_goes_with_the_value() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    repo.git(&["config", "user.name", "Someone"]);
    repo.git(&["config", "core.worktree", temp.path().to_str().unwrap()]);

    let isolated = repo.isolated();
    let common = isolated.common_dir.path().to_path_buf();
    assert!(common.is_dir());
    assert!(!common
        .canonicalize()
        .unwrap()
        .starts_with(repo.work_tree.canonicalize().unwrap()));
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&common).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }
    // Only a config, the exclude rules and the branch HEAD is on.
    let holds = files(&common, &[]);
    assert_eq!(
        holds.keys().map(String::as_str).collect::<Vec<_>>(),
        [
            "config",
            "info/",
            "info/exclude",
            "refs/",
            "refs/heads/",
            "refs/heads/main",
        ]
    );
    assert_eq!(
        holds["info/exclude"],
        std::fs::read(repo.git_entry.join("info/exclude")).unwrap()
    );
    assert_eq!(
        String::from_utf8_lossy(&holds["refs/heads/main"]).trim(),
        repo.git(&["rev-parse", "HEAD"])
    );
    // The config holds settings that are data, and none that names a program
    // or another place.
    let config = common.join("config");
    let keys = git(
        temp.path(),
        &[
            "config",
            "--file",
            config.to_str().unwrap(),
            "--name-only",
            "--list",
        ],
    );
    let keys: Vec<&str> = keys.lines().collect();
    for carried in [
        "core.repositoryformatversion",
        "remote.origin.url",
        "user.name",
    ] {
        assert!(keys.contains(&carried), "no {carried} in {keys:?}");
    }
    for key in &keys {
        assert!(
            [
                "core.repositoryformatversion",
                "core.filemode",
                "core.logallrefupdates",
                "core.ignorecase",
                "core.precomposeunicode",
                "core.symlinks",
                "remote.origin.url",
                "user.name",
            ]
            .contains(key),
            "the isolated config holds {key}"
        );
    }
    // What git itself says it reads: its command line and that config.
    let read = printed(
        isolated
            .command()
            .args(["config", "--list", "--show-origin"]),
    );
    let mut from_the_config = 0;
    for line in read.lines() {
        let (origin, _) = line.split_once('\t').unwrap();
        if let Some(file) = origin.strip_prefix("file:") {
            assert_eq!(
                Path::new(file).canonicalize().unwrap(),
                config.canonicalize().unwrap()
            );
            from_the_config += 1;
        } else {
            assert_eq!(origin, "command line:", "git reads settings from {origin}");
        }
    }
    assert_eq!(from_the_config, keys.len());
    drop(isolated);
    assert!(!common.exists());

    // A temporary folder inside the work tree.
    let inside = repo.file("tmp");
    std::fs::create_dir_all(&inside).unwrap();
    let refused = IsolatedRepository::open_in(&repo.work_tree, &repo.git_entry, &inside);
    assert!(refused
        .unwrap_err()
        .to_string()
        .contains("inside the work tree"));
    let refused = IsolatedRepository::open_in(&repo.work_tree, &repo.git_entry, &repo.work_tree);
    assert!(refused.is_err());
    assert_eq!(std::fs::read_dir(&inside).unwrap().count(), 0);
    let outside = temp.path().join("runtime-tmp");
    std::fs::create_dir_all(&outside).unwrap();
    let opened = IsolatedRepository::open_in(&repo.work_tree, &repo.git_entry, &outside).unwrap();
    assert!(opened.common_dir.path().starts_with(&outside));
    assert_eq!(planted.ran(), Vec::<String>::new());
}

/// The temporary folder can be inside another repository, also inside one git
/// cannot read, and that one is not looked at.
#[test]
fn a_repository_above_the_temporary_folder_is_not_read() {
    let temp = tempfile::tempdir().unwrap();
    let repo = canonical(&temp.path().join("space"));
    touch_up(&repo);
    let above = own(&temp.path().join("above"));
    let temporary = above.file("tmp");
    std::fs::create_dir_all(&temporary).unwrap();
    write(&above.git_entry.join("config"), "[core\n");
    // The fixture works: plain git reading one file from there reads the
    // damaged repository first.
    let config = repo.git_entry.join("config");
    let one_file = ["config", "--file", config.to_str().unwrap(), "--list"];
    assert!(!run(plain(&temporary).args(one_file)).status.success());

    let isolated = IsolatedRepository::open_in(&repo.work_tree, &repo.git_entry, &temporary)
        .expect("the repository opens");
    assert_same_answer(&repo, &isolated, STATUS, "below a damaged repository");
}

/// What is not a repository plain git would read does not open: a config
/// git cannot parse, a format git does not know, a folder with no object
/// store, a `.git` file that names nothing, and no `.git` at all.
#[test]
fn what_plain_git_cannot_read_does_not_open() {
    let temp = tempfile::tempdir().unwrap();
    let open = |repo: &Repo| IsolatedRepository::open(&repo.work_tree, &repo.git_entry);

    let unparsable = canonical(&temp.path().join("unparsable"));
    assert!(open(&unparsable).is_ok());
    let config = unparsable.git_entry.join("config");
    let mut text = std::fs::read_to_string(&config).unwrap();
    text.push_str("[core\n\tthis is not a setting\n");
    write(&config, text);
    assert!(!run(unparsable.plain().args(STATUS)).status.success());
    let error = open(&unparsable).unwrap_err().to_string();
    assert!(error.contains("failed to inspect git config"), "{error}");

    let formats = canonical(&temp.path().join("formats"));
    touch_up(&formats);
    let config = formats.git_entry.join("config");
    let settings = std::fs::read_to_string(&config).unwrap();
    let read_as = |version: &str, extension: &str| {
        write(
            &config,
            format!("{settings}[core]\n\trepositoryformatversion = {version}\n[extensions]\n\t{extension}\n"),
        );
        let what = format!("version {version}, {extension}");
        let plain = run(formats.plain().args(STATUS)).status.success();
        assert_eq!(open(&formats).is_ok(), plain, "{what}");
        if plain {
            assert_same_answer(&formats, &open(&formats).unwrap(), STATUS, &what);
        }
        plain
    };
    // git takes no notice of an extension it does not know in version 0 alone.
    assert!(read_as("0", "madeUp = true"));
    assert!(!read_as("1", "madeUp = true"));
    assert!(!read_as("1", "refStorage = madeup"));
    assert!(!read_as("2", "noop = true"));
    for extension in [
        "noop = true",
        "partialClone = origin",
        "preciousObjects = true",
        "worktreeConfig = true",
    ] {
        assert!(read_as("1", extension), "{extension}");
    }

    let no_objects = canonical(&temp.path().join("no-objects"));
    std::fs::rename(
        no_objects.git_entry.join("objects"),
        temp.path().join("objects-taken-away"),
    )
    .unwrap();
    assert!(open(&no_objects).is_err());

    let names_nothing = own(&temp.path().join("names-nothing"));
    std::fs::remove_dir_all(&names_nothing.git_entry).unwrap();
    write(&names_nothing.git_entry, "gitdir: ../not-there.git\n");
    assert!(open(&names_nothing).is_err());
    write(&names_nothing.git_entry, "not a git file\n");
    assert!(open(&names_nothing).is_err());

    let no_repository = temp.path().join("no-repository");
    std::fs::create_dir_all(&no_repository).unwrap();
    assert!(IsolatedRepository::open(&no_repository, &no_repository.join(".git")).is_err());
    assert!(
        IsolatedRepository::open(&temp.path().join("not-there"), &unparsable.git_entry).is_err()
    );

    // A repository with no config at all is one plain git reads.
    let no_config = canonical(&temp.path().join("no-config"));
    std::fs::remove_file(no_config.git_entry.join("config")).unwrap();
    touch_up(&no_config);
    let isolated = open(&no_config).unwrap();
    let status = assert_same(&no_config, &isolated, STATUS, "no config");
    assert!(status.status.success());
}

/// The files taken from a git folder are read as data: a pipe in the place of
/// one, which would keep a reader waiting, and a file of an absurd size are
/// refused without being read.
#[test]
fn a_git_folders_file_that_is_no_file_or_far_too_large_does_not_open() {
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    repo.git(&["config", "extensions.worktreeConfig", "true"]);
    let refusal = || {
        IsolatedRepository::open(&repo.work_tree, &repo.git_entry)
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default()
    };
    for (name, limit) in [
        ("config", MAX_GIT_CONFIG_BYTES),
        ("config.worktree", MAX_GIT_CONFIG_BYTES),
        ("info/exclude", MAX_GIT_EXCLUDE_BYTES),
        ("shallow", MAX_GIT_SHALLOW_BYTES),
    ] {
        assert_eq!(refusal(), "", "before {name} is touched");
        let file = repo.git_entry.join(name);
        let before = std::fs::read(&file).ok();
        let _ = std::fs::remove_file(&file);
        assert!(Command::new("mkfifo")
            .arg(&file)
            .status()
            .expect("mkfifo is available on Unix")
            .success());
        assert!(refusal().contains("unsafe git metadata entry"), "{name}");
        std::fs::remove_file(&file).unwrap();
        // A sparse file, which takes no space on the disk.
        let large = std::fs::File::create(&file).unwrap();
        large.set_len(limit + 1).unwrap();
        assert!(refusal().contains("too large"), "{name}");
        std::fs::remove_file(&file).unwrap();
        if let Some(before) = before {
            write(&file, before);
        }
    }
}

/// A nested repository that the index lists as a submodule entry, with a
/// filter planted in its own config and an edit in its folder.
fn submodule_entry(repo: &Repo, path: &str, planted: &Planted) -> PathBuf {
    let nested = repo.file(path);
    std::fs::create_dir_all(&nested).unwrap();
    git(&nested, &["init", "-q", "-b", "main"]);
    write(&nested.join("in.txt"), "inner\n");
    git(&nested, &["add", "--", "in.txt"]);
    git(&nested, &["commit", "-q", "-m", "inner"]);
    repo.git(&["add", "--", path]);
    repo.git(&["commit", "-q", "-m", "a submodule entry"]);
    assert!(repo
        .git(&["ls-files", "--stage", "--", path])
        .starts_with("160000 "));
    git(
        &nested,
        &[
            "config",
            "filter.planted.clean",
            &planted.command("nested-clean"),
        ],
    );
    write(
        &nested.join(".git/info/attributes"),
        "*.txt filter=planted\n",
    );
    rewrite_for_a_second_look(&nested.join("in.txt"), "INNER\n");
    nested
}

/// A status starts no git inside a nested repository that the index lists as
/// a submodule entry: that git would read the nested repository's own
/// config. The flag the runtime's status passes holds whatever a
/// `.gitmodules` in the folder says, and the builder's own default covers a
/// status and a diff that pass no flag. A new commit in the nested
/// repository is still listed.
#[test]
fn a_submodule_entry_starts_no_git_in_the_nested_repository() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = canonical(&temp.path().join("space"));
    let nested = submodule_entry(&repo, "nested", &planted);
    let flagged: Vec<&str> = [STATUS, &["--ignore-submodules=dirty"]].concat();

    // The fixture works: plain git starts its own git there, which runs the
    // nested repository's filter.
    planted.forget();
    let plain_status = run(repo
        .plain()
        .args(TODAY)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(STATUS));
    assert!(String::from_utf8_lossy(&plain_status.stdout).contains(" M nested\0"));
    assert_eq!(
        planted.ran().first().map(String::as_str),
        Some("nested-clean")
    );
    planted.forget();

    let isolated = repo.isolated();
    let status = |args: &[&str]| {
        let output = run(isolated.command().env("GIT_OPTIONAL_LOCKS", "0").args(args));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).to_string()
    };
    for args in [&flagged[..], STATUS, &["diff"], &["diff", "HEAD"]] {
        assert!(!status(args).contains("nested"), "git {args:?}");
        assert_eq!(planted.ran(), Vec::<String>::new(), "git {args:?}");
    }

    // A `.gitmodules` that asks for the look inside does not get it from a
    // status that passes the flag.
    write(
        &repo.file(".gitmodules"),
        "[submodule \"nested\"]\n\tpath = nested\n\turl = ./nested\n\tignore = none\n",
    );
    assert!(!status(&flagged).contains("nested"));
    assert_eq!(planted.ran(), Vec::<String>::new());

    // A new commit in the nested repository is a change of the entry.
    git(
        &nested,
        &[
            "-c",
            "filter.planted.clean=",
            "commit",
            "-q",
            "-am",
            "inner second",
        ],
    );
    planted.forget();
    assert!(status(&flagged).contains(" M nested\0"));
    assert_eq!(planted.ran(), Vec::<String>::new());
}

/// The status of an untracked nested repository starts no git in a submodule
/// of that repository.
#[test]
fn the_status_of_a_nested_repository_starts_no_git_in_its_submodules() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let workspace = temp.path().join("workspace");
    let nested = own(&workspace.join("nested"));
    let deep = submodule_entry(&nested, "deep", &planted);
    write(&nested.file("a.txt"), "ALPHA changed\n");
    planted.forget();

    let status = list_untrusted_worktree_status(&workspace, &nested.work_tree).unwrap();
    assert_eq!(planted.ran(), Vec::<String>::new());
    assert_eq!(status.get("a.txt").map(String::as_str), Some(" M"));
    assert_eq!(status.get("deep"), None, "{status:?}");

    // A new commit in the submodule is still listed.
    git(
        &deep,
        &[
            "-c",
            "filter.planted.clean=",
            "commit",
            "-q",
            "-am",
            "deep second",
        ],
    );
    planted.forget();
    let status = list_untrusted_worktree_status(&workspace, &nested.work_tree).unwrap();
    assert_eq!(status.get("deep").map(String::as_str), Some(" M"));
    assert_eq!(planted.ran(), Vec::<String>::new());
}

/// The names of the variables that [`an_isolated_git_inherits_no_environment`]
/// sets for the run it starts, and that no git of the runtime may see.
const CANARIES: &[&str] = &[
    "CONTROLLER_ACCESS_TOKEN",
    "OPENAI_API_KEY",
    "HOME",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_INDEX_FILE",
];

/// Set for the run that [`an_isolated_git_inherits_no_environment`] starts.
const CANARY_RUN: &str = "INSTAFY_TEST_GIT_CANARIES";

/// The environment a git of the runtime's gives its children, printed by an
/// alias the test defines on the command line.
fn environment_of(command: &mut Command) -> BTreeMap<String, String> {
    printed(command.args(["-c", "alias.environment=!env", "environment"]))
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

/// A git of the runtime's gets a small environment of its own: no job
/// secret, no token, no home, and no git setting passed in through the
/// environment. The test runs once more in a process that holds such
/// variables.
#[test]
fn an_isolated_git_inherits_no_environment() {
    let temp = tempfile::tempdir().unwrap();
    let repo = canonical(&temp.path().join("space"));
    let isolated = repo.isolated();
    // The pinned git is given no repository, and finds none.
    let neutral = temp.path().join("neutral");
    std::fs::create_dir_all(&neutral).unwrap();
    let mut pinned = pinned_git_command_in(&neutral);
    let common = isolated.common_dir.path().canonicalize().unwrap();
    let git_dir = repo.git_entry.canonicalize().unwrap();
    for (what, environment) in [
        ("isolated", environment_of(&mut isolated.command())),
        ("pinned", environment_of(&mut pinned)),
    ] {
        for name in CANARIES {
            assert!(
                !environment.contains_key(*name),
                "the {what} git sees {name}"
            );
        }
        assert!(
            !environment.values().any(|value| value.contains("canary")),
            "the {what} git sees a canary: {environment:?}"
        );
        for (name, value) in [
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_CONFIG_SYSTEM", "/dev/null"),
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_ATTR_NOSYSTEM", "1"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_NO_LAZY_FETCH", "1"),
            ("GIT_ALLOW_PROTOCOL", "/"),
            ("GIT_EDITOR", ":"),
        ] {
            assert_eq!(
                environment.get(name).map(String::as_str),
                Some(value),
                "the {what} git: {name}"
            );
        }
        assert!(environment.contains_key("PATH"), "the {what} git");
        // Only the isolated git is given a repository, and it is its own.
        for (name, folder) in [("GIT_DIR", &git_dir), ("GIT_COMMON_DIR", &common)] {
            assert_eq!(
                environment
                    .get(name)
                    .map(|path| Path::new(path).canonicalize().unwrap()),
                (what == "isolated").then(|| folder.clone()),
                "the {what} git: {name}"
            );
        }
    }
    // A setting passed in through the environment is not one git reads.
    let leaked = run(isolated
        .command()
        .args(["config", "--get", "instafy.canary"]));
    assert!(!leaked.status.success());

    if std::env::var_os(CANARY_RUN).is_some() {
        return;
    }
    let again = Command::new(std::env::current_exe().unwrap())
        .args([
            "untrusted_git::isolated_tests::an_isolated_git_inherits_no_environment",
            "--exact",
        ])
        .env(CANARY_RUN, "1")
        .env("CONTROLLER_ACCESS_TOKEN", "canary-controller-token")
        .env("OPENAI_API_KEY", "canary-proxy-grant")
        .env("HOME", temp.path().join("canary-home"))
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "instafy.canary")
        .env("GIT_CONFIG_VALUE_0", "canary-setting")
        .env("GIT_DIR", temp.path().join("canary-git-dir"))
        .env("GIT_INDEX_FILE", temp.path().join("canary-index"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let output = format!(
        "{}{}",
        String::from_utf8_lossy(&again.stdout),
        String::from_utf8_lossy(&again.stderr)
    );
    assert!(again.status.success(), "{output}");
    assert!(output.contains("test result: ok. 1 passed;"), "{output}");
}

/// A pinned git works on the repository's real git folder: it reads and
/// writes the real config, and runs no hook or file monitor the repository
/// names.
#[test]
fn a_pinned_git_works_on_the_real_git_folder() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    repo.git(&["config", "user.name", "Someone"]);
    planted.forget();
    let pinned = || {
        let mut command = pinned_git_command();
        command
            .current_dir(&repo.work_tree)
            .arg("--git-dir")
            .arg(&repo.git_entry)
            .arg("--work-tree")
            .arg(&repo.work_tree);
        command
    };

    assert_eq!(
        printed(pinned().args(["config", "--get", "user.name"])),
        "Someone"
    );
    printed(pinned().args(["config", "core.checkStat", "minimal"]));
    assert!(std::fs::read_to_string(repo.git_entry.join("config"))
        .unwrap()
        .contains("checkStat = minimal"));
    assert_eq!(
        printed(pinned().args(["rev-parse", "--is-inside-work-tree"])),
        "true"
    );
    assert_eq!(printed(pinned().args(["ls-files", "--", "a.txt"])), "a.txt");
    assert_eq!(planted.ran(), Vec::<String>::new());

    // The fixture works: plain git listing the index asks the planted file
    // monitor.
    run(repo.plain().args(["ls-files", "--", "a.txt"]));
    assert!(
        planted.ran().iter().any(|role| role == "fsmonitor"),
        "{:?}",
        planted.ran()
    );
}

/// A commit made through the isolated builder is on the branch of the real git
/// folder, with the lines a commit leaves in the logs of the branch and of
/// `HEAD`, and no hook the repository has runs. Nothing documents that git
/// moves the ref there and not in the folder the rest is shared from.
#[test]
fn an_isolated_git_moves_a_ref_in_the_real_git_folder_and_runs_no_hook() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    planted.forget();
    let isolated = repo.isolated();
    let old = printed(isolated.command().args(["rev-parse", "--verify", "HEAD"]));
    let tree = printed(isolated.command().args(["write-tree"]));
    let new = printed(
        isolated
            .command()
            .env("GIT_AUTHOR_NAME", "Someone")
            .env("GIT_AUTHOR_EMAIL", "someone@example.invalid")
            .env("GIT_COMMITTER_NAME", "Someone")
            .env("GIT_COMMITTER_EMAIL", "someone@example.invalid")
            .args(["commit-tree", &tree, "-p", &old, "-m", "Space created"]),
    );
    let moved = ["update-ref", "-m", "commit: Space created", "HEAD"];
    printed(isolated.command().args(moved).args([&new, &old]));
    let holds = |file: &str| std::fs::read_to_string(repo.git_entry.join(file)).unwrap();
    assert_eq!(holds("refs/heads/main").trim(), new);
    for log in ["logs/HEAD", "logs/refs/heads/main"] {
        let line = holds(log).lines().last().unwrap().to_string();
        assert!(
            line.starts_with(&format!("{old} {new} ")) && line.ends_with("\tcommit: Space created"),
            "{log}: {line}"
        );
    }
    assert!(!isolated.common_dir.path().join("logs").exists());
    // A branch that is not where the caller saw it stays where it is.
    let again = run(isolated.command().args(moved).args([&old, &old]));
    assert!(!again.status.success());
    assert_eq!(holds("refs/heads/main").trim(), new);
    assert_eq!(planted.ran(), Vec::<String>::new());

    // The fixture works: plain git moving the same ref runs the planted hook.
    run(repo.plain().args(["update-ref", "HEAD", &old, &new]));
    assert!(
        planted
            .ran()
            .iter()
            .any(|role| role == "hook-reference-transaction"),
        "{:?}",
        planted.ran()
    );
}

/// The path of this process with a folder of planted transport helpers first.
fn path_with(helpers: &Path) -> std::ffi::OsString {
    let path = std::env::var_os("PATH").unwrap();
    std::env::join_paths(std::iter::once(helpers.to_path_buf()).chain(std::env::split_paths(&path)))
        .unwrap()
}

/// An isolated git knows the repository's remotes by name and address, and
/// talks to none of them, nor to an address a caller names, whatever transport
/// it asks for: also one with no name at all (`::x`).
#[test]
fn an_isolated_git_uses_no_transport() {
    let temp = tempfile::tempdir().unwrap();
    let remote = own(&temp.path().join("remote"));
    let repo = canonical(&temp.path().join("space"));
    let address = remote.work_tree.to_str().unwrap();
    repo.git(&["config", "remote.origin.url", address]);
    // The fixture works: plain git lists what the remote has.
    assert!(repo
        .git(&["ls-remote", "origin"])
        .contains("refs/heads/main"));

    let isolated = repo.isolated();
    assert_same_answer(&repo, &isolated, &["remote", "-v"], "a remote");
    // Neither the list of allowed transports in the environment nor the
    // setting on the command line needs the other.
    for without in [&[][..], &["GIT_ALLOW_PROTOCOL"]] {
        let mut command = isolated.command();
        command.args(["ls-remote", "origin"]);
        for variable in without {
            command.env_remove(variable);
        }
        let listed = run(&mut command);
        assert!(!listed.status.success(), "without {without:?}");
        assert_eq!(String::from_utf8_lossy(&listed.stdout), "");
    }

    let planted = Planted::new(&temp.path().join("planted-programs"));
    let helpers = planted.folder.join("helpers");
    for (name, address) in [("", "::x"), ("made", "made::x")] {
        let role = format!("helper-{name}");
        planted.program(&role, &helpers.join(format!("git-remote-{name}")));
        let asked = |mut command: Command| {
            planted.forget();
            let args = ["ls-remote", address];
            let listed = run(command.args(args).env("PATH", path_with(&helpers)));
            assert!(!listed.status.success(), "{address}");
            planted.ran()
        };
        assert_eq!(asked(isolated.command()), Vec::<String>::new(), "{address}");
        // The fixture works: plain git starts the helper.
        assert_eq!(asked(repo.plain()), [role]);
    }
}

/// No maintenance follows a command of an isolated git, where plain git starts
/// one that packs the repository once it holds many loose objects. It would run
/// on when the command has ended, without the repository's settings for it and
/// without the list of its other work trees.
#[test]
fn an_isolated_git_starts_no_maintenance() {
    let temp = tempfile::tempdir().unwrap();
    let repo = own(&temp.path().join("space"));
    // git guesses the number of loose objects by those in this one folder.
    for number in 0..40 {
        let object = format!("objects/17/{number:038x}");
        write(&repo.git_entry.join(object), "");
    }
    let isolated = repo.isolated();
    let trace = temp.path().join("trace");
    let started = |mut command: Command, args: &[&str], what: &str| {
        run(command
            .env("GIT_TRACE", &trace)
            .args(["-c", "maintenance.autoDetach=false"])
            .args(["-c", "gc.autoDetach=false"])
            .args(args));
        let traced = std::fs::read_to_string(&trace).unwrap();
        std::fs::remove_file(&trace).unwrap();
        assert!(traced.contains(&args.join(" ")), "{traced}");
        traced.contains(what)
    };
    // There is no remote, so nothing but the maintenance is left to do.
    for (args, what) in [
        (["remote", "update"], "git maintenance run"),
        (["gc", "--auto"], "git repack"),
    ] {
        assert!(!started(isolated.command(), &args, what), "{args:?}");
        assert!(started(repo.plain(), &args, what), "plain git {args:?}");
    }
}

/// A pinned git reads the repository's own config, where a transport can be
/// allowed by name, which wins over the general setting. An object that is
/// missing is still not fetched through the upload-pack a promisor remote
/// names: not by a git that does not know the variable that switches such
/// fetches off, and not when only the settings on the command line hold. A
/// transport helper of a name git does not know, or of no name, stays unused as
/// well, which only the list of allowed transports in the environment can see
/// to.
#[test]
fn a_pinned_git_uses_no_transport_the_repository_allows() {
    let temp = tempfile::tempdir().unwrap();
    let planted = Planted::new(&temp.path().join("planted-programs"));
    let repo = planted_repository(
        &temp.path().join("planted"),
        &planted,
        NamedBy::TheGitFolder,
    );
    repo.git(&["config", "protocol.file.allow", "always"]);
    let missing = repo.git(&["rev-parse", "HEAD~2:gone.txt"]);
    planted.forget();

    // The fixture works: with only the general setting on its command line,
    // plain git runs the planted upload-pack.
    run(repo
        .plain()
        .args(TODAY)
        .args(["-c", "protocol.allow=never", "cat-file", "-p", &missing]));
    assert!(
        planted.ran().iter().any(|role| role == "uploadpack"),
        "{:?}",
        planted.ran()
    );
    planted.forget();

    let pinned = |without: &[&str], args: &[&str]| {
        let mut command = pinned_git_command();
        command
            .current_dir(&repo.work_tree)
            .arg("--git-dir")
            .arg(&repo.git_entry)
            .arg("--work-tree")
            .arg(&repo.work_tree)
            .args(args);
        for variable in without {
            command.env_remove(variable);
        }
        command
    };
    for args in [
        &["cat-file", "-p", missing.as_str()][..],
        &["update-ref", "refs/heads/probe", missing.as_str()],
    ] {
        for without in [
            &[][..],
            &["GIT_NO_LAZY_FETCH"],
            &["GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"],
        ] {
            let fetched = run(&mut pinned(without, args));
            assert!(
                !fetched.status.success(),
                "git {args:?} without {without:?}"
            );
            assert_eq!(
                planted.ran(),
                Vec::<String>::new(),
                "git {args:?} without {without:?}"
            );
        }
    }
    assert!(!repo.git_entry.join("refs/heads/probe").exists());

    // A transport helper of another name, or of none, on the path of this
    // command only, which the repository allows by that name.
    let helpers = planted.folder.join("helpers");
    for (name, address) in [("made", "made::anything"), ("", "::anything")] {
        planted.forget();
        planted.program("helper", &helpers.join(format!("git-remote-{name}")));
        repo.git(&["config", "remote.origin.url", address]);
        repo.git(&["config", &format!("protocol.{name}.allow"), "always"]);
        planted.forget();
        let args = ["cat-file", "-p", missing.as_str()];
        let fetched = run(pinned(&["GIT_NO_LAZY_FETCH"], &args).env("PATH", path_with(&helpers)));
        assert!(!fetched.status.success(), "{address}");
        assert_eq!(planted.ran(), Vec::<String>::new(), "{address}");
        // The fixture works: without the list of allowed transports, the
        // settings on the command line cannot know this name.
        run(pinned(&["GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"], &args)
            .env("PATH", path_with(&helpers)));
        assert!(
            planted.ran().iter().any(|role| role == "helper"),
            "{address}: {:?}",
            planted.ran()
        );
    }

    // The one name on that list is no way in either: a remote that asks for it
    // gets no command of a similar name.
    repo.git(&["config", "remote.origin.url", "anything"]);
    repo.git(&["config", "remote.origin.vcs", "/"]);
    let alias = format!("!{}", planted.command("alias"));
    repo.git(&["config", "alias.remote-x", &alias]);
    let corrected = ["-c", "help.autocorrect=immediate"];
    for (set, ran) in [(&[][..], vec![]), (&corrected[..], vec!["alias"])] {
        planted.forget();
        let args = [set, &["cat-file", "-p", missing.as_str()][..]].concat();
        let fetched = run(&mut pinned(&["GIT_NO_LAZY_FETCH"], &args));
        assert!(!fetched.status.success(), "{args:?}");
        assert_eq!(planted.ran(), ran, "{args:?}");
    }
    // Nor does the repository choose either of these two settings.
    for (name, planted, told) in [
        ("help.autocorrect", "immediate", "0\n"),
        ("fetch.bundleURI", "https://127.0.0.1:9/bundle", "\n"),
    ] {
        repo.git(&["config", name, planted]);
        let read = run(&mut pinned(&[], &["config", "--get", name]));
        assert_eq!(String::from_utf8_lossy(&read.stdout), told, "{name}");
    }
}
