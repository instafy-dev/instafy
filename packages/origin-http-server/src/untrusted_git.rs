use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};

use crate::git::ListedGitConfig;
use crate::workspace_git::copy_index;

const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_GIT_INDEX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_GIT_REF_BYTES: u64 = 4 * 1024;
const MAX_PACKED_REFS_BYTES: u64 = 16 * 1024 * 1024;
const MAX_STATUS_OUTPUT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_GIT_POINTER_BYTES: u64 = 1024 * 1024;
const MAX_GIT_CONFIG_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GIT_EXCLUDE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GIT_SHALLOW_BYTES: u64 = 64 * 1024 * 1024;
const SAFE_ENV_KEYS: &[&str] = &[
    "PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP",
];

/// What the environment tells every git the runtime starts on its own: no
/// global or system config, no system attributes, no prompt, no editor, no
/// fetch of an object that is missing, and no transport. The home config and
/// the home attributes are out of reach as well, since [`SAFE_ENV_KEYS`] has
/// no `HOME`. A caller that asks what the person's own config says gives those
/// back to a pinned git ([`pinned_git_command`]), which reads them as data.
///
/// `GIT_ALLOW_PROTOCOL` lists the transports git may use, and no config can
/// add to it. The one name on it is no transport's: one git does not have
/// itself is a program named `git-remote-<name>`, and no program's name holds
/// a slash. The list cannot be left empty, since git reads that as a transport
/// with an empty name, which an address such as `::x` asks for. Not every git
/// in use knows `GIT_NO_LAZY_FETCH` (2.43.0 does not), so this, with the last
/// two of [`RUNTIME_GIT_PINS`], is also what keeps such a git from fetching.
const RUNTIME_GIT_ENVIRONMENT: &[(&str, &str)] = &[
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("GIT_CONFIG_SYSTEM", "/dev/null"),
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_ATTR_NOSYSTEM", "1"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_ALLOW_PROTOCOL", "/"),
    ("GIT_EDITOR", ":"),
];

/// What the command line tells every git the runtime starts on its own, where
/// no config file can say otherwise: no hook, no file monitor, no transport, no
/// automatic maintenance, and no look inside a nested repository that the index
/// lists as a submodule (git starts a git of its own there, which reads that
/// repository's config).
///
/// Maintenance would run on in the background after a command such as
/// `git remote update` has ended. In an isolated repository it would know
/// neither the other work trees nor what the repository's config says about it,
/// and could take away an object that only another work tree still needs.
///
/// `diff.ignoreSubmodules` is only the default of `git status` and `git diff`:
/// a `.gitmodules` in the folder can set it back for a path, so a status also
/// passes `--ignore-submodules=dirty`. That flag covers the list of changed
/// paths, but not the changes inside the files, which a status prints as well
/// when it is asked twice for more (`-vv`): the runtime never asks for them.
///
/// The last two matter only to a git that still fetches a missing object. It
/// would ask the address in `fetch.bundleURI` before it looks at any
/// transport. And where a remote names the one transport that is allowed,
/// which does not exist, `help.autocorrect` would have it run a command of a
/// similar name, such as an alias of the repository's.
const RUNTIME_GIT_PINS: &[&str] = &[
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    "protocol.allow=never",
    "maintenance.auto=false",
    "gc.auto=0",
    "diff.ignoreSubmodules=dirty",
    "fetch.bundleURI=",
    "help.autocorrect=0",
];

/// The settings that a caller of [`IsolatedRepository`] can take from the home
/// or the system config where the repository's own says nothing.
const ALSO_IN_A_HOME_CONFIG: [&str; 3] = ["core.excludesfile", "core.autocrlf", "core.eol"];

/// The transports git knows by name. A repository's own
/// `protocol.<name>.allow` wins over the general `protocol.allow`, so a git
/// that reads the repository's config is told about each of them on its
/// command line too.
const GIT_TRANSPORTS: &[&str] = &["file", "ext", "ssh", "git", "http", "https", "ftp", "ftps"];

/// Read dirty paths from an embedded repository without trusting its Git config.
///
/// A normal `git status` loads `.git/config`, which can execute fsmonitor and
/// clean/process filters. This helper instead copies only the index and a
/// validated HEAD into a temporary Git directory, pins the work tree and object
/// directory, clears inherited Git configuration, and enforces a hard timeout.
pub fn list_untrusted_worktree_status(
    workspace_root: &Path,
    repo_root: &Path,
) -> Result<BTreeMap<String, String>> {
    let workspace_root = workspace_root
        .canonicalize()
        .with_context(|| format!("failed to resolve workspace root {workspace_root:?}"))?;
    let repo_root = repo_root
        .canonicalize()
        .with_context(|| format!("failed to resolve embedded repository {repo_root:?}"))?;
    ensure!(
        repo_root.starts_with(&workspace_root) && repo_root != workspace_root,
        "embedded repository escapes the workspace"
    );

    let git_entry = repo_root.join(".git");
    let git_metadata = std::fs::symlink_metadata(&git_entry)
        .with_context(|| format!("failed to inspect embedded git directory {git_entry:?}"))?;
    ensure!(
        git_metadata.file_type().is_dir(),
        "embedded .git must be a real directory"
    );
    let git_dir = git_entry
        .canonicalize()
        .with_context(|| format!("failed to resolve embedded git directory {git_entry:?}"))?;
    ensure!(
        git_dir.starts_with(&repo_root),
        "embedded .git escapes its repository"
    );

    let objects_entry = git_dir.join("objects");
    let objects_metadata = std::fs::symlink_metadata(&objects_entry)
        .with_context(|| format!("failed to inspect object directory {objects_entry:?}"))?;
    ensure!(
        objects_metadata.file_type().is_dir(),
        "embedded object store must be a real directory"
    );
    let objects_dir = objects_entry
        .canonicalize()
        .with_context(|| format!("failed to resolve object directory {objects_entry:?}"))?;
    ensure!(
        objects_dir.starts_with(&git_dir),
        "embedded object store escapes .git"
    );

    let shadow = tempfile::tempdir().context("failed to create isolated git directory")?;
    std::fs::create_dir_all(shadow.path().join("objects"))
        .context("failed to create isolated object directory")?;
    std::fs::create_dir_all(shadow.path().join("refs").join("heads"))
        .context("failed to create isolated refs directory")?;
    copy_optional_index(
        &git_dir.join("index"),
        &shadow.path().join("index"),
        MAX_GIT_INDEX_BYTES,
    )?;
    copy_split_indexes(&git_dir, shadow.path())?;

    let head = isolated_head(&git_dir)?;
    std::fs::write(shadow.path().join("HEAD"), &head)
        .context("failed to write isolated git HEAD")?;

    let mut command = Command::new("git");
    command
        .arg("-c")
        .arg("core.fsmonitor=false")
        .arg("-c")
        .arg("core.hooksPath=/dev/null")
        .arg("-c")
        .arg(format!("core.worktree={}", repo_root.display()))
        .arg("--git-dir")
        .arg(shadow.path())
        .arg("--work-tree")
        .arg(&repo_root)
        .args([
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            // Without it git starts a git of its own in each submodule this
            // repository has checked out, and that one reads the submodule's
            // config. A new commit there is still listed; uncommitted edits
            // inside it are not.
            "--ignore-submodules=dirty",
        ]);
    apply_isolated_git_environment(&mut command, &workspace_root, &objects_dir, shadow.path());

    let output = output_with_timeout(&mut command, Stdio::null(), GIT_STATUS_TIMEOUT)?;
    if !output.status.success() {
        bail!(
            "isolated embedded git status failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    parse_porcelain_v1_z(&output.stdout)
}

/// The workspace's own repository, set up so that a git the runtime starts in
/// it runs no program that the repository, the home config or the system
/// config names.
///
/// git takes `HEAD` and the index from the repository's real git folder, the
/// objects from its object store, and the refs from where they are. What a
/// git folder shares between its work trees (the config, `info/attributes`,
/// `info/exclude`, the hooks folder, `shallow`, the list of linked work trees)
/// it looks up in a temporary folder instead, and that folder holds only what
/// [`IsolatedRepository::open`] wrote there a moment before, as data. So
/// whatever defines a program in the real folder (a filter, a diff or merge
/// driver, a textconv, a file monitor, a hook, a promisor remote, an include,
/// an alias) is never read, also when an attribute in the work tree names it.
/// `.gitignore` and `.gitattributes` files in the work tree apply as ever; an
/// attribute can still say how line endings and encodings are handled, since
/// that needs no program. The list of linked work trees is not filled in, so
/// `git branch` marks no branch as checked out in another one.
///
/// The temporary folder holds the settings and the exclude rules as they
/// were when the repository was opened, and goes when this value is dropped:
/// open one for a command or a short run of commands, and keep it until the
/// last of them has ended.
#[derive(Debug)]
pub struct IsolatedRepository {
    work_tree: PathBuf,
    git_dir: PathBuf,
    objects_dir: PathBuf,
    common_dir: tempfile::TempDir,
    /// What the repository's config says for [`ALSO_IN_A_HOME_CONFIG`].
    own_settings: BTreeMap<&'static str, String>,
}

impl IsolatedRepository {
    /// Opens the repository whose `.git` entry is `git_dir`, with `work_tree`
    /// as its work tree. `git_dir` is whatever plain git accepts there: a git
    /// folder, a link to one, or a `.git` file that names one (a linked work
    /// tree, a submodule, a repository kept elsewhere). The object store may
    /// be a link too.
    ///
    /// The repository's config is read as data and only the settings that can
    /// name no program are kept ([`ListedGitConfig::data_only`], without
    /// `core.worktree`): what the origin keeps in a checkout of its own, how
    /// the repository tells a changed file by its times, whether its checkout
    /// is sparse, which line endings its files have, who else may use the git
    /// folder, the upstream of a branch, and what a remote is fetched and
    /// pushed as. The work tree's own config (`extensions.worktreeConfig`) is
    /// read the same way. A config git cannot parse is an error, and so is a
    /// repository in a format that is not known here
    /// ([`ListedGitConfig::ensure_known_format`]). `info/exclude` and `shallow`
    /// are copied as they are, without an exclude file this process may not
    /// read, since git goes on without one too.
    ///
    /// The temporary folder is made in this process's temporary folder
    /// ([`std::env::temp_dir`]), which has to be there and to be writable.
    /// Opening reads a few small files and runs one short git, two for a work
    /// tree with a config of its own, so async code opens on a blocking thread.
    pub fn open(work_tree: &Path, git_dir: &Path) -> Result<Self> {
        Self::open_in(work_tree, git_dir, &std::env::temp_dir())
    }

    /// [`IsolatedRepository::open`], with the temporary folder made in
    /// `temporary`. That folder may not be inside the work tree: what is
    /// there can be written through the workspace, and git would list it
    /// among the workspace's files.
    pub fn open_in(work_tree: &Path, git_dir: &Path, temporary: &Path) -> Result<Self> {
        let work_tree = std::path::absolute(work_tree)
            .with_context(|| format!("failed to resolve work tree {work_tree:?}"))?;
        ensure!(
            work_tree.is_dir(),
            "work tree {work_tree:?} is not a folder"
        );
        let git_dir = git_folder(git_dir)?;
        let shared = shared_git_folder(&git_dir)?;
        let objects_dir = shared.join("objects");
        ensure!(
            objects_dir.is_dir(),
            "git folder {shared:?} has no object store"
        );

        let temporary = std::path::absolute(temporary)
            .with_context(|| format!("failed to resolve temporary folder {temporary:?}"))?;
        let inside_work_tree = temporary
            .canonicalize()
            .with_context(|| format!("failed to resolve temporary folder {temporary:?}"))?
            .starts_with(
                work_tree
                    .canonicalize()
                    .with_context(|| format!("failed to resolve work tree {work_tree:?}"))?,
            );
        ensure!(
            !inside_work_tree,
            "the temporary folder for git is inside the work tree"
        );
        let mut builder = tempfile::Builder::new();
        builder.prefix("instafy-isolated-git-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let common_dir = builder
            .tempdir_in(&temporary)
            .context("failed to create the isolated git folder")?;

        let common = common_dir.path();
        let settings = listed_config(&git_dir, &shared, common)?;
        std::fs::write(common.join("config"), settings.data_only())
            .context("failed to write the isolated git config")?;
        // git takes a folder for a git folder only when it holds `refs`.
        for folder in ["refs", "info"] {
            std::fs::create_dir(common.join(folder))
                .context("failed to fill the isolated git folder")?;
        }
        let exclude = Path::new("info").join("exclude");
        let rules = match read_git_data(&shared.join(&exclude), MAX_GIT_EXCLUDE_BYTES) {
            // git goes on without an exclude file it may not read.
            Err(error) if is_permission_denied(&error) => None,
            read => read?,
        };
        let shallow = read_git_data(&shared.join("shallow"), MAX_GIT_SHALLOW_BYTES)?;
        for (name, bytes) in [(exclude.as_path(), rules), (Path::new("shallow"), shallow)] {
            if let Some(bytes) = bytes {
                std::fs::write(common.join(name), bytes)
                    .context("failed to fill the isolated git folder")?;
            }
        }
        copy_head_ref(&git_dir, &shared, common)?;

        Ok(Self {
            work_tree,
            git_dir,
            objects_dir,
            own_settings: ALSO_IN_A_HOME_CONFIG
                .into_iter()
                .filter_map(|key| Some((key, settings.last(key)?.to_string())))
                .collect(),
            common_dir,
        })
    }

    /// `git` in this repository, run from its work tree, with none of this
    /// process's environment but [`SAFE_ENV_KEYS`], no home, global or system
    /// config, and no hook, file monitor, transport or automatic maintenance.
    /// The caller appends its own options and subcommand, and sets what else
    /// its command needs (`GIT_INDEX_FILE`, `GIT_OPTIONAL_LOCKS`, where its
    /// output goes, a time limit). A `tokio::process::Command` is made from it
    /// with `From`.
    ///
    /// Two things stay with the caller, since no setting covers them
    /// ([`RUNTIME_GIT_PINS`]): a status passes `--ignore-submodules=dirty` and
    /// does not ask for the changes inside the files (`-vv`), and a `git add`
    /// leaves the paths of submodule entries out, because `git add` looks
    /// inside a nested repository whatever it is told.
    ///
    /// Not for a command that writes the config ([`pinned_git_command`]): it
    /// would write to the temporary folder. A command that moves a ref moves
    /// the one in the real git folder, where its log is too. git does not
    /// document that, so a test pins it.
    pub fn command(&self) -> Command {
        let mut command = runtime_git_command();
        command
            .env("GIT_DIR", &self.git_dir)
            .env("GIT_WORK_TREE", &self.work_tree)
            .env("GIT_COMMON_DIR", self.common_dir.path())
            .env("GIT_OBJECT_DIRECTORY", &self.objects_dir)
            .current_dir(&self.work_tree);
        command
    }

    /// The work tree, as an absolute path.
    pub fn work_tree(&self) -> &Path {
        &self.work_tree
    }

    /// The repository's real git folder, where its `HEAD` and its index are.
    pub fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    /// What the repository's own config says for `key`, as it is written there.
    /// `key` is `core.excludesfile`, `core.autocrlf` or `core.eol`: where the
    /// repository says nothing, plain git goes by the home config and then by
    /// the system config, and [`Self::command`] knows neither. A caller that
    /// does passes what they say on the command line.
    ///
    /// It passes on the repository's own ignore file as well: `~/` stands for
    /// the home folder in it, and any other path that is not absolute starts
    /// from the work tree.
    pub fn own_setting(&self, key: &str) -> Option<&str> {
        self.own_settings.get(key).map(String::as_str)
    }
}

/// `git` for the few commands the runtime has to run on a repository's real
/// git folder: reading or writing its config, asking where a repository is,
/// and asking which attributes a path has. Such a git reads the repository's
/// own config, so it is only for a command that runs nothing a config can
/// name: not for one that reads the files or the history, where filters,
/// drivers and signature checks run, and not for one that moves a ref, where
/// hooks do. Every other command is built by [`IsolatedRepository::command`].
///
/// It has the environment and the settings of that one, and each transport
/// is switched off by name as well ([`GIT_TRANSPORTS`]). The caller names
/// the repository, by `--git-dir` and `--work-tree` or by the folder the
/// command runs in. A command that needs no repository is built by
/// [`pinned_git_command_in`].
pub fn pinned_git_command() -> Command {
    let mut command = runtime_git_command();
    for transport in GIT_TRANSPORTS {
        command
            .arg("-c")
            .arg(format!("protocol.{transport}.allow=never"));
    }
    command
}

/// [`pinned_git_command`] for a command that is to find no repository, such as
/// `git config --file` and `git merge-file`, run in `folder`, a folder of the
/// runtime's own that holds none.
///
/// git looks for a repository in the folder it runs in, and then in each one
/// above it until it reaches one that `GIT_CEILING_DIRECTORIES` names. Naming
/// the folder it runs in therefore stops nothing, and its parent is named. A
/// repository further up (the temporary folder can be inside one) would
/// otherwise be read, and a damaged one would make the command fail.
pub fn pinned_git_command_in(folder: &Path) -> Command {
    let mut command = pinned_git_command();
    command
        .current_dir(folder)
        .env("GIT_CEILING_DIRECTORIES", folder.parent().unwrap_or(folder));
    command
}

/// `git` with [`RUNTIME_GIT_ENVIRONMENT`] and [`RUNTIME_GIT_PINS`], and
/// nothing else of this process's environment but [`SAFE_ENV_KEYS`].
fn runtime_git_command() -> Command {
    let mut command = Command::new("git");
    keep_only_safe_environment(&mut command);
    command.envs(RUNTIME_GIT_ENVIRONMENT.iter().copied());
    for pin in RUNTIME_GIT_PINS {
        command.arg("-c").arg(pin);
    }
    command
}

/// The git folder behind the `.git` entry `entry`, found as git finds it: the
/// entry itself when it is a folder or a link to one, and the folder it names
/// when it is a `.git` file.
fn git_folder(entry: &Path) -> Result<PathBuf> {
    let entry = std::path::absolute(entry)
        .with_context(|| format!("failed to resolve git folder {entry:?}"))?;
    if entry.is_dir() {
        return Ok(entry);
    }
    let Some(raw) = read_git_data(&entry, MAX_GIT_POINTER_BYTES)? else {
        bail!("no repository at {entry:?}");
    };
    let named = std::str::from_utf8(&raw)
        .ok()
        .and_then(|text| text.strip_prefix("gitdir: "))
        .map(|path| path.trim_end_matches(['\n', '\r']))
        .filter(|path| !path.is_empty())
        .with_context(|| format!("{entry:?} is not a git folder and names none"))?;
    // git reads a relative path from the folder the `.git` file is in.
    let folder = entry.parent().unwrap_or(&entry).join(named);
    ensure!(
        folder.is_dir(),
        "{entry:?} names a git folder that is not there"
    );
    Ok(folder)
}

/// The folder a git folder shares with the other work trees of its
/// repository: the one its `commondir` file names (a linked work tree), else
/// the git folder itself.
fn shared_git_folder(git_dir: &Path) -> Result<PathBuf> {
    let Some(raw) = read_git_data(&git_dir.join("commondir"), MAX_GIT_POINTER_BYTES)? else {
        return Ok(git_dir.to_path_buf());
    };
    let named = std::str::from_utf8(&raw)
        .ok()
        .map(|path| path.trim_end_matches(['\n', '\r']))
        .filter(|path| !path.is_empty())
        .with_context(|| format!("{git_dir:?} has a commondir file that names no folder"))?;
    let shared = git_dir.join(named);
    ensure!(
        shared.is_dir(),
        "{git_dir:?} names a shared git folder that is not there"
    );
    Ok(shared)
}

/// What the file at `path` in a git folder holds, read as data: `None` when
/// nothing is there. A link is followed to its file, and one to `/dev/null`
/// reads as an empty file; anything else but a regular file of at most
/// `max_bytes` is an error.
fn read_git_data(path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>> {
    match path.canonicalize() {
        Ok(file) if file == Path::new("/dev/null") => Ok(Some(Vec::new())),
        Ok(file) => read_regular_bounded(&file, max_bytes).map(Some),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(error) => {
            Err(error).with_context(|| format!("failed to resolve git metadata {path:?}"))
        }
    }
}

fn is_permission_denied(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|error| error.kind() == std::io::ErrorKind::PermissionDenied)
}

/// The settings of a repository: those of the config in `shared`, and after them
/// those of the work tree's own in `git_dir`, where the repository has one for
/// each work tree. The git that lists them runs in `empty`, an empty folder.
fn listed_config(git_dir: &Path, shared: &Path, empty: &Path) -> Result<ListedGitConfig> {
    let listed = |config: &Path| {
        // git reads a repository that has no config at all.
        if read_git_data(config, MAX_GIT_CONFIG_BYTES)?.is_none() {
            return Ok(ListedGitConfig::default());
        }
        ListedGitConfig::listed_by(pinned_git_command_in(empty), config)
    };
    let mut settings = listed(&shared.join("config"))?;
    settings.ensure_known_format()?;
    if settings.has_one_for_each_work_tree() {
        settings.add_the_work_trees_own(listed(&git_dir.join("config.worktree"))?);
    }
    Ok(settings)
}

/// Copies the one ref `HEAD` names into `common`, when it is an ordinary
/// branch. git reads its refs from the real git folder whatever folder the
/// rest is shared from, which nothing documents; the copy is there for a git
/// that would look for the branch here. A `HEAD` this cannot follow (not on a
/// branch, a link, another ref format) is left to git.
fn copy_head_ref(git_dir: &Path, shared: &Path, common: &Path) -> Result<()> {
    let Some((reference, object_id)) = head_ref(git_dir, shared) else {
        return Ok(());
    };
    let copy = common.join(&reference);
    if let Some(folder) = copy.parent() {
        std::fs::create_dir_all(folder).context("failed to fill the isolated git folder")?;
    }
    std::fs::write(&copy, format!("{object_id}\n"))
        .context("failed to fill the isolated git folder")
}

/// The branch `HEAD` names and the commit it is at, when both are plain to
/// read ([`resolve_ref`]).
fn head_ref(git_dir: &Path, shared: &Path) -> Option<(String, String)> {
    let raw = read_regular_bounded(&git_dir.join("HEAD"), MAX_GIT_REF_BYTES).ok()?;
    let reference = std::str::from_utf8(&raw)
        .ok()?
        .trim()
        .strip_prefix("ref: ")?
        .to_string();
    validate_ref_name(&reference).ok()?;
    let object_id = resolve_ref(shared, &reference).ok()??;
    Some((reference, object_id))
}

/// What `command`, one git of the runtime's own, printed and how it ended.
/// `stdin` is what it reads. It is stopped when it has not ended after
/// `timeout`, which is an error, and so is more output than a status can have.
pub fn output_with_timeout(
    command: &mut Command,
    stdin: Stdio,
    timeout: Duration,
) -> Result<Output> {
    let mut stdout_file = tempfile::tempfile().context("failed to create git stdout buffer")?;
    let mut stderr_file = tempfile::tempfile().context("failed to create git stderr buffer")?;
    command
        .stdin(stdin)
        .stdout(Stdio::from(
            stdout_file
                .try_clone()
                .context("failed to clone git stdout buffer")?,
        ))
        .stderr(Stdio::from(
            stderr_file
                .try_clone()
                .context("failed to clone git stderr buffer")?,
        ));
    let mut child = command.spawn().context("failed to start git")?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait().context("failed while waiting for git")? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("git did not end within {timeout:?}");
        }
        thread::sleep(Duration::from_millis(10));
    };

    let stdout = read_bounded_output(&mut stdout_file, MAX_STATUS_OUTPUT_BYTES, "stdout")?;
    let stderr = read_bounded_output(&mut stderr_file, MAX_STATUS_OUTPUT_BYTES, "stderr")?;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn read_bounded_output(file: &mut File, max_bytes: u64, label: &str) -> Result<Vec<u8>> {
    let length = file
        .metadata()
        .with_context(|| format!("failed to inspect git {label}"))?
        .len();
    ensure!(length <= max_bytes, "git {label} exceeded the output limit");
    file.seek(SeekFrom::Start(0))
        .with_context(|| format!("failed to rewind git {label}"))?;
    let mut output = Vec::with_capacity(length as usize);
    file.read_to_end(&mut output)
        .with_context(|| format!("failed to read git {label}"))?;
    Ok(output)
}

/// Leaves `command` none of this process's environment but [`SAFE_ENV_KEYS`].
fn keep_only_safe_environment(command: &mut Command) {
    let retained = SAFE_ENV_KEYS
        .iter()
        .filter_map(|key| std::env::var_os(key).map(|value| (*key, value)))
        .collect::<Vec<_>>();
    command.env_clear();
    command.envs(retained);
}

fn apply_isolated_git_environment(
    command: &mut Command,
    workspace_root: &Path,
    objects_dir: &Path,
    shadow_git_dir: &Path,
) {
    keep_only_safe_environment(command);
    command.env("GIT_ATTR_NOSYSTEM", "1");
    command.env("GIT_CEILING_DIRECTORIES", workspace_root);
    command.env("GIT_CONFIG_GLOBAL", "/dev/null");
    command.env("GIT_CONFIG_NOSYSTEM", "1");
    command.env("GIT_DIR", shadow_git_dir);
    command.env("GIT_INDEX_FILE", shadow_git_dir.join("index"));
    command.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects_dir);
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command.env("GIT_TERMINAL_PROMPT", "0");
}

/// Copies an index file ([`copy_index`]), if there is one.
fn copy_optional_index(source: &Path, target: &Path, max_bytes: u64) -> Result<()> {
    let metadata = match std::fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("failed to inspect {source:?}")),
    };
    ensure!(
        metadata.file_type().is_file(),
        "unsafe git metadata entry {source:?}"
    );
    ensure!(
        metadata.len() <= max_bytes,
        "git metadata entry is too large: {source:?}"
    );
    copy_index(source, target)
        .with_context(|| format!("failed to copy isolated git metadata {source:?}"))
}

fn copy_split_indexes(git_dir: &Path, shadow_git_dir: &Path) -> Result<()> {
    for entry in std::fs::read_dir(git_dir).context("failed to inspect embedded git directory")? {
        let entry = entry.context("failed to inspect embedded git entry")?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(suffix) = name.strip_prefix("sharedindex.") else {
            continue;
        };
        if suffix.len() != 40 || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        copy_optional_index(
            &entry.path(),
            &shadow_git_dir.join(name),
            MAX_GIT_INDEX_BYTES,
        )?;
    }
    Ok(())
}

fn isolated_head(git_dir: &Path) -> Result<Vec<u8>> {
    let raw_head = read_regular_bounded(&git_dir.join("HEAD"), MAX_GIT_REF_BYTES)?;
    let head = std::str::from_utf8(&raw_head)
        .context("embedded HEAD is not UTF-8")?
        .trim();
    if is_object_id(head) {
        return Ok(format!("{head}\n").into_bytes());
    }
    let Some(reference) = head.strip_prefix("ref: ") else {
        bail!("embedded HEAD has an unsupported format");
    };
    validate_ref_name(reference)?;
    if let Some(object_id) = resolve_ref(git_dir, reference)? {
        return Ok(format!("{object_id}\n").into_bytes());
    }

    // An unresolved, validated symbolic HEAD is an ordinary unborn branch.
    Ok(format!("ref: {reference}\n").into_bytes())
}

fn resolve_ref(git_dir: &Path, reference: &str) -> Result<Option<String>> {
    let loose_ref = git_dir.join(reference);
    match std::fs::symlink_metadata(&loose_ref) {
        Ok(metadata) => {
            ensure!(
                metadata.file_type().is_file(),
                "unsafe loose ref {loose_ref:?}"
            );
            let value = read_regular_bounded(&loose_ref, MAX_GIT_REF_BYTES)?;
            let value = std::str::from_utf8(&value)
                .context("embedded loose ref is not UTF-8")?
                .trim();
            ensure!(is_object_id(value), "embedded loose ref is invalid");
            return Ok(Some(value.to_string()));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error)
                .with_context(|| format!("failed to inspect loose ref {loose_ref:?}"));
        }
    }

    let packed_refs = git_dir.join("packed-refs");
    let raw = match std::fs::symlink_metadata(&packed_refs) {
        Ok(metadata) => {
            ensure!(metadata.file_type().is_file(), "unsafe packed-refs entry");
            read_regular_bounded(&packed_refs, MAX_PACKED_REFS_BYTES)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("failed to inspect packed-refs"),
    };
    for line in std::str::from_utf8(&raw)
        .context("embedded packed-refs is not UTF-8")?
        .lines()
    {
        if line.starts_with('#') || line.starts_with('^') {
            continue;
        }
        let Some((object_id, name)) = line.split_once(' ') else {
            continue;
        };
        if name == reference {
            ensure!(is_object_id(object_id), "embedded packed ref is invalid");
            return Ok(Some(object_id.to_string()));
        }
    }
    Ok(None)
}

fn read_regular_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>> {
    let metadata = std::fs::symlink_metadata(path)
        .with_context(|| format!("failed to inspect git metadata {path:?}"))?;
    ensure!(
        metadata.file_type().is_file(),
        "unsafe git metadata entry {path:?}"
    );
    ensure!(
        metadata.len() <= max_bytes,
        "git metadata entry is too large: {path:?}"
    );
    std::fs::read(path).with_context(|| format!("failed to read git metadata {path:?}"))
}

fn validate_ref_name(reference: &str) -> Result<()> {
    let path = Path::new(reference);
    ensure!(
        reference.starts_with("refs/") && is_safe_relative_path(path),
        "unsafe HEAD ref"
    );
    Ok(())
}

fn is_object_id(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_safe_relative_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

fn parse_porcelain_v1_z(raw: &[u8]) -> Result<BTreeMap<String, String>> {
    let mut entries = BTreeMap::new();
    for record in raw
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        ensure!(
            record.len() >= 4 && record[2] == b' ',
            "invalid porcelain status record"
        );
        let code = std::str::from_utf8(&record[..2])
            .context("status code is not UTF-8")?
            .to_string();
        let path = std::str::from_utf8(&record[3..])
            .context("embedded path is not UTF-8")?
            .replace('\\', "/");
        let relative = Path::new(&path);
        ensure!(
            is_safe_relative_path(relative),
            "unsafe embedded status path"
        );
        if path == ".git" || path.starts_with(".git/") {
            continue;
        }
        entries.insert(path, code);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {

    use super::*;

    fn git(repo: &Path, args: &[&str]) -> Result<()> {
        let output = crate::test_support::plain_git()
            .args(args)
            .current_dir(repo)
            .output()?;
        ensure!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }

    /// The copies of a repository's index and of its shared index keep their times, also of an
    /// index that nobody may write.
    #[test]
    fn a_copied_index_keeps_its_time() -> Result<()> {
        let (git_dir, shadow) = (tempfile::tempdir()?, tempfile::tempdir()?);
        let written = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let names = [
            "index".to_string(),
            format!("sharedindex.{}", "a".repeat(40)),
        ];
        for name in &names {
            let index = git_dir.path().join(name);
            std::fs::write(&index, "an index")?;
            File::options()
                .write(true)
                .open(&index)?
                .set_modified(written)?;
            let mut closed = std::fs::metadata(&index)?.permissions();
            closed.set_readonly(true);
            std::fs::set_permissions(&index, closed)?;
        }
        copy_optional_index(
            &git_dir.path().join("index"),
            &shadow.path().join("index"),
            MAX_GIT_INDEX_BYTES,
        )?;
        copy_split_indexes(git_dir.path(), shadow.path())?;
        for name in &names {
            assert_eq!(
                std::fs::metadata(shadow.path().join(name))?.modified()?,
                written
            );
        }
        Ok(())
    }

    #[test]
    fn isolates_status_from_repo_config_and_preserves_unusual_paths() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        let repo = workspace.join("nested");
        std::fs::create_dir_all(&repo)?;
        git(&repo, &["init", "-b", "main"])?;
        git(&repo, &["config", "user.name", "Instafy Test"])?;
        git(&repo, &["config", "user.email", "test@instafy.dev"])?;
        std::fs::write(repo.join("tracked.txt"), "clean\n")?;
        git(&repo, &["add", "tracked.txt"])?;
        git(&repo, &["commit", "-m", "baseline"])?;

        let probe = workspace.join("filter-ran");
        let filter = workspace.join("filter.sh");
        std::fs::write(
            &filter,
            format!("#!/bin/sh\ntouch '{}'\ncat\n", probe.display()),
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&filter, std::fs::Permissions::from_mode(0o755))?;
        }
        git(
            &repo,
            &[
                "config",
                "filter.hostile.clean",
                &filter.display().to_string(),
            ],
        )?;
        git(
            &repo,
            &[
                "config",
                "filter.hostile.process",
                &filter.display().to_string(),
            ],
        )?;
        git(
            &repo,
            &["config", "core.fsmonitor", &filter.display().to_string()],
        )?;
        std::fs::write(repo.join(".gitattributes"), "tracked.txt filter=hostile\n")?;
        git(
            &repo,
            &["config", "core.worktree", temp.path().to_str().unwrap()],
        )?;

        std::fs::write(repo.join("tracked.txt"), "dirty\n")?;
        std::fs::write(repo.join("spaces -> arrows.txt"), "one\n")?;
        std::fs::write(repo.join("line\nbreak.txt"), "two\n")?;
        let config_before = std::fs::read(repo.join(".git/config"))?;

        let status = list_untrusted_worktree_status(&workspace, &repo)?;
        ensure!(status.contains_key("tracked.txt"));
        ensure!(status.contains_key("spaces -> arrows.txt"));
        ensure!(status.contains_key("line\nbreak.txt"));
        ensure!(!probe.exists(), "repo-configured filter was executed");
        ensure!(std::fs::read(repo.join(".git/config"))? == config_before);
        Ok(())
    }

    #[test]
    fn rejects_git_symlinks_and_out_of_workspace_repositories() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&workspace)?;
        std::fs::create_dir_all(&outside)?;
        git(&outside, &["init", "-b", "main"])?;
        ensure!(list_untrusted_worktree_status(&workspace, &outside).is_err());

        #[cfg(unix)]
        {
            let nested = workspace.join("nested");
            std::fs::create_dir_all(&nested)?;
            std::os::unix::fs::symlink(outside.join(".git"), nested.join(".git"))?;
            ensure!(list_untrusted_worktree_status(&workspace, &nested).is_err());
        }
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn command_timeout_terminates_a_stuck_process() -> Result<()> {
        let started = Instant::now();
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 5"]);
        let result = output_with_timeout(&mut command, Stdio::null(), Duration::from_millis(25));
        ensure!(result.is_err());
        ensure!(started.elapsed() < Duration::from_secs(1));
        Ok(())
    }
}

#[cfg(test)]
#[path = "untrusted_git_isolated_tests.rs"]
mod isolated_tests;
