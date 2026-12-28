use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::fs::Permissions;
use std::io::{ErrorKind, Write};
#[cfg(unix)]
use std::os::unix::fs::symlink;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::fs::symlink_file as symlink;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Output;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use once_cell::sync::Lazy;
use serde::Serialize;
use tempfile::NamedTempFile;
use uuid::Uuid;

#[cfg(unix)]
use crate::checkout_index::{IndexRun, Start};
use crate::config::ServerConfig;
use crate::error::OriginError;
use crate::paths::is_reserved_path;
use crate::untrusted_git::list_untrusted_worktree_status;
use crate::workspace_fs::{WorkspaceDir, WorkspaceEntryKind};
use crate::workspace_git::{again, copy_index, WorkspaceGit, OVERTAKEN};

// Git writes (e.g. remote config updates) are prone to transient lockfiles when multiple
// HTTP requests hit the same workspace concurrently. Serialize git operations per workspace
// to keep Playwright and multi-agent flows stable.
static WORKSPACE_GIT_LOCKS: Lazy<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
const GIT_STAGE_CHUNK_SIZE: usize = 256;
const DISABLED_GIT_HOOKS_CONFIG: &str = "core.hooksPath=/dev/null";
const DISABLED_GIT_HELPER: &str = "/usr/bin/false";

/// Inherited environment that would point a git process at another
/// repository, index, object store or set of refs than the one it names.
/// git still reads most of these when a command passes `--git-dir` and
/// `--work-tree`. git exports GIT_DIR, as an absolute path in a linked
/// worktree, to the commands `git rebase --exec` runs and to hooks, and
/// GIT_INDEX_FILE to commit hooks, so a process started from one would
/// otherwise read and write the repository that started it.
pub const REPOSITORY_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_QUARANTINE_PATH",
    "GIT_REPLACE_REF_BASE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_SHALLOW_FILE",
    "GIT_GRAFT_FILE",
];

/// Transfer rate, in bytes per second, below which curl counts a git HTTP
/// transfer as stalled. It only has to separate "moving" from "stopped": a
/// healthy transfer moves orders of magnitude faster, and the quiet phases of
/// a healthy exchange send at most a few bytes of keep-alive.
const HTTP_LOW_SPEED_LIMIT_BYTES_PER_SECOND: u32 = 1_000;

/// Seconds a git HTTP transfer may stay below
/// [`HTTP_LOW_SPEED_LIMIT_BYTES_PER_SECOND`] before curl aborts it with
/// "Operation too slow". One window covers every command. The longest quiet
/// phase of a healthy exchange is a push waiting for the remote's update hook,
/// which checks every changed path and takes longer for large commits (a
/// 2,000-path commit kept a macOS test remote quiet for about 90 seconds), so
/// the window is 300 seconds. A fetch from a stalled remote still fails after
/// about five minutes instead of holding the workspace locks forever.
const HTTP_LOW_SPEED_TIME_SECONDS: u32 = 300;

#[cfg(test)]
thread_local! {
    /// Shortens the low-speed window for git commands built on the current
    /// thread, so stall tests finish in seconds.
    static HTTP_LOW_SPEED_TIME_OVERRIDE: std::cell::Cell<Option<u32>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
thread_local! {
    /// Replaces the `git` executable for commands built on the current thread,
    /// so a test can run the server against a wrapper that emulates an older
    /// or misbehaving git.
    pub(crate) static GIT_PROGRAM_OVERRIDE: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

fn git_program() -> std::ffi::OsString {
    #[cfg(test)]
    if let Some(program) = GIT_PROGRAM_OVERRIDE.with(|program| program.borrow().clone()) {
        return program.into_os_string();
    }
    std::ffi::OsString::from("git")
}

fn http_low_speed_time_seconds() -> u32 {
    #[cfg(test)]
    if let Some(seconds) = HTTP_LOW_SPEED_TIME_OVERRIDE.with(std::cell::Cell::get) {
        return seconds;
    }
    HTTP_LOW_SPEED_TIME_SECONDS
}

/// Construct every git process owned by the origin server with repository
/// hooks disabled. Workspaces are user-controlled, while these commands can
/// run with server credentials (including bearer tokens), so repository hook
/// configuration must never be allowed to execute workspace code.
pub(crate) fn server_git_command() -> Command {
    let mut command = Command::new(git_program());
    // Do not inherit config injection, helper-program or repository variables
    // from the origin process. Explicit gitdir/worktree arguments are supplied
    // by the caller, and the only authentication material is the scoped HTTP
    // header added by `run_git` below.
    for key in REPOSITORY_ENV {
        command.env_remove(key);
    }
    for (key, _) in std::env::vars_os() {
        let key_text = key.to_string_lossy();
        if key_text.starts_with("GIT_CONFIG_")
            || matches!(
                key_text.as_ref(),
                "GIT_SSH"
                    | "GIT_SSH_COMMAND"
                    | "GIT_ASKPASS"
                    | "SSH_ASKPASS"
                    | "GIT_PROXY_COMMAND"
                    | "GIT_EXTERNAL_DIFF"
            )
        {
            command.env_remove(key);
        }
    }
    command
        // The origin reads git's messages ("Needed a single revision",
        // "already exists", "Another git process seems to be running"), so
        // git answers in its own English whatever language the server runs
        // under. Paths and file contents are bytes to git either way.
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", DISABLED_GIT_HELPER)
        .env("SSH_ASKPASS", DISABLED_GIT_HELPER)
        .env("GIT_SSH_COMMAND", DISABLED_GIT_HELPER)
        .args([
            "-c",
            DISABLED_GIT_HOOKS_CONFIG,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.sshCommand=/usr/bin/false",
            "-c",
            "credential.helper=",
            "-c",
            "credential.interactive=never",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.http.allow=always",
            "-c",
            "protocol.https.allow=always",
            "-c",
            // Local bare repositories are used by development/tests. Unknown
            // remote helpers (including ext::) remain denied.
            "protocol.file.allow=always",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "protocol.ssh.allow=never",
            "-c",
            "protocol.git.allow=never",
            "-c",
            "http.followRedirects=initial",
            "-c",
            "fetch.recurseSubmodules=false",
            "-c",
            "push.recurseSubmodules=no",
        ]);
    // On Unix no git of the server's takes a lock on an index only to refresh
    // it (`checkout_index.rs`): `status` asks the variable, and `diff` only
    // the setting. The gits that they and `checkout` start in a repository
    // nested in the workspace, which is somebody else's, get both. With the
    // setting a `diff` of the folder with `--name-only` or `--raw` also lists
    // files that were only touched, and `--exit-code` can count them: a caller
    // that needs one of those refreshes the index first.
    #[cfg(unix)]
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["-c", "diff.autoRefreshIndex=false"]);
    // Without a transfer-speed floor a stalled fetch, push or ls-remote waits
    // forever while the caller holds the workspace locks. Only the HTTP
    // transport reads these settings, so local commands are unaffected. Git
    // lets `GIT_HTTP_LOW_SPEED_*` override every config source, so the
    // environment is pinned to the same values; an inherited value (for
    // example a limit of 0) would otherwise remove the bound.
    let low_speed_limit = HTTP_LOW_SPEED_LIMIT_BYTES_PER_SECOND.to_string();
    let low_speed_time = http_low_speed_time_seconds().to_string();
    command
        .env("GIT_HTTP_LOW_SPEED_LIMIT", &low_speed_limit)
        .env("GIT_HTTP_LOW_SPEED_TIME", &low_speed_time)
        .arg("-c")
        .arg(format!("http.lowSpeedLimit={low_speed_limit}"))
        .arg("-c")
        .arg(format!("http.lowSpeedTime={low_speed_time}"));
    // The stall tests talk to a loopback remote and check the request it
    // received, so a proxy inherited from the test runner must not intercept
    // it. Production commands keep the server's proxy settings.
    #[cfg(test)]
    if HTTP_LOW_SPEED_TIME_OVERRIDE
        .with(std::cell::Cell::get)
        .is_some()
    {
        for key in [
            "http_proxy",
            "HTTP_PROXY",
            "https_proxy",
            "HTTPS_PROXY",
            "all_proxy",
            "ALL_PROXY",
        ] {
            command.env_remove(key);
        }
    }
    command
}

fn workspace_git_lock(workspace_root: &Path) -> Arc<Mutex<()>> {
    let mut locks = WORKSPACE_GIT_LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    locks
        .entry(workspace_root.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

#[cfg(unix)]
pub(crate) fn pin_command_cwd(command: &mut Command, directory: &WorkspaceDir) -> Result<()> {
    let directory_fd = directory
        .duplicate_fd()
        .context("failed to pin command working directory")?;
    // SAFETY: the child-only hook performs one async-signal-safe `fchdir`
    // syscall against an already-open directory fd. It allocates nothing and
    // does not touch shared process state before exec.
    unsafe {
        command.pre_exec(move || {
            rustix::process::fchdir(&directory_fd)
                .map_err(|error| std::io::Error::from_raw_os_error(error.raw_os_error()))
        });
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn pin_command_cwd(command: &mut Command, directory: &WorkspaceDir) -> Result<()> {
    // Windows process spawning exposes only an ambient pathname for cwd, not
    // an inherited directory-handle-relative chdir operation. The surrounding
    // Git layout checks and every HTTP/apply filesystem operation remain
    // capability-handle-relative, but this pathname can still be raced by an
    // unrestricted local process. That is one reason self-hosted Team runtime
    // sharing remains disabled rather than treating this facade as an OS
    // sandbox.
    command.current_dir(directory.ambient_path());
    Ok(())
}

/// Prepares `command`, a git that is to run `args` on the own index of the
/// checkout at `root` (`checkout_index.rs`).
#[cfg(unix)]
pub(crate) fn start_on_index(
    root: &Path,
    args: &[&str],
    command: &mut Command,
) -> std::io::Result<Start> {
    let start = IndexRun::start(root, args)?;
    if let Start::Run(run) = &start {
        on_index(run, command);
    }
    Ok(start)
}

/// Gives `command`, a git that writes the index, the copy that `run` has for
/// it, and has it keep the server's lock on the index open.
#[cfg(unix)]
pub(crate) fn on_index(run: &IndexRun, command: &mut Command) {
    let Some((copy, owner)) = run.copy() else {
        return;
    };
    // The maintenance that git starts by itself after a commit or a merge
    // would run on, with a copy that is gone as its index.
    command
        .env("GIT_INDEX_FILE", copy)
        .args(["-c", "maintenance.auto=false", "-c", "gc.auto=0"]);
    // Close-on-exec in this process, so that no other child gets it.
    let owner = std::os::fd::AsRawFd::as_raw_fd(&owner);
    // SAFETY: one async-signal-safe `fcntl` in the child, before it runs git,
    // on a descriptor that `run` keeps open here until then.
    unsafe {
        command.pre_exec(move || {
            let owner = std::os::fd::BorrowedFd::borrow_raw(owner);
            rustix::io::fcntl_setfd(owner, rustix::io::FdFlags::empty())?;
            Ok(())
        });
    }
}

pub(crate) fn instafy_git_dir(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".instafy").join(".git")
}

/// Whether there is a config, even one that cannot be opened.
fn instafy_git_dir_has_config(workspace_root: &Path) -> bool {
    !WorkspaceDir::open(workspace_root)
        .and_then(|workspace| workspace.entry_kind(".instafy/.git/config"))
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
}

/// Whether `.instafy/.git` may hold commits that exist nowhere else: whether
/// any file lies below `objects`, but for what Git was still writing (`tmp_`)
/// and hidden files. A folder that cannot be read is an error, never a no.
fn instafy_git_dir_holds_objects(workspace_root: &Path) -> std::io::Result<bool> {
    let workspace = WorkspaceDir::open(workspace_root)?;
    let mut folders = vec![".instafy/.git/objects".to_string()];
    while let Some(folder) = folders.pop() {
        let names = match workspace.open_dir(&folder) {
            Ok(folder) => folder.list_names(usize::MAX)?,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for name in names.iter().map(|name| name.to_string_lossy()) {
            if name.starts_with("tmp_") || name.starts_with('.') {
                continue;
            }
            let path = format!("{folder}/{name}");
            if workspace.entry_kind(&path)? == WorkspaceEntryKind::File {
                return Ok(true);
            }
            folders.push(path);
        }
    }
    Ok(false)
}

pub(crate) fn validate_instafy_git_layout(workspace_root: &Path) -> Result<()> {
    let workspace = WorkspaceDir::open(workspace_root)
        .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;
    for relative in [".instafy", ".instafy/.git"] {
        match workspace.entry_kind(relative) {
            Ok(WorkspaceEntryKind::Directory) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => anyhow::bail!("protected git path {relative:?} is not a directory"),
            Err(error) => {
                anyhow::bail!("protected git path {relative:?} is not safely contained: {error}")
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Eq, Ord, PartialEq, PartialOrd)]
struct TrustedGitConfigEntry {
    section: &'static str,
    subsection: Option<String>,
    name: &'static str,
    value: String,
}

fn normalized_git_bool(value: &str) -> Option<String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" | "yes" | "on" | "1" => Some("true".to_string()),
        "false" | "no" | "off" | "0" => Some("false".to_string()),
        _ => None,
    }
}

/// A setting of a git config when it is data, which can name no program, and
/// `None` for every other. `key` is as git lists it, with its section and its
/// name in lower case.
fn trusted_git_config_entry(key: &str, value: &str) -> Option<TrustedGitConfigEntry> {
    let key = key.trim();
    if let Some(name) = key.strip_prefix("core.") {
        let (name, value) = match name {
            "repositoryformatversion" if matches!(value.trim(), "0" | "1") => {
                ("repositoryformatversion", value.trim().to_string())
            }
            "filemode" => ("filemode", normalized_git_bool(value)?),
            "logallrefupdates" => ("logallrefupdates", normalized_git_bool(value)?),
            "ignorecase" => ("ignorecase", normalized_git_bool(value)?),
            "precomposeunicode" => ("precomposeunicode", normalized_git_bool(value)?),
            "symlinks" => ("symlinks", normalized_git_bool(value)?),
            // `core.worktree` and `core.bare` are forced by the sanitizer.
            // All executable/helper-bearing core keys are intentionally dropped.
            _ => return None,
        };
        return Some(TrustedGitConfigEntry {
            section: "core",
            subsection: None,
            name,
            value,
        });
    }

    if let Some(name) = key.strip_prefix("extensions.") {
        let (name, value) = match name {
            "objectformat" if matches!(value.trim(), "sha1" | "sha256") => {
                ("objectformat", value.trim().to_string())
            }
            "refstorage" if matches!(value.trim(), "files" | "reftable") => {
                ("refstorage", value.trim().to_string())
            }
            // In particular, do not preserve worktreeConfig: it would make
            // config.worktree another workspace-controlled config source.
            _ => return None,
        };
        return Some(TrustedGitConfigEntry {
            section: "extensions",
            subsection: None,
            name,
            value,
        });
    }

    if let Some(rest) = key.strip_prefix("remote.") {
        let (remote_name, name) = rest.rsplit_once('.')?;
        if remote_name.is_empty() {
            return None;
        }
        let value = match name {
            // Remote URLs are checked against trusted ServerConfig before every
            // network operation. Protocol allowlisting on the command is a
            // second boundary against URL rewrites or remote helpers.
            "url" => value.to_string(),
            "fetch" => {
                let expected = format!("+refs/heads/*:refs/remotes/{remote_name}/*");
                if value.trim() != expected {
                    return None;
                }
                expected
            }
            _ => return None,
        };
        return Some(TrustedGitConfigEntry {
            section: "remote",
            subsection: Some(remote_name.to_string()),
            name: if name == "url" { "url" } else { "fetch" },
            value,
        });
    }

    if let Some(name) = key.strip_prefix("user.") {
        let name = match name {
            "name" => "name",
            "email" => "email",
            _ => return None,
        };
        return Some(TrustedGitConfigEntry {
            section: "user",
            subsection: None,
            name,
            value: value.to_string(),
        });
    }

    // The seed of the working folder's id (see `crate::working_state`): data
    // only, kept only as a lower-case UUID. A slot is named by a hash of it,
    // so whatever a turn writes here can only rename this folder's own slot.
    if key == crate::working_state::WORKING_SET_CONFIG_KEY.to_ascii_lowercase() {
        let value = value.trim();
        if !crate::working_state::is_working_set_id(value) {
            return None;
        }
        return Some(TrustedGitConfigEntry {
            section: "instafy",
            subsection: None,
            name: "workingSet",
            value: value.to_string(),
        });
    }

    None
}

fn escape_git_config_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\t' => escaped.push_str("\\t"),
            '\u{8}' => escaped.push_str("\\b"),
            character => escaped.push(character),
        }
    }
    escaped
}

fn render_trusted_git_config(mut entries: Vec<TrustedGitConfigEntry>) -> String {
    entries.sort();
    entries.dedup();

    // Single-valued settings keep only their first parsed value. This prevents
    // a second remote URL or identity entry from surviving as a hidden
    // workspace-controlled fallback. The one validated fetch refspec is the
    // only multi-valued shape we retain, and exact duplicates were removed.
    let mut seen_single = HashSet::new();
    entries.retain(|entry| {
        if entry.section == "remote" && entry.name == "fetch" {
            return true;
        }
        seen_single.insert((entry.section, entry.subsection.clone(), entry.name))
    });
    render_git_config(&entries)
}

/// A config file that holds `entries`, in their order.
fn render_git_config(entries: &[TrustedGitConfigEntry]) -> String {
    let mut output = String::new();
    let mut current_section: Option<(&str, Option<&str>)> = None;
    for entry in entries {
        let section = (entry.section, entry.subsection.as_deref());
        if current_section != Some(section) {
            if !output.is_empty() {
                output.push('\n');
            }
            output.push('[');
            output.push_str(entry.section);
            if let Some(subsection) = entry.subsection.as_deref() {
                output.push_str(" \"");
                output.push_str(&escape_git_config_string(subsection));
                output.push('"');
            }
            output.push_str("]\n");
            current_section = Some(section);
        }
        output.push('\t');
        output.push_str(entry.name);
        output.push_str(" = \"");
        output.push_str(&escape_git_config_string(&entry.value));
        output.push_str("\"\n");
    }
    output
}

/// The data-only config each checkout's `.instafy/.git/config` was last
/// reduced to, by path, most recently used last. A file that still holds
/// exactly those bytes is data-only already, so it is not parsed again:
/// before every git command that would otherwise cost one more `git config`
/// process.
static REDUCED_CONFIGS: Lazy<Mutex<ReducedConfigs>> = Lazy::new(Mutex::default);

/// Checkouts whose reduced config is remembered at once; the one used least
/// recently is forgotten first.
const MAX_REDUCED_CONFIGS: usize = 256;

#[derive(Default)]
struct ReducedConfigs {
    by_path: HashMap<PathBuf, Vec<u8>>,
    order: std::collections::VecDeque<PathBuf>,
}

impl ReducedConfigs {
    fn touch(&mut self, config_path: &Path) {
        if let Some(index) = self.order.iter().position(|path| path == config_path) {
            if let Some(path) = self.order.remove(index) {
                self.order.push_back(path);
            }
        }
    }
}

fn already_reduced(config_path: &Path, existing: &[u8]) -> bool {
    let mut reduced = REDUCED_CONFIGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let same = reduced
        .by_path
        .get(config_path)
        .is_some_and(|bytes| bytes.as_slice() == existing);
    if same {
        reduced.touch(config_path);
    }
    same
}

fn remember_reduced(config_path: &Path, bytes: &[u8]) {
    let mut reduced = REDUCED_CONFIGS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if reduced
        .by_path
        .insert(config_path.to_path_buf(), bytes.to_vec())
        .is_some()
    {
        reduced.touch(config_path);
        return;
    }
    reduced.order.push_back(config_path.to_path_buf());
    while reduced.order.len() > MAX_REDUCED_CONFIGS {
        if let Some(oldest) = reduced.order.pop_front() {
            reduced.by_path.remove(&oldest);
        }
    }
}

/// What git lists of the config file `file` as it is written, without the
/// files it includes: each setting ended by a NUL, its key and its value apart
/// by a line break. `command` is the git that lists it, and `file` is named as
/// that git's folder sees it; `config_path` names the file in errors. Listing
/// a config runs nothing it names, and a file git cannot parse is an error.
fn listed_git_config(mut command: Command, file: &Path, config_path: &Path) -> Result<Vec<u8>> {
    let parsed = command
        .arg("config")
        .arg("--file")
        .arg(file)
        .arg("--null")
        .arg("--list")
        .arg("--no-includes")
        .output()
        .with_context(|| format!("failed to inspect git config {:?}", config_path))?;
    if !parsed.status.success() {
        let stderr = String::from_utf8_lossy(&parsed.stderr);
        anyhow::bail!(
            "failed to inspect git config {:?}: {}",
            config_path,
            stderr.trim()
        );
    }
    Ok(parsed.stdout)
}

/// The extensions of a repository's format that an isolated git is not told
/// about, because it reads the repository right without them: which objects
/// are kept or can be fetched, a second name for each object, that a linked
/// work tree is named by a relative path, and that each work tree has a config
/// of its own ([`ListedGitConfig::add_the_work_trees_own`]).
const EXTENSIONS_LEFT_OUT: &[&str] = &[
    "compatobjectformat",
    "noop",
    "noop-v1",
    "partialclone",
    "preciousobjects",
    "relativeworktrees",
    "worktreeconfig",
];

/// The settings of a repository whose config stays as it is, for the config an
/// isolated git reads in its place
/// ([`crate::untrusted_git::IsolatedRepository`]): each key and its value, in
/// the order they are written. A key without a value is a switch that is on.
/// A setting that is not UTF-8 is left out, as every other one that is not
/// kept.
#[derive(Default)]
pub(crate) struct ListedGitConfig(Vec<(String, String)>);

impl ListedGitConfig {
    /// The settings of the config file at `config`, which `command` lists.
    pub(crate) fn listed_by(command: Command, config: &Path) -> Result<Self> {
        let listed = listed_git_config(command, config, config)?;
        let settings = listed
            .split(|byte| *byte == 0)
            .filter_map(|entry| std::str::from_utf8(entry).ok())
            .filter(|entry| !entry.is_empty())
            .map(|entry| {
                let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
                (key.to_string(), value.to_string())
            })
            .collect();
        Ok(Self(settings))
    }

    /// The value git goes by for a setting that has one: the last one written.
    pub(crate) fn last(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .rev()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.trim())
    }

    /// Fails for a repository in a format that is not known here, as git
    /// fails for one it does not know itself: a version above 1, or in version
    /// 1 an extension that is neither kept nor known to change nothing for a
    /// reader ([`EXTENSIONS_LEFT_OUT`]). In version 0 git takes no notice of an
    /// extension it does not know.
    pub(crate) fn ensure_known_format(&self) -> Result<()> {
        match self.last("core.repositoryformatversion") {
            None | Some("0") => return Ok(()),
            Some("1") => {}
            Some(version) => anyhow::bail!("unknown git repository format version {version:?}"),
        }
        for (key, value) in &self.0 {
            let Some(extension) = key.strip_prefix("extensions.") else {
                continue;
            };
            anyhow::ensure!(
                EXTENSIONS_LEFT_OUT.contains(&extension)
                    || trusted_git_config_entry(key, value).is_some(),
                "unknown git repository extension {extension:?} = {value:?}"
            );
        }
        Ok(())
    }

    /// Whether each work tree of the repository has a config of its own, next
    /// to its index (`extensions.worktreeConfig`).
    pub(crate) fn has_one_for_each_work_tree(&self) -> bool {
        self.last("extensions.worktreeconfig")
            .and_then(normalized_git_bool)
            .is_some_and(|on| on == "true")
    }

    /// Adds the settings of a work tree's own config, which git reads after
    /// the one all work trees share. The repository's format is not among
    /// them: git takes it from the shared config alone.
    pub(crate) fn add_the_work_trees_own(&mut self, own: Self) {
        self.0.extend(own.0.into_iter().filter(|(key, _)| {
            key != "core.repositoryformatversion" && !key.starts_with("extensions.")
        }));
    }

    /// The config an isolated git reads: the settings that can name no program
    /// ([`trusted_git_config_entry`], [`isolated_git_config_entry`]), as they
    /// are written and in their order, so that git takes the last of a setting
    /// written twice and each address of a remote as it always does.
    pub(crate) fn data_only(&self) -> String {
        let entries: Vec<TrustedGitConfigEntry> = self
            .0
            .iter()
            .filter_map(|(key, value)| {
                trusted_git_config_entry(key, value)
                    .or_else(|| isolated_git_config_entry(key, value))
            })
            .collect();
        render_git_config(&entries)
    }
}

/// A setting an isolated git is given on top of those the origin keeps in a
/// checkout of its own. None of them can name a program:
///
/// - `core.checkStat` and `core.trustctime` say how the repository tells
///   whether a file changed since its index was written. A copy of a folder
///   keeps its files' sizes and modification times and nothing else of them,
///   and says so with these two. A git that did not read them would read every
///   file of such a folder again for each status.
/// - `core.sparseCheckout` and `core.sparseCheckoutCone` say that the folder
///   leaves out files the index holds. A git that did not read them would not
///   list a file that a command wrote where one is left out.
/// - `core.autocrlf` and `core.eol` ([`line_ending_setting`]) say which line
///   endings a file has in the folder when git stored it with others. A git
///   that did not read them would list such a file as changed when nobody
///   changed it, and write it back with other line endings.
/// - `core.sharedRepository` says who else may read and write the files of the
///   git folder, an index that git writes anew among them.
/// - `branch.<name>.remote` and `branch.<name>.merge` name a branch's upstream,
///   and `remote.<name>.fetch`, in any form, says which ref here stands for it.
///   A git that did not read them would say that the branch has none.
/// - `remote.<name>.pushurl` is where a push would go, which `git remote -v`
///   prints. An isolated git uses no transport.
fn isolated_git_config_entry(key: &str, value: &str) -> Option<TrustedGitConfigEntry> {
    let (section, name) = key.split_once('.')?;
    // The name of a branch or a remote can hold dots itself.
    if let Some((subsection, name)) = name.rsplit_once('.') {
        let (section, name) = [
            ("branch", "merge"),
            ("branch", "remote"),
            ("remote", "fetch"),
            ("remote", "pushurl"),
        ]
        .into_iter()
        .find(|kept| *kept == (section, name))?;
        return Some(TrustedGitConfigEntry {
            section,
            subsection: Some(subsection.to_string()),
            name,
            value: value.to_string(),
        });
    }
    let (name, value) = match key {
        "core.autocrlf" => ("autocrlf", line_ending_setting(key, value)?),
        "core.eol" => ("eol", line_ending_setting(key, value)?),
        "core.sharedrepository" => ("sharedRepository", shared_repository(value)?),
        "core.checkstat" => {
            let value = value.trim().to_ascii_lowercase();
            if !matches!(value.as_str(), "default" | "minimal") {
                return None;
            }
            ("checkStat", value)
        }
        "core.trustctime" => ("trustctime", normalized_git_bool(value)?),
        "core.sparsecheckout" => ("sparseCheckout", normalized_git_bool(value)?),
        "core.sparsecheckoutcone" => ("sparseCheckoutCone", normalized_git_bool(value)?),
        _ => return None,
    };
    Some(TrustedGitConfigEntry {
        section: "core",
        subsection: None,
        name,
        value,
    })
}

/// The value of `core.autocrlf` or `core.eol` when it is one git knows, and
/// `None` for any other value and for every other setting. `key` is as git lists
/// it, in lower case.
pub fn line_ending_setting(key: &str, value: &str) -> Option<String> {
    let value = value.trim().to_ascii_lowercase();
    match key {
        "core.autocrlf" if value == "input" => Some(value),
        "core.autocrlf" => normalized_git_bool(&value),
        "core.eol" if matches!(value.as_str(), "lf" | "crlf" | "native") => Some(value),
        _ => None,
    }
}

/// The value of `core.sharedRepository` when it is one git knows: a word (2 is
/// what `git init` writes for `all`), a switch, or a file mode in octal digits
/// that lets the owner read and write.
fn shared_repository(value: &str) -> Option<String> {
    let value = value.trim();
    if matches!(
        value,
        "umask" | "group" | "all" | "world" | "everybody" | "2"
    ) {
        return Some(value.to_string());
    }
    normalized_git_bool(value).or_else(|| {
        let mode = u32::from_str_radix(value, 8).ok()?;
        (mode & 0o600 == 0o600).then(|| value.to_string())
    })
}

pub(crate) fn refresh_instafy_git_worktree_config(workspace_root: &Path) -> Result<()> {
    let config_path = instafy_git_dir(workspace_root).join("config");
    let workspace = WorkspaceDir::open(workspace_root)
        .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;
    let mut config_file = match workspace.open_file(".instafy/.git/config") {
        Ok(file) => file,
        // Git opens a repository without its config, too. But that is what a
        // deletion or a copy that was cut off leaves, and a save would then
        // delete all files that are missing with the config.
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && !instafy_git_dir_holds_objects(workspace_root)
                    .context("failed to read .instafy/.git/objects")? =>
        {
            return Ok(());
        }
        Err(error) => return Err(error).context("cannot open .instafy/.git/config"),
    };

    let mut existing = Vec::new();
    {
        use std::io::Read as _;
        config_file
            .read_to_end(&mut existing)
            .with_context(|| format!("failed to read git config {:?}", config_path))?;
    }
    // Byte for byte what this function wrote (or found) last time: only
    // data-only settings, and the same work tree.
    if already_reduced(&config_path, &existing) {
        return Ok(());
    }

    // `.instafy/.git` is a reserved, service-owned boundary. Before any Git
    // operation, reduce its local config to data-only repository settings.
    // This removes includes, credential helpers, filters/process drivers,
    // fsmonitor/SSH commands, URL rewrites, aliases, diff/merge drivers, and
    // every other workspace-controlled executable setting. Atomic replacement
    // narrows races, but absolute isolation still requires this directory not
    // be writable by an attacker running as the same OS uid as the server.
    let mut command = server_git_command();
    pin_command_cwd(&mut command, &workspace)?;
    let listed = listed_git_config(command, Path::new(".instafy/.git/config"), &config_path)?;

    let mut entries = Vec::new();
    for raw_entry in listed.split(|byte| *byte == 0) {
        if raw_entry.is_empty() {
            continue;
        }
        let entry = std::str::from_utf8(raw_entry)
            .with_context(|| format!("git config {:?} contains invalid UTF-8", config_path))?;
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        if let Some(entry) = trusted_git_config_entry(&key.to_ascii_lowercase(), value) {
            entries.push(entry);
        }
    }
    entries.retain(|entry| !(entry.section == "core" && entry.name == "bare"));
    entries.push(TrustedGitConfigEntry {
        section: "core",
        subsection: None,
        name: "bare",
        value: "false".to_string(),
    });
    entries.push(TrustedGitConfigEntry {
        section: "core",
        subsection: None,
        name: "worktree",
        value: workspace_root.to_string_lossy().to_string(),
    });

    let sanitized = render_trusted_git_config(entries);
    if existing == sanitized.as_bytes() {
        remember_reduced(&config_path, sanitized.as_bytes());
        return Ok(());
    }

    let git_dir = config_path.parent().context("git config has no parent")?;
    let original_permissions = std::fs::metadata(&config_path)?.permissions();
    let mut replacement = NamedTempFile::new_in(git_dir)
        .with_context(|| format!("failed to create sanitized git config in {git_dir:?}"))?;
    replacement.write_all(sanitized.as_bytes())?;
    replacement.flush()?;
    replacement
        .as_file()
        .set_permissions(original_permissions)?;
    replacement.as_file().sync_all()?;
    replacement
        .persist(&config_path)
        .map_err(|error| error.error)
        .with_context(|| format!("failed to replace git config {:?}", config_path))?;
    sync_directory(git_dir)?;
    remember_reduced(&config_path, sanitized.as_bytes());

    Ok(())
}

fn remove_instafy_git_dir(workspace_root: &Path) -> Result<(), String> {
    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| format!("failed to open workspace: {error}"))?;
    match workspace.remove(".instafy/.git") {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            // `git init` would take over what cannot be deleted, such as a
            // folder of another user. The next apply tries again to delete it.
            let aside = format!(".instafy/origin-staging/{}", Uuid::new_v4());
            workspace
                .rename(".instafy/.git", &aside)
                .map_err(|_| format!("failed to remove protected git dir: {error}"))?;
        }
    }

    Ok(())
}

fn is_git_repo(workspace_root: &Path) -> bool {
    let has_contained_git_dir = WorkspaceDir::open(workspace_root)
        .and_then(|workspace| workspace.entry_kind(".instafy/.git"))
        .is_ok_and(|kind| kind == WorkspaceEntryKind::Directory);
    if !has_contained_git_dir {
        return false;
    }
    git_status_success(workspace_root, &["rev-parse", "--git-dir"]).unwrap_or(false)
}

fn workspace_dir_empty(workspace_root: &Path) -> Result<bool> {
    let entries = std::fs::read_dir(workspace_root)
        .with_context(|| format!("failed to read workspace dir {:?}", workspace_root))?;
    for entry in entries {
        let entry =
            entry.with_context(|| format!("failed to read workspace dir {:?}", workspace_root))?;
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if name == ".instafy" || name == ".git" || name == ".DS_Store" {
            continue;
        }
        return Ok(false);
    }
    Ok(true)
}

fn run_git(workspace_root: &Path, args: &[&str], bearer_token: Option<&str>) -> Result<Output> {
    let (output, again) = run_git_once(workspace_root, args, bearer_token)?;
    if !again {
        return Ok(output);
    }
    // What killed git, as a file cut short while git read it, is often over by
    // now.
    Ok(run_git_once(workspace_root, args, bearer_token)?.0)
}

/// Runs git once in the checkout. With its output, whether to ask it once more:
/// it was killed before it changed the checkout's index (`checkout_index.rs`).
fn run_git_once(
    workspace_root: &Path,
    args: &[&str],
    bearer_token: Option<&str>,
) -> Result<(Output, bool)> {
    validate_instafy_git_layout(workspace_root)?;
    refresh_instafy_git_worktree_config(workspace_root)?;
    let workspace = WorkspaceDir::open(workspace_root)
        .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;

    let mut command = server_git_command();
    pin_command_cwd(&mut command, &workspace)?;
    command
        .arg("--git-dir")
        .arg(".instafy/.git")
        .arg("--work-tree")
        .arg(".");
    if let Some(token) = bearer_token {
        // Through the environment, never the argument list, which any
        // process on the machine can read. `server_git_command` removed every
        // inherited `GIT_CONFIG_*` variable, so this is the only entry.
        command
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.extraHeader")
            .env(
                "GIT_CONFIG_VALUE_0",
                format!("Authorization: Bearer {token}"),
            );
    }
    #[cfg(unix)]
    let index = match start_on_index(workspace_root, args, &mut command)
        .with_context(|| format!("failed to prepare the index for git command {:?}", args))?
    {
        Start::Run(index) => index,
        Start::Busy(output) => return Ok((output, false)),
    };
    let output = command
        .args(args)
        .output()
        .with_context(|| format!("failed to run git command {:?}", args))?;
    #[cfg(unix)]
    let again = index
        .settle(output.status)
        .with_context(|| format!("failed to put in place the index of git command {:?}", args))?;
    #[cfg(not(unix))]
    let again = false;
    Ok((output, again))
}

fn run_git_ok(workspace_root: &Path, args: &[&str], bearer_token: Option<&str>) -> Result<Output> {
    let lock = workspace_git_lock(workspace_root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    let mut lock_wait_attempts = 0usize;
    let mut http_attempts = 0usize;
    loop {
        let output = run_git(workspace_root, args, bearer_token)?;
        if output.status.success() {
            return Ok(output);
        }

        let stderr = String::from_utf8_lossy(&output.stderr);
        let looks_like_lock_error = stderr.contains("index.lock")
            && (stderr.contains("File exists") || stderr.contains("Unable to create"));
        let looks_like_config_lock_error = stderr.contains("could not lock config file")
            && (stderr.contains("File exists") || stderr.contains("Unable to create"));
        let looks_like_ref_lock_error = stderr.contains("cannot lock ref '")
            && stderr.contains("refs/")
            && (stderr.contains("reference already exists")
                || stderr.contains("File exists")
                || stderr.contains("Unable to create"));
        let looks_like_concurrent_git = stderr.contains("Another git process seems to be running");

        // Lockfiles and ref paths may belong to a live Git process. Never
        // delete workspace Git state based only on stderr text; bounded retry
        // is safe, and the caller receives the conflict/error if it persists.
        if (looks_like_lock_error
            || looks_like_config_lock_error
            || looks_like_ref_lock_error
            || looks_like_concurrent_git)
            && lock_wait_attempts < 4
        {
            let delay_ms = 50_u64.saturating_mul(1_u64 << lock_wait_attempts);
            std::thread::sleep(Duration::from_millis(delay_ms));
            lock_wait_attempts += 1;
            continue;
        }

        if http_attempts < 2
            && is_network_git_command(args)
            && looks_like_transient_http_error(&stderr)
        {
            let delay_ms = 250_u64.saturating_mul(1_u64 << http_attempts);
            std::thread::sleep(Duration::from_millis(delay_ms));
            http_attempts += 1;
            continue;
        }

        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        anyhow::bail!(
            "git command failed ({:?}): {}{}",
            args,
            stdout.trim(),
            if stderr.trim().is_empty() {
                "".to_string()
            } else {
                format!("\n{}", stderr.trim())
            }
        );
    }
}

fn git_status_success(workspace_root: &Path, args: &[&str]) -> Result<bool> {
    validate_instafy_git_layout(workspace_root)?;
    refresh_instafy_git_worktree_config(workspace_root)?;
    let workspace = WorkspaceDir::open(workspace_root)
        .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;
    let mut command = server_git_command();
    pin_command_cwd(&mut command, &workspace)?;
    let status = command
        .arg("--git-dir")
        .arg(".instafy/.git")
        .arg("--work-tree")
        .arg(".")
        .args(args)
        .status()
        .with_context(|| format!("failed to run git status check {:?}", args))?;
    Ok(status.success())
}

fn has_tracked_worktree_changes(workspace_root: &Path, bearer_token: Option<&str>) -> Result<bool> {
    let output = run_git_ok(
        workspace_root,
        &[
            "status",
            "--porcelain",
            "--untracked-files=no",
            "--ignore-submodules=all",
        ],
        bearer_token,
    )?;
    Ok(!String::from_utf8_lossy(&output.stdout).trim().is_empty())
}

pub(crate) fn is_network_git_command(args: &[&str]) -> bool {
    matches!(
        args.first().copied().unwrap_or_default(),
        "fetch" | "pull" | "push" | "ls-remote" | "remote"
    )
}

fn stage_applied_paths(workspace_root: &Path, applied_paths: &[String]) -> Result<(), OriginError> {
    git_with_literal_paths(
        workspace_root,
        &[
            "add",
            "--force",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        applied_paths,
    )
}

/// Whether the work tree `root` holds nothing at `path`: nothing is there, or
/// only what is seen through a link in the place of a folder above it. Git
/// stores nothing behind a link.
pub(crate) fn gone(root: &Path, path: &str) -> bool {
    let found = |path: &str| std::fs::symlink_metadata(root.join(path));
    path.match_indices('/')
        .any(|(end, _)| found(&path[..end]).is_ok_and(|above| above.is_symlink()))
        || found(path).is_err_and(|error| nothing_there(&error))
}

/// Whether `error` says that nothing is at the path it was about.
pub(crate) fn nothing_there(error: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// Whether the work tree `root` holds a folder at `path`, and not through a
/// link.
pub(crate) fn is_folder(root: &Path, path: &str) -> bool {
    !gone(root, path)
        && std::fs::symlink_metadata(root.join(path)).is_ok_and(|found| found.is_dir())
}

/// Those of `paths` where the work tree holds something that `.gitignore`
/// names, tracked or not.
pub(crate) fn gitignored(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    paths: &[String],
) -> anyhow::Result<Vec<String>> {
    let root = git.files_root().context("the repository has no files")?;
    // `check-ignore` refuses all of its paths for one behind a link, and for
    // one in a submodule of the index, which it is told not to read. It takes
    // a name for a pattern, unless the name starts with `./`.
    let named: Vec<String> = paths
        .iter()
        .filter(|path| !gone(root, path))
        .map(|path| format!("./{path}"))
        .collect();
    if named.is_empty() {
        return Ok(Vec::new());
    }
    let args = ["check-ignore", "--no-index", "-z", "--stdin"];
    let list = crate::workspace_git::nul_list(&named);
    let output = git.run_opts(
        &args,
        &crate::workspace_git::RunOpts {
            stdin: Some(&list),
            ..Default::default()
        },
    )?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        anyhow::bail!("{}", crate::workspace_git::failure(&args, &output));
    }
    Ok(nul_names(&output.stdout)
        .map(|name| name.trim_start_matches("./").to_string())
        .collect())
}

/// Those of `paths` that are ignored: [`gitignored`], and `index` (the
/// repository's own when `None`) holds nothing there or below. What is
/// tracked, or staged by force, is never ignored.
pub(crate) fn ignored_paths(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    index: Option<&Path>,
    paths: &[String],
) -> anyhow::Result<Vec<String>> {
    let mut ignored = gitignored(git, paths)?;
    let held = indexed(git, index, &ignored)?;
    ignored.retain(|path| {
        let below = format!("{path}/");
        !held.contains(path) && !held.iter().any(|entry| entry.starts_with(&below))
    });
    Ok(ignored)
}

/// What `index` (the repository's own when `None`) holds at `paths` or below.
pub(crate) fn indexed(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    index: Option<&Path>,
    paths: &[String],
) -> anyhow::Result<HashSet<String>> {
    let mut found = HashSet::new();
    // On a Mac, git would look for an argument's composed Unicode form only.
    let as_given = "core.precomposeunicode=false";
    for chunk in paths.chunks(256) {
        let mut args = vec!["-c", as_given, "ls-files", "-z", "--"];
        args.extend(chunk.iter().map(String::as_str));
        found.extend(nul_names(&git.bytes_opts(&args, &by_name(index, None))?));
    }
    Ok(found)
}

/// The files in `folders` that are not as `index` holds them: changed, gone, or
/// new and not ignored. Of a repository in one of them git lists the folder. An
/// error when a name is not valid UTF-8: such a file could not be told apart.
pub(crate) fn changed_in(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    index: &Path,
    folders: &[String],
) -> anyhow::Result<Vec<String>> {
    let list = [
        "ls-files",
        "-z",
        "--modified",
        "--others",
        "--exclude-standard",
        "--",
    ];
    let mut found = Vec::new();
    for chunk in folders.chunks(256) {
        let mut args = list.to_vec();
        args.extend(chunk.iter().map(String::as_str));
        let listed = git.bytes_opts(&args, &by_name(Some(index), None))?;
        std::str::from_utf8(&listed).context("a file has a name that is not valid UTF-8")?;
        found.extend(nul_names(&listed).map(|name| name.trim_end_matches('/').to_string()));
    }
    Ok(found)
}

/// The names in `raw`, as git lists them with `-z`.
fn nul_names(raw: &[u8]) -> impl Iterator<Item = String> + '_ {
    raw.split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
        .map(|name| String::from_utf8_lossy(name).to_string())
}

/// `git add -A` of `paths`, each a name and no pattern: what the work tree
/// holds there goes into `index` (the repository's own when `None`), except
/// what `.gitignore` names. `false` when git refuses one of them: a tracked
/// file of a folder that `.gitignore` names now, a file behind a link, one it
/// may not read. The others may be in then or not: [`add_each`] takes them.
pub(crate) fn add_all(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    index: Option<&Path>,
    paths: &[String],
) -> anyhow::Result<bool> {
    if paths.is_empty() {
        return Ok(true);
    }
    let args = [
        "add",
        "-A",
        "--ignore-errors",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
    ];
    let list = crate::workspace_git::nul_list(paths);
    let output = git.run_opts(&args, &by_name(index, Some(&list)))?;
    if !output.status.success() {
        let refusal = crate::workspace_git::failure(&args, &output);
        tracing::info!(%refusal, "git refused a path, and maybe others with it");
        // On Linux git is killed when a program cuts a file short while git reads
        // it. A lock it left on a temporary index would stop every command after.
        if let Some(index) = index {
            let _ = std::fs::remove_file(index.with_extension("lock"));
        }
    }
    Ok(output.status.success())
}

/// [`add_all`] for paths git refuses as a list: each by its own name, so that
/// none is refused for what is above it. A file or a link goes in, also when it
/// is ignored. What is [`gone`] comes out, and what has a folder in its place:
/// before, so that no deleted attributes are applied and no folder gets its old
/// name back. What is in that folder has names of its own.
///
/// Git takes copies, made by [`copy_files`], and does not read the folder: it
/// gives up on the whole list when a program writes to one of the files
/// meanwhile, or when one comes and goes, as a database and its journal do.
/// Returns what went in otherwise.
///
/// An error when one of the files becomes a folder meanwhile, as it can while
/// an agent works: nothing in that folder goes in, and the next save takes it.
pub(crate) fn add_each(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    index: &Path,
    paths: &[String],
) -> anyhow::Result<ByName> {
    let root = git.files_root().context("the repository has no files")?;
    let (missing, there): (Vec<String>, Vec<String>) =
        paths.iter().cloned().partition(|path| gone(root, path));
    let (replaced, files): (Vec<String>, Vec<String>) =
        there.into_iter().partition(|path| is_folder(root, path));
    let run = |git: crate::workspace_git::WorkspaceGit<'_>,
               args: &[&str],
               paths: &[String]|
     -> anyhow::Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let list = crate::workspace_git::nul_list(paths);
        git.ok_opts(args, &by_name(Some(index), Some(&list)))
    };
    let remove = ["update-index", "--force-remove", "-z", "--stdin"];
    let mut removed: Vec<String> = indexed(git, Some(index), &missing)?.into_iter().collect();
    removed.extend(replaced);
    run(*git, &remove, &removed)?;

    // `--force` skips the ignore rules, and only here: for copies of files and
    // links that have names of their own. It touches no ref.
    let add = [
        "add",
        "--force",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
    ];
    // On a disk that ignores case, a folder of the copies is spelled as the
    // first file in it spells it, and git leaves out a new file that spells it
    // otherwise, as in a folder renamed by case only: new files go first.
    let held = indexed(git, Some(index), &files)?;
    let (held, mut files): (Vec<String>, Vec<String>) =
        files.into_iter().partition(|path| held.contains(path));
    files.extend(held);
    let (mut missing, mut left) = (Vec::new(), ByName::default());
    for files in files.chunks(FILES_COPIED_AT_ONCE) {
        let copies = crate::workspace_git::temp_copies_dir(git)?;
        let made = copy_files(root, files, copies.path())?;
        run(git.with_work_tree(copies.path()), &add, &made.copied)?;
        missing.extend(made.gone);
        left.busy.extend(made.busy);
        left.too_long.extend(made.too_long);
    }
    let removed: Vec<String> = indexed(git, Some(index), &missing)?.into_iter().collect();
    run(*git, &remove, &removed)?;
    Ok(left)
}

/// The files `paths` of `tree` as a checkout writes them, in a folder of their
/// own: with the ends of lines and the encoding that the attributes of `tree`
/// name, as that folder has no others.
#[cfg(unix)]
pub(crate) fn written_files(
    git: &crate::workspace_git::WorkspaceGit<'_>,
    tree: &str,
    paths: &[String],
) -> anyhow::Result<tempfile::TempDir> {
    let scratch = crate::workspace_git::temp_index_dir(git)?;
    let files = crate::workspace_git::temp_copies_dir(git)?;
    let (index, list) = (
        scratch.path().join("index"),
        crate::workspace_git::nul_list(paths),
    );
    let opts = by_name(Some(&index), Some(&list));
    git.ok_opts(&["read-tree", tree], &opts)?;
    // Of two names that the disk takes for one, the last one stays there too.
    let write = ["checkout-index", "--force", "-q", "-z", "--stdin"];
    git.with_work_tree(files.path()).ok_opts(&write, &opts)?;
    Ok(files)
}

/// What [`add_each`] could not take as the folder holds it.
#[must_use]
#[derive(Debug, Default)]
pub(crate) struct ByName {
    /// Files that changed while each of their copies was made: the last copy
    /// went in, and it may hold parts of two versions.
    pub(crate) busy: Vec<String>,
    /// Files and links with no copy, as the folder of the copies makes their
    /// path longer than the system takes: they keep what the index held.
    pub(crate) too_long: Vec<String>,
}

impl ByName {
    /// For a caller that needs a copy of every file.
    pub(crate) fn all_copied(self) -> anyhow::Result<()> {
        match self.too_long.first() {
            Some(path) => anyhow::bail!("no copy of {path} could be written: its path is too long"),
            None => Ok(()),
        }
    }
}

/// How many files have a copy at a time in [`add_each`], so that a big save
/// does not need the room for all of its files once more.
pub(crate) const FILES_COPIED_AT_ONCE: usize = 256;

/// What [`copy_files`] made of a list of paths.
#[derive(Debug, Default)]
struct Copies {
    /// The names of the copies.
    copied: Vec<String>,
    /// What is [`gone`] by now.
    gone: Vec<String>,
    /// Files whose copy may hold parts of two versions (see [`copy_file`]).
    busy: Vec<String>,
    /// What has no copy, as its path among the copies is longer than the
    /// system takes.
    too_long: Vec<String>,
}

/// Copies the files and links `paths` of `root` into the folder `copies`, each
/// read once, with the `.gitattributes` of the folders above them, which tell
/// git how to store them.
fn copy_files(root: &Path, paths: &[String], copies: &Path) -> anyhow::Result<Copies> {
    let folder = WorkspaceDir::open(root)?;
    let (mut made, mut links) = (Copies::default(), Vec::new());
    let unwritten = |path: &str| format!("no copy of {path} could be written");
    for path in paths {
        match folder.open_file(path) {
            Ok(file) => match copy_file(file, &copies.join(path)) {
                Ok(true) => {}
                Ok(false) => made.busy.push(path.clone()),
                Err(error) if too_long(&error) => {
                    made.too_long.push(path.clone());
                    continue;
                }
                Err(error) => return Err(error).with_context(|| unwritten(path)),
            },
            // Asked again, a file that comes and goes could be back.
            Err(error) if nothing_there(&error) || gone(root, path) => {
                made.gone.push(path.clone());
                continue;
            }
            Err(error) => match std::fs::read_link(root.join(path)) {
                Ok(target) => links.push((path, target)),
                Err(_) => {
                    return Err(error).with_context(|| format!("{path} cannot be read as a file"))
                }
            },
        }
        made.copied.push(path.clone());
    }
    let above = folders_above(&made.copied).into_iter();
    let rules = above.map(|above| format!("{above}/.gitattributes"));
    for rules in rules.chain([".gitattributes".to_string()]) {
        let to = copies.join(&rules);
        // Git follows no link there either, and goes on without what it cannot read.
        if let (false, Ok(file)) = (to.exists(), folder.open_file(&rules)) {
            copy_file(file, &to).with_context(|| unwritten(&rules))?;
        }
    }
    // Last, and none below another, so that no copy is written through a link.
    let folder = WorkspaceDir::open(copies)?;
    for (path, target) in links {
        if let Some((above, _)) = path.rsplit_once('/') {
            folder
                .create_dir_all(above)
                .with_context(|| unwritten(path))?;
        }
        match symlink(target, copies.join(path)) {
            Ok(()) => {}
            Err(error) if too_long(&error) => {
                made.copied.retain(|copied| copied != path);
                made.too_long.push(path.clone());
            }
            Err(error) => return Err(error).with_context(|| unwritten(path)),
        }
    }
    Ok(made)
}

/// Whether `error` is that of a path longer than the system takes.
fn too_long(error: &std::io::Error) -> bool {
    error.kind() == ErrorKind::InvalidFilename
}

/// How many copies [`copy_file`] makes of a file that changes meanwhile.
const COPY_TRIES: usize = 3;

/// Writes what `file` holds to a new file `to`, which is runnable if it is.
/// What a program adds meanwhile stays out, as when git reads the file, or a
/// program that never stops could keep the save waiting. A file whose size or
/// time changed while it was copied is copied again. Returns whether the copy
/// is whole: not when the file changed during each of [`COPY_TRIES`] copies,
/// and the last one may then hold parts of two versions.
fn copy_file(mut file: File, to: &Path) -> std::io::Result<bool> {
    use std::io::{Read as _, Seek as _};
    if let Some(above) = to.parent() {
        std::fs::create_dir_all(above)?;
    }
    let mut copy = File::create(to)?;
    let mut found = file.metadata()?;
    let mut whole = false;
    for _ in 0..COPY_TRIES {
        #[cfg(test)]
        crate::test_support::while_copying(to);
        file.rewind()?;
        copy.rewind()?;
        copy.set_len(0)?;
        let copied = std::io::copy(&mut (&mut file).take(found.len()), &mut copy)?;
        let now = file.metadata()?;
        whole = copied == found.len()
            && now.len() == found.len()
            && now.modified().ok() == found.modified().ok();
        found = now;
        if whole {
            break;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if found.permissions().mode() & 0o100 != 0 {
            copy.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(whole)
}

/// Every folder above one of `paths`, the root left out.
pub(crate) fn folders_above(paths: &[String]) -> BTreeSet<String> {
    paths
        .iter()
        .flat_map(|path| path.match_indices('/').map(|(end, _)| &path[..end]))
        .map(str::to_string)
        .collect()
}

/// For a command on `index` whose paths, in `stdin` or its arguments, are
/// names and no patterns.
fn by_name<'a>(
    index: Option<&'a Path>,
    stdin: Option<&'a [u8]>,
) -> crate::workspace_git::RunOpts<'a> {
    crate::workspace_git::RunOpts {
        index_file: index,
        stdin,
        literal_pathspecs: true,
        ..Default::default()
    }
}

fn stage_deleted_paths(workspace_root: &Path, deleted_paths: &[String]) -> Result<(), OriginError> {
    git_with_literal_paths(
        workspace_root,
        &[
            "rm",
            "-r",
            "--ignore-unmatch",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        deleted_paths,
    )
}

/// Run `args` (a command that reads its paths with `--pathspec-from-file=-
/// --pathspec-file-nul`) in the checkout under the workspace's git lock,
/// with `paths` on stdin, each read as a name: an apply's paths come from
/// the request, so they are never arguments of git, and a name such as
/// `notes[1].md` never matches `notes1.md` as a pattern would.
fn git_with_literal_paths<S: AsRef<str>>(
    workspace_root: &Path,
    args: &[&str],
    paths: &[S],
) -> Result<(), OriginError> {
    if paths.is_empty() {
        return Ok(());
    }
    let lock = workspace_git_lock(workspace_root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let list = crate::workspace_git::nul_list(paths);
    crate::workspace_git::WorkspaceGit::new(workspace_root, None)
        .ok_opts(
            args,
            &crate::workspace_git::RunOpts {
                stdin: Some(&list),
                literal_pathspecs: true,
                ..Default::default()
            },
        )
        .map_err(|error| OriginError::internal(error.to_string()))
}

/// Run `args` (a command that reads its paths with `--pathspec-from-file=-
/// --pathspec-file-nul`) in the checkout under the workspace's git lock,
/// with `path` alone on stdin, read as a name, as
/// [`git_with_literal_paths`] does; the output whatever the exit status,
/// for callers that read git's own message.
fn git_literal_path(
    workspace_root: &Path,
    args: &[&str],
    path: &str,
) -> Result<std::process::Output, OriginError> {
    let lock = workspace_git_lock(workspace_root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let list = crate::workspace_git::nul_list(&[path]);
    crate::workspace_git::WorkspaceGit::new(workspace_root, None)
        .run_opts(
            args,
            &crate::workspace_git::RunOpts {
                stdin: Some(&list),
                literal_pathspecs: true,
                ..Default::default()
            },
        )
        .map_err(|error| OriginError::internal(error.to_string()))
}

/// Commit what is staged in the checkout under the workspace's git lock,
/// with `message` on stdin (`--file=-`): an apply's message comes from the
/// request, so it is never an argument of git, and a long one is never cut
/// off by the system's limit on an argument's length.
fn commit_staged(workspace_root: &Path, message: &str) -> Result<(), OriginError> {
    let lock = workspace_git_lock(workspace_root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    crate::workspace_git::WorkspaceGit::new(workspace_root, None)
        .ok_opts(
            &["commit", "--no-gpg-sign", "--file=-"],
            &crate::workspace_git::RunOpts {
                stdin: Some(message.as_bytes()),
                ..Default::default()
            },
        )
        .map_err(|error| OriginError::internal(error.to_string()))
}

/// Unstage what a sync never commits, and list what stays staged, each name
/// followed by a NUL. Local git only: no credential goes with it.
///
/// The names are asked for with `-z`: without it git prints a name that holds
/// a letter outside ASCII in quotes, with escapes, which no reserved path
/// matched, so such a file stayed staged and was committed.
fn unstage_sync_reserved_paths(workspace_root: &Path) -> Result<String, OriginError> {
    let staged = git_stdout(
        workspace_root,
        &["diff", "--cached", "--name-only", "-z"],
        None,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    let reserved = staged
        .split('\0')
        .filter(|path| !path.is_empty() && is_sync_reserved_path(path))
        .collect::<Vec<_>>();
    if reserved.is_empty() {
        return Ok(staged);
    }

    for chunk in reserved.chunks(GIT_STAGE_CHUNK_SIZE) {
        let mut args: Vec<&str> = Vec::with_capacity(2 + chunk.len());
        args.push("reset");
        args.push("--");
        for path in chunk {
            args.push(path);
        }
        run_git_ok(workspace_root, &args, None)
            .map_err(|error| OriginError::internal(error.to_string()))?;
    }

    git_stdout(
        workspace_root,
        &["diff", "--cached", "--name-only", "-z"],
        None,
    )
    .map_err(|error| OriginError::internal(error.to_string()))
}

pub(crate) fn looks_like_transient_http_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    for code in ["500", "502", "503", "504"] {
        if lower.contains(&format!("http {code}")) {
            return true;
        }
        if lower.contains(&format!("error: {code}")) {
            return true;
        }
        if lower.contains(&format!("returned error: {code}")) {
            return true;
        }
    }
    false
}

fn git_stdout(workspace_root: &Path, args: &[&str], bearer_token: Option<&str>) -> Result<String> {
    let output = run_git_ok(workspace_root, args, bearer_token)?;
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .to_string())
}

fn remote_exists(
    workspace_root: &Path,
    remote_name: &str,
    bearer_token: Option<&str>,
) -> Result<bool> {
    let output = run_git(workspace_root, &["remote"], bearer_token)?;
    if !output.status.success() {
        return Ok(false);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout.lines().any(|line| line.trim() == remote_name))
}

pub(crate) struct EmbeddedGitDirGuard {
    workspace: WorkspaceDir,
    renames: Vec<(String, String)>,
}

impl EmbeddedGitDirGuard {
    pub(crate) fn hide(workspace_root: &Path, paths: &[&str]) -> Result<Self> {
        let workspace = WorkspaceDir::open(workspace_root)
            .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;
        let staging_base = ".instafy/origin-staging/embedded-git";
        workspace
            .create_dir_all(staging_base)
            .context("failed to create embedded git staging dir")?;
        let mut candidates = embedded_git_dirs(&workspace, paths)
            .into_iter()
            .collect::<Vec<_>>();
        candidates.sort_by(|a, b| b.split('/').count().cmp(&a.split('/').count()));

        // The guard is there before the first one is hidden: when a later one
        // cannot be moved, it is dropped with the error and puts the earlier
        // ones back. Left in the staging folder, the next apply would clear
        // them away as leftovers.
        let mut guard = Self {
            workspace,
            renames: Vec::new(),
        };
        for candidate in candidates {
            let mut hidden = format!("{staging_base}/{}", Uuid::new_v4());
            for _ in 0..8 {
                if guard.workspace.entry_kind(&hidden).is_err() {
                    break;
                }
                hidden = format!("{staging_base}/{}", Uuid::new_v4());
            }
            guard
                .workspace
                .rename(&candidate, &hidden)
                .with_context(|| {
                    format!(
                        "failed to hide embedded git dir {:?} -> {:?}",
                        candidate, hidden
                    )
                })?;
            guard.renames.push((candidate, hidden));
        }

        Ok(guard)
    }
}

/// The `.git` folders of the repositories nested in `workspace` that hold one
/// of `paths`, or are one of them.
pub(crate) fn embedded_git_dirs(workspace: &WorkspaceDir, paths: &[&str]) -> HashSet<String> {
    let mut found = HashSet::new();
    for path in paths {
        let mut cursor = Path::new(path);
        loop {
            if cursor.as_os_str().is_empty() {
                break;
            }

            let candidate = format!("{}/.git", cursor.to_string_lossy().replace('\\', "/"));
            if matches!(
                workspace.entry_kind(&candidate),
                Ok(WorkspaceEntryKind::Directory)
            ) {
                found.insert(candidate);
            }

            match cursor.parent() {
                Some(parent) => cursor = parent,
                None => break,
            }
        }
    }
    found
}

impl Drop for EmbeddedGitDirGuard {
    fn drop(&mut self) {
        for (original, hidden) in self.renames.iter().rev() {
            let _ = self.workspace.rename(hidden, original);
        }
    }
}

/// A turn must still be able to use a checkout with work parked offline.
pub(crate) fn allow_existing_checkout(
    config: &ServerConfig,
    checkout: Result<(), OriginError>,
) -> Result<(), OriginError> {
    match checkout {
        Ok(()) => Ok(()),
        Err(error) => {
            let has_checkout =
                std::fs::symlink_metadata(config.workspace_root.join(".instafy").join(".git"))
                    .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                    .unwrap_or(false);
            if has_checkout {
                tracing::warn!(
                    ?error,
                    "git checkout refresh failed; publishing from the existing checkout"
                );
                Ok(())
            } else {
                Err(error)
            }
        }
    }
}

pub fn ensure_git_checkout(
    config: &ServerConfig,
    bearer_token: Option<&str>,
) -> Result<(), OriginError> {
    ensure_git_checkout_with_fetch(config, bearer_token, || {
        fetch_checkout(config, bearer_token)
    })
}

fn fetch_checkout(config: &ServerConfig, token: Option<&str>) -> Result<()> {
    run_git_ok(
        &config.workspace_root,
        &["fetch", "--prune", &config.git_remote_name],
        token,
    )?;
    Ok(())
}

pub(crate) fn fetch_refspecs(remote: &str) -> [String; 2] {
    [
        format!("+refs/heads/*:refs/remotes/{remote}/*"),
        format!(
            "+{root}/*:{root}/*",
            root = git_service::policy::RECOVERY_REF_ROOT
        ),
    ]
}

pub(crate) enum RefreshFetch {
    Pending,
    Complete,
    Failed(anyhow::Error),
}

/// Fetch heads and recovery refs together for a warm turn, retaining
/// checkout's tag following and FETCH_HEAD update. Return a result only
/// when the publisher can count the recovery attempt under the same locks.
pub(crate) fn checkout_for_refresh(
    config: &ServerConfig,
    token: Option<&str>,
) -> Result<RefreshFetch, OriginError> {
    let mut fetched = RefreshFetch::Pending;
    let checkout = ensure_git_checkout_with_fetch(config, token, || {
        let remote = &config.git_remote_name;
        let [heads, recovery] = fetch_refspecs(remote);
        match run_git_ok(
            &config.workspace_root,
            &["fetch", "--prune", remote, &heads, &recovery],
            token,
        ) {
            Ok(_) => {
                fetched = RefreshFetch::Complete;
                Ok(())
            }
            // If heads alone work, retry recovery even if a later checkout
            // step fails. Count both attempts only on a complete outage.
            Err(error) => {
                fetch_checkout(config, token).inspect_err(|_| fetched = RefreshFetch::Failed(error))
            }
        }
    });
    if checkout.is_err() && matches!(fetched, RefreshFetch::Complete) {
        fetched = RefreshFetch::Pending;
    }
    allow_existing_checkout(config, checkout)?;
    Ok(fetched)
}

/// Whether the ref is there. A question that Git does not answer is an error,
/// never a no.
fn ref_exists(workspace_root: &Path, name: &str) -> Result<bool, OriginError> {
    crate::workspace_git::WorkspaceGit::new(workspace_root, None)
        .test(&["show-ref", "--verify", "--quiet", name])
        .map_err(|error| OriginError::internal(error.to_string()))
}

/// Makes the branch from the remote's and checks it out. While the remote has
/// no commit, the branch has none either, so that `/git/sync` can push the
/// first one.
fn make_branch(config: &ServerConfig, bearer_token: Option<&str>) -> Result<(), OriginError> {
    let root = config.workspace_root.as_path();
    let branch = config.git_branch.as_str();
    let remote_branch = format!("refs/remotes/{}/{branch}", config.git_remote_name);
    let git = WorkspaceGit::new(root, None);
    let made = if ref_exists(root, &remote_branch)? {
        match git.commit_id(&remote_branch) {
            Ok(Some(tip)) => git.first_checkout(branch, &tip),
            Ok(None) => Err(anyhow::anyhow!("{remote_branch} names no commit")),
            Err(error) => Err(error),
        }
    } else {
        let make = ["checkout", "--no-track", "-b", branch];
        run_git_ok(root, &make, bearer_token).map(drop)
    };
    // Another server on this folder may have made it by now, or may be making
    // it. It keeps its commits, which `-B` would drop.
    made.or_else(|error| git.go_to(branch).map_err(|_| error))
        .map_err(|error| OriginError::internal(error.to_string()))
}

fn ensure_git_checkout_with_fetch(
    config: &ServerConfig,
    bearer_token: Option<&str>,
    fetch_existing: impl FnOnce() -> Result<()>,
) -> Result<(), OriginError> {
    let Some(remote_url) = config.git_remote_url.as_deref() else {
        return Ok(());
    };

    let workspace_root = config.workspace_root.as_path();
    validate_instafy_git_layout(workspace_root)
        .map_err(|error| OriginError::internal(error.to_string()))?;
    let configured = instafy_git_dir_has_config(workspace_root);
    // Git requires a repository for --local. An exact match from the
    // pinned gitdir also answers the repo probe. A miss or error proves
    // nothing, so still check the repo before choosing repair or init.
    let remote_matches = configured && checkout_remote_matches(config, remote_url);
    let no_files = || {
        workspace_dir_empty(workspace_root)
            .map_err(|error| OriginError::internal(error.to_string()))
    };
    let holds_objects = || {
        instafy_git_dir_holds_objects(workspace_root).map_err(|error| {
            OriginError::internal(format!("failed to read .instafy/.git/objects: {error}"))
        })
    };
    let existing_repo = remote_matches
        || (configured
            && match git_status_success(workspace_root, &["rev-parse", "--git-dir"]) {
                Ok(is_one) => is_one,
                // A power cut can spoil the config of a first `git init`.
                Err(_) if no_files()? && !holds_objects()? => false,
                Err(error) => {
                    return Err(OriginError::internal(format!(
                        "failed to open the repository in .instafy/.git: {error:#}"
                    )))
                }
            });
    if existing_repo {
        if !remote_matches {
            repair_checkout_remote(config, remote_url, bearer_token)
                .map_err(|error| OriginError::internal(error.to_string()))?;
        }

        fetch_existing().map_err(|error| OriginError::internal(error.to_string()))?;

        // The first look ends what a server that died has left, as a branch unmade.
        // While there still is a move at the last one, a git is at work, and would
        // write over what is saved from now on, or files cannot be put back.
        let git = WorkspaceGit::new(workspace_root, None);
        again(|| git.ensure_not_moving())
            .map_err(|error| OriginError::internal(error.to_string()))?;
        // Ensure the branch is checked out (or created from the remote tracking ref).
        if ref_exists(workspace_root, &format!("refs/heads/{}", config.git_branch))? {
            // `checkout` takes the lock on the index where nothing is to do,
            // too, and each listing would refuse the agent's git for so long.
            // But it ends a merge or a cherry-pick that somebody has left.
            let left =
                WorkspaceDir::open(workspace_root).is_ok_and(|ws| operation_in_progress(&ws));
            match git.on_branch(&config.git_branch) {
                Ok(true) if !left => Ok(()),
                there => there.and_then(|_| git.go_to(&config.git_branch)),
            }
            .map_err(|error| OriginError::internal(error.to_string()))?;

            let remote_branch_ref = format!(
                "refs/remotes/{}/{}",
                config.git_remote_name, config.git_branch
            );
            // The branch is there, so a missing head is a question that Git did
            // not answer, and nothing moves. Equal tips need no checks and no
            // move, which would rewrite ORIG_HEAD.
            if let (Some(head), Some(tip)) = checkout_tips(workspace_root, &remote_branch_ref)? {
                if head != tip {
                    fast_forward(workspace_root, &head, &tip)
                        .map_err(|error| OriginError::internal(error.to_string()))?;
                }
            }
        } else {
            make_branch(config, bearer_token)?;
        }
    } else {
        // Git also turns down a repository that it cannot read right now, so
        // one with objects stays. But without a config and without a file, it
        // is the rest of a deletion that was cut off.
        if (configured || !no_files()?) && holds_objects()? {
            return Err(OriginError::internal(
                "the repository in .instafy/.git is damaged or not complete; it was kept, because it holds objects"
                    .to_string(),
            ));
        }
        // Fresh checkout into an explicit gitdir to avoid a `.git/` directory in the workspace.
        if !no_files()? {
            return Err(OriginError::internal(
                "workspace root is not empty but ORIGIN_GIT_REMOTE_URL is set".to_string(),
            ));
        }

        WorkspaceDir::open(workspace_root)
            .and_then(|workspace| workspace.create_dir_all(".instafy"))
            .with_context(|| format!("failed to create .instafy dir in {:?}", workspace_root))
            .map_err(|error| OriginError::internal(error.to_string()))?;
        let stale_cleanup_error = remove_instafy_git_dir(workspace_root).err();

        run_git_ok(
            workspace_root,
            &["init", "-b", &config.git_branch],
            bearer_token,
        )
        .map_err(|error| {
            let mut message = error.to_string();
            if let Some(cleanup_error) = stale_cleanup_error {
                message = format!(
                    "git init failed after stale gitdir cleanup error ({cleanup_error}): {message}"
                );
            }
            OriginError::internal(message)
        })?;

        match run_git_ok(
            workspace_root,
            &["remote", "add", &config.git_remote_name, remote_url],
            bearer_token,
        ) {
            Ok(_) => {}
            Err(error) => {
                let message = error.to_string().to_ascii_lowercase();
                if message.contains("already exists") && message.contains("remote") {
                    run_git_ok(
                        workspace_root,
                        &["remote", "set-url", &config.git_remote_name, remote_url],
                        bearer_token,
                    )
                    .map_err(|error| OriginError::internal(error.to_string()))?;
                } else {
                    return Err(OriginError::internal(error.to_string()));
                }
            }
        }

        fetch_checkout(config, bearer_token)
            .map_err(|error| OriginError::internal(error.to_string()))?;

        make_branch(config, bearer_token)?;
    }

    // Rewriting even identical settings invalidates the reduced config and
    // forces another parse and durable replacement before the next command.
    if !existing_repo || !checkout_author_matches(config) {
        let _ = run_git_ok(
            workspace_root,
            &["config", "user.name", &config.git_author_name],
            None,
        );
        let _ = run_git_ok(
            workspace_root,
            &["config", "user.email", &config.git_author_email],
            None,
        );
    }

    let _ = ensure_instafy_info_exclude(workspace_root);

    Ok(())
}

// Read both exact refs after checkout, under the same lock as the old
// remote probe. A missing ref, unsupported Git or ambiguous result still
// needs the individual probes to distinguish a missing remote, an unborn
// branch and a failure to resolve HEAD.
fn checkout_tips(
    root: &Path,
    remote_ref: &str,
) -> Result<(Option<String>, Option<String>), OriginError> {
    if let Ok(output) = run_git_ok(root, &["show-ref", "--verify", "HEAD", remote_ref], None) {
        if let Some((head, remote)) = parse_checkout_tips(&output.stdout, remote_ref) {
            return Ok((Some(head.into()), Some(remote.into())));
        }
    }

    let remote = git_stdout(root, &["show-ref", "--verify", "--hash", remote_ref], None).ok();
    Ok((optional_head_rev(root)?, remote))
}

fn parse_checkout_tips<'a>(output: &'a [u8], remote_ref: &str) -> Option<(&'a str, &'a str)> {
    let output = std::str::from_utf8(output).ok()?.strip_suffix('\n')?;
    let (head, remote) = output.split_once('\n')?;
    let head = head.strip_suffix(" HEAD")?;
    let (remote, name) = remote.split_once(' ')?;
    (name == remote_ref
        && matches!(head.len(), 40 | 64)
        && remote.len() == head.len()
        && is_safe_git_rev(head)
        && is_safe_git_rev(remote))
    .then_some((head, remote))
}

// A persisted checkout may still point at an earlier endpoint. Only skip
// the rewrite for one exact, local URL after the usual config reduction.
fn checkout_remote_matches(config: &ServerConfig, remote_url: &str) -> bool {
    let remote = &config.git_remote_name;
    if remote.is_empty()
        || remote.starts_with('-')
        || remote_url.is_empty()
        || remote_url.starts_with('-')
        || remote_url.contains('\0')
    {
        return false;
    }
    let root = &config.workspace_root;
    let lock = workspace_git_lock(root);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let key = format!("remote.{remote}.url");
    let Ok(result) = run_git(
        root,
        &["config", "--local", "--null", "--get-all", &key],
        None,
    ) else {
        return false;
    };
    result.status.success()
        && result.stdout.strip_suffix(&[0]) == Some(remote_url.as_bytes())
        // A writer may have a replacement in progress. Retain the normal
        // set-url lock retries and failure path in that case.
        && WorkspaceDir::open(root)
            .and_then(|workspace| workspace.entry_kind(".instafy/.git/config.lock"))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
}

fn repair_checkout_remote(
    config: &ServerConfig,
    remote_url: &str,
    bearer_token: Option<&str>,
) -> Result<()> {
    let root = &config.workspace_root;
    let remote = &config.git_remote_name;
    if !remote_exists(root, remote, bearer_token).unwrap_or(false) {
        match run_git_ok(root, &["remote", "add", remote, remote_url], bearer_token) {
            Ok(_) => return Ok(()),
            Err(error) => {
                let message = error.to_string().to_ascii_lowercase();
                if !(message.contains("already exists") && message.contains("remote")) {
                    return Err(error);
                }
            }
        }
    }
    run_git_ok(
        root,
        &["remote", "set-url", remote, remote_url],
        bearer_token,
    )?;
    Ok(())
}

fn checkout_author_matches(config: &ServerConfig) -> bool {
    let Ok(output) = git_stdout(
        &config.workspace_root,
        &[
            "config",
            "--local",
            "--null",
            "--get-regexp",
            r"^user\.(name|email)$",
        ],
        None,
    ) else {
        return false;
    };
    // Git separates key and value with a newline and terminates each pair
    // with NUL. Require exactly one match for each key, in either order.
    let name = format!("user.name\n{}", config.git_author_name);
    let email = format!("user.email\n{}", config.git_author_email);
    let entries = output.split_terminator('\0');
    entries.clone().eq([&name, &email]) || entries.eq([&email, &name])
}

/// Whether somebody has begun a rebase, a merge, a cherry-pick or a revert in the checkout.
pub(crate) fn operation_in_progress(workspace: &WorkspaceDir) -> bool {
    [
        ".instafy/.git/rebase-apply",
        ".instafy/.git/rebase-merge",
        ".instafy/.git/MERGE_HEAD",
        ".instafy/.git/CHERRY_PICK_HEAD",
        ".instafy/.git/REVERT_HEAD",
    ]
    .iter()
    .any(|path| workspace.entry_kind(path).is_ok())
}

/// Keeps read/list calls in sync with remote updates (for example, external pushes): moves the
/// branch, at `head`, forward to the remote's `tip`. Only when it has no commits of its own, when
/// tracked workspace files are clean, and when that deletes no ignored file that took another
/// path's place. Write/sync paths handle all the rest explicitly.
fn fast_forward(workspace_root: &Path, head: &str, tip: &str) -> Result<()> {
    let git = WorkspaceGit::new(workspace_root, None);
    if !git.is_ancestor(head, tip)?
        || has_tracked_worktree_changes(workspace_root, None)?
        || crate::publish::move_would_lose_files(&git, head, tip)?.is_some()
    {
        return Ok(());
    }
    let Err(error) = git.move_branch(Some(head), tip, false) else {
        return Ok(());
    };
    // An edit that came meanwhile, or a commit.
    let why = format!("{error:#}");
    let refusals = [
        "would be overwritten by merge",
        "not uptodate. cannot merge",
        OVERTAKEN,
    ];
    let lower = why.to_ascii_lowercase();
    if refusals.iter().any(|words| lower.contains(words)) {
        return Ok(());
    }
    anyhow::bail!("git fast-forward failed: {why}")
}

fn ensure_instafy_info_exclude(workspace_root: &Path) -> Result<()> {
    let workspace = WorkspaceDir::open(workspace_root)
        .with_context(|| format!("failed to open workspace {:?}", workspace_root))?;
    workspace
        .create_dir_all(".instafy/.git/info")
        .context("failed to create protected git info dir")?;
    let existing = workspace
        .open_file(".instafy/.git/info/exclude")
        .and_then(|mut file| {
            let mut value = String::new();
            use std::io::Read as _;
            file.read_to_string(&mut value)?;
            Ok(value)
        })
        .unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    let deprecated_patterns = ["/AGENTS.md", "/AGENTS.py", "/INSTAFY.md", "/learnings/"];
    let mut removed_deprecated = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if deprecated_patterns
            .iter()
            .any(|pattern| trimmed.eq_ignore_ascii_case(pattern))
        {
            removed_deprecated = true;
            continue;
        }
        lines.push(line.to_string());
    }

    let patterns = [
        "# Instafy workspace metadata (auto-added)",
        "/.instafy/space.json",
        "/.codex/",
        "/.codex-runtime-fallback/",
        "/.agents/.instafy-managed-defaults-state.json",
    ];

    let mut changed = false;
    if removed_deprecated {
        changed = true;
    }
    for pattern in patterns {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            continue;
        }
        let already_present = lines
            .iter()
            .any(|line| line.trim().eq_ignore_ascii_case(trimmed));
        if already_present {
            continue;
        }
        lines.push(trimmed.to_string());
        changed = true;
    }

    if !changed {
        return Ok(());
    }

    let mut out = lines.join("\n");
    out.push('\n');
    let mut contents = out.as_bytes();
    workspace
        .replace_file(".instafy/.git/info/exclude", &mut contents, false)
        .context("failed to write protected git exclude file")?;
    Ok(())
}

pub fn cleanup_origin_staging(workspace_root: &Path) -> Result<(), OriginError> {
    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
    match workspace.remove(".instafy/origin-staging") {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(OriginError::internal(format!(
                "failed to remove origin staging dir: {error}"
            )))
        }
    }
    workspace
        .create_dir_all(".instafy/origin-staging")
        .map_err(|error| {
            OriginError::internal(format!("failed to recreate origin staging dir: {error}"))
        })?;

    Ok(())
}

/// Commit an ordinary scoped writer's files under the caller's workspace apply
/// lock. Unlike trusted imports, this must not force newly ignored files into
/// history. Tracked files remain editable even if an ignore pattern matches.
pub fn commit_visible_paths_locally(
    workspace_root: &Path,
    applied_paths: &[String],
    deleted_paths: &[String],
    message: &str,
) -> Result<Option<String>, OriginError> {
    if is_git_repo(workspace_root) && !applied_paths.is_empty() {
        let input = applied_paths
            .iter()
            .flat_map(|path| path.bytes().chain(std::iter::once(0)))
            .collect::<Vec<_>>();
        let output = crate::workspace_git::WorkspaceGit::new(workspace_root, None)
            .run_opts(
                &["check-ignore", "-z", "--stdin"],
                &crate::workspace_git::RunOpts {
                    stdin: Some(&input),
                    ..Default::default()
                },
            )
            .map_err(|error| OriginError::internal(error.to_string()))?;
        match output.status.code() {
            Some(1) => {}
            Some(0) => {
                return Err(OriginError::conflict(
                    "scoped local commit contains ignored files",
                ))
            }
            _ => {
                return Err(OriginError::internal(
                    "could not verify ignored paths before scoped local commit",
                ))
            }
        }
    }
    commit_apply_locally(workspace_root, applied_paths, deleted_paths, message)
}

/// Commit an apply's `applied_paths` and `deleted_paths` (and nothing else
/// staged) on the checkout, with `message`. Every command it runs is local,
/// so it takes no credential: a caller's bearer never reaches git here.
pub fn commit_apply_locally(
    workspace_root: &Path,
    applied_paths: &[String],
    deleted_paths: &[String],
    message: &str,
) -> Result<Option<String>, OriginError> {
    if !is_git_repo(workspace_root) {
        return Ok(None);
    }

    // Snapshot the real index before clearing it. The import commit is built
    // from only its own paths; afterward the original index is restored and
    // just those touched entries are advanced to the new HEAD. This preserves
    // unrelated staged content byte-for-byte, including partial staging.
    // What the git of a server that died did goes in place before that, and
    // there is no commit while a move of the checkout is not done: the snapshot,
    // put back afterward, would undo either.
    WorkspaceGit::new(workspace_root, None)
        .ensure_not_moving()
        .map_err(|error| OriginError::internal(error.to_string()))?;
    let base_head = optional_head_rev(workspace_root)?;
    let mut index_snapshot = GitIndexSnapshot::capture(workspace_root)?;
    let operation = (|| -> Result<Option<String>, OriginError> {
        let reset_args = if base_head.is_some() {
            &["reset", "--mixed", "HEAD"][..]
        } else {
            &["read-tree", "--empty"][..]
        };
        run_git_ok(workspace_root, reset_args, None)
            .map_err(|error| OriginError::internal(error.to_string()))?;

        let mut touched = Vec::with_capacity(applied_paths.len() + deleted_paths.len());
        touched.extend(applied_paths.iter().map(String::as_str));
        touched.extend(deleted_paths.iter().map(String::as_str));
        let _embedded_guard = EmbeddedGitDirGuard::hide(workspace_root, &touched)
            .map_err(|error| OriginError::internal(error.to_string()))?;

        stage_applied_paths(workspace_root, applied_paths)?;
        stage_deleted_paths(workspace_root, deleted_paths)?;

        let staged = unstage_sync_reserved_paths(workspace_root)?;
        if staged.trim().is_empty() {
            index_snapshot.restore_original()?;
            return Ok(base_head.clone());
        }

        commit_staged(workspace_root, message)?;

        let head = git_stdout(workspace_root, &["rev-parse", "HEAD"], None)
            .map_err(|error| OriginError::internal(error.to_string()))?;
        index_snapshot.restore_original()?;
        reset_index_paths_to_head(workspace_root, &touched)?;
        maybe_fail_commit_apply_after_path_reset()?;
        index_snapshot.flush_after_path_reset()?;
        Ok(Some(head))
    })();

    match operation {
        Ok(head) => Ok(head),
        Err(operation_error) => {
            if let Err(rollback_error) = rollback_failed_local_apply_commit(
                workspace_root,
                base_head.as_deref(),
                &mut index_snapshot,
            ) {
                return Err(OriginError::internal(format!(
                    "local apply commit failed ({operation_error}); rollback also failed: {rollback_error}"
                )));
            }
            Err(operation_error)
        }
    }
}

fn optional_head_rev(workspace_root: &Path) -> Result<Option<String>, OriginError> {
    let output = run_git(workspace_root, &["rev-parse", "--verify", "HEAD"], None)
        .map_err(|error| OriginError::internal(error.to_string()))?;
    if output.status.success() {
        let head = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if is_safe_git_rev(&head) {
            return Ok(Some(head));
        }
        return Err(OriginError::internal(
            "git HEAD resolved to an invalid commit id",
        ));
    }

    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    let unborn = stderr.contains("needed a single revision")
        || stderr.contains("ambiguous argument 'head'")
        || stderr.contains("unknown revision")
        || stderr.contains("bad revision 'head'");
    if unborn {
        return Ok(None);
    }
    Err(OriginError::internal(format!(
        "failed to resolve git HEAD: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    )))
}

fn rollback_failed_local_apply_commit(
    workspace_root: &Path,
    base_head: Option<&str>,
    index_snapshot: &mut GitIndexSnapshot,
) -> Result<()> {
    // The route-level workspace lock guarantees that a changed HEAD here was
    // produced by this apply attempt. CAS on the observed commit still keeps a
    // surprising concurrent ref update from being overwritten silently.
    let current_head =
        optional_head_rev(workspace_root).map_err(|error| anyhow::anyhow!(error.to_string()));
    let head_rollback = match current_head {
        Err(error) => Err(error),
        Ok(current_head) => match (base_head, current_head.as_deref()) {
            (Some(base), Some(current)) if !base.eq_ignore_ascii_case(current) => {
                run_git_ok(workspace_root, &["update-ref", "HEAD", base, current], None).map(|_| ())
            }
            (None, Some(current)) => {
                run_git_ok(workspace_root, &["update-ref", "-d", "HEAD", current], None).map(|_| ())
            }
            (Some(_), None) => Err(anyhow::anyhow!(
                "git HEAD disappeared while rolling back local apply commit"
            )),
            _ => Ok(()),
        },
    };
    // Always put the exact captured index back, even if it had already been
    // restored and then partially rewritten while advancing touched paths.
    let index_rollback = index_snapshot.restore_original_again();
    match (head_rollback, index_rollback) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(head_error), Ok(())) => Err(head_error.context("failed to restore apply HEAD")),
        (Ok(()), Err(index_error)) => {
            Err(anyhow::anyhow!(index_error.to_string()).context("failed to restore apply index"))
        }
        (Err(head_error), Err(index_error)) => {
            anyhow::bail!("failed to restore apply HEAD ({head_error}) and index ({index_error})")
        }
    }
}

#[cfg(test)]
thread_local! {
    static FAIL_COMMIT_APPLY_AFTER_PATH_RESET: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
fn maybe_fail_commit_apply_after_path_reset() -> Result<(), OriginError> {
    let should_fail = FAIL_COMMIT_APPLY_AFTER_PATH_RESET.with(|flag| flag.replace(false));
    if should_fail {
        return Err(OriginError::internal(
            "injected local apply failure after commit",
        ));
    }
    Ok(())
}

#[cfg(not(test))]
fn maybe_fail_commit_apply_after_path_reset() -> Result<(), OriginError> {
    Ok(())
}

struct GitIndexSnapshot {
    index_path: PathBuf,
    backup: NamedTempFile,
    index_existed: bool,
    index_permissions: Option<Permissions>,
    restored: bool,
}

impl GitIndexSnapshot {
    fn capture(workspace_root: &Path) -> Result<Self, OriginError> {
        let git_dir = instafy_git_dir(workspace_root);
        let index_path = git_dir.join("index");
        let backup = NamedTempFile::new_in(&git_dir).map_err(|error| {
            OriginError::internal(format!("failed to create git index backup: {error}"))
        })?;
        let index_metadata = match std::fs::metadata(&index_path) {
            Ok(metadata) => Some(metadata),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => {
                return Err(OriginError::internal(format!(
                    "failed to inspect git index: {error}"
                )))
            }
        };
        let index_existed = index_metadata.is_some();
        let index_permissions = index_metadata.map(|metadata| metadata.permissions());
        if index_existed {
            copy_index(&index_path, backup.path()).map_err(|error| {
                OriginError::internal(format!("failed to snapshot git index: {error}"))
            })?;
            backup.as_file().sync_all().map_err(|error| {
                OriginError::internal(format!("failed to flush git index backup: {error}"))
            })?;
        }
        Ok(Self {
            index_path,
            backup,
            index_existed,
            index_permissions,
            restored: false,
        })
    }

    fn restore_original(&mut self) -> Result<(), OriginError> {
        self.restore().map_err(|error| {
            OriginError::internal(format!("failed to restore original git index: {error}"))
        })
    }

    fn restore_original_again(&mut self) -> Result<(), OriginError> {
        self.restored = false;
        self.restore_original()
    }

    /// `reset_index_paths_to_head` intentionally rewrites the restored index
    /// after the atomic replacement. Reapply the original permissions and
    /// durably flush that final index state as well.
    fn flush_after_path_reset(&self) -> Result<(), OriginError> {
        let flush = || -> Result<()> {
            match File::open(&self.index_path) {
                Ok(index) => {
                    if let Some(permissions) = self.index_permissions.as_ref() {
                        index.set_permissions(permissions.clone())?;
                    }
                    index.sync_all()?;
                }
                Err(error) if error.kind() == ErrorKind::NotFound && !self.index_existed => {}
                Err(error) => return Err(error.into()),
            }
            let parent = self
                .index_path
                .parent()
                .context("git index path has no parent")?;
            sync_directory(parent)
        };
        flush().map_err(|error| {
            OriginError::internal(format!("failed to flush restored git index: {error}"))
        })
    }

    fn restore(&mut self) -> Result<()> {
        if self.restored {
            return Ok(());
        }
        if self.index_existed {
            let parent = self
                .index_path
                .parent()
                .context("git index path has no parent")?;
            let mut replacement = NamedTempFile::new_in(parent)?;
            copy_index(self.backup.path(), replacement.path())?;
            if let Some(permissions) = self.index_permissions.as_ref() {
                replacement.as_file().set_permissions(permissions.clone())?;
            }
            replacement.as_file_mut().sync_all()?;
            replacement.persist(&self.index_path)?;
            sync_directory(parent)?;
        } else {
            match std::fs::remove_file(&self.index_path) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let parent = self
                .index_path
                .parent()
                .context("git index path has no parent")?;
            sync_directory(parent)?;
        }
        self.restored = true;
        Ok(())
    }
}

impl Drop for GitIndexSnapshot {
    fn drop(&mut self) {
        if !self.restored {
            let _ = self.restore();
        }
    }
}

fn sync_directory(path: &Path) -> Result<()> {
    File::open(path)
        .with_context(|| format!("failed to open directory for fsync {path:?}"))?
        .sync_all()
        .with_context(|| format!("failed to fsync directory {path:?}"))
}

fn reset_index_paths_to_head(workspace_root: &Path, touched: &[&str]) -> Result<(), OriginError> {
    git_with_literal_paths(
        workspace_root,
        &[
            "reset",
            "-q",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
        touched,
    )
}

fn is_dependency_churn_path(path: &str) -> bool {
    path.trim()
        .trim_matches('/')
        .split('/')
        .any(|segment| matches!(segment, "node_modules" | ".pnpm-store"))
}

fn is_repo_hygiene_blocked_path(path: &str) -> bool {
    path.trim()
        .trim_matches('/')
        .split('/')
        .any(|segment| segment == "tmp")
}

pub(crate) fn is_sync_reserved_path(path: &str) -> bool {
    let normalized = path.trim().trim_start_matches('/').to_ascii_lowercase();
    let trimmed = normalized.as_str();
    trimmed == ".instafy"
        || trimmed.starts_with(".instafy/")
        || is_reserved_path(trimmed)
        || is_dependency_churn_path(trimmed)
        || is_repo_hygiene_blocked_path(trimmed)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyPathEntry {
    pub path: String,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedded_repo_root: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyPathGroup {
    pub prefix: String,
    pub label: String,
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedded_repo_root: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyPathStatusView {
    pub dirty_count: usize,
    pub dirty_paths: Vec<DirtyPathEntry>,
    pub dirty_groups: Vec<DirtyPathGroup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_prefix: Option<String>,
    pub page_offset: usize,
    pub page_limit: usize,
    pub has_more_files: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryEntry {
    pub commit: String,
    pub short_commit: String,
    pub committed_at: String,
    pub author_name: String,
    pub author_email: String,
    pub subject: String,
    /// Value of the `Instafy-Resolved-By` trailer when present (e.g.
    /// "assistant" for agent-made conflict resolutions).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
    /// The commit's first parent (a revert of the commit undoes its change
    /// against this one). Absent for a root commit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_parent: Option<String>,
    /// How many parents the commit has: more than one is a merge, which a
    /// revert needs a base for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_count: Option<usize>,
    /// Who made the version, when the listing decides it (see
    /// [`HistoryActor::of_author`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<HistoryActor>,
}

/// Who made a version in History.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoryActor {
    /// A person saving in Studio, named by their per-space pseudonym.
    User,
    /// Instafy itself: an origin, a workspace runtime's publish, a service.
    Service,
    /// Anyone else, such as a person committing with their own git identity.
    External,
}

impl HistoryActor {
    /// Decide by the author address: an author pseudonym
    /// (`…@users.noreply.instafy.dev`) is a person; `service_email` (the
    /// origin's own identity) or any other `@instafy.dev` address is
    /// Instafy; anything else is external. Letter case is ignored.
    pub fn of_author(author_email: &str, service_email: &str) -> Self {
        let email = author_email.trim().to_ascii_lowercase();
        if email.ends_with(crate::auth::AUTHOR_PSEUDONYM_DOMAIN) {
            return Self::User;
        }
        let service = service_email.trim().to_ascii_lowercase();
        if (!service.is_empty() && email == service) || email.ends_with("@instafy.dev") {
            return Self::Service;
        }
        Self::External
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryHeadRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_ref: Option<String>,
}

/// The paths of `git status --porcelain=v1 -z` and their two-letter codes.
/// With `-z` every name is printed as it is on disk and ends with a NUL;
/// without it git prints a name that holds a space, a quote or a letter
/// outside ASCII in quotes, with escapes. A rename's or a copy's entry is
/// followed by a second one, the path it came from, which gets the same code.
fn parse_porcelain_status_records(
    status: &str,
    skip: impl Fn(&str) -> bool,
) -> BTreeMap<String, String> {
    let mut entries: BTreeMap<String, String> = BTreeMap::new();
    let mut records = status.split('\0');

    while let Some(record) = records.next() {
        let (Some(code), Some(" "), Some(path)) =
            (record.get(..2), record.get(2..3), record.get(3..))
        else {
            continue;
        };

        let mut record_path = |candidate: &str| {
            let normalized = candidate.trim_end_matches('/');
            if normalized.is_empty() || skip(normalized) {
                return;
            }
            entries
                .entry(normalized.to_string())
                .or_insert_with(|| code.to_string());
        };

        if code.contains(['R', 'C']) {
            if let Some(source) = records.next() {
                record_path(source);
            }
        }
        record_path(path);
    }

    entries
}

fn find_embedded_repo_root(workspace_root: &Path, path: &str) -> Option<String> {
    let workspace = WorkspaceDir::open(workspace_root).ok()?;
    let mut cursor = Path::new(path.trim().trim_matches('/'));

    loop {
        if cursor.as_os_str().is_empty() {
            return None;
        }

        let candidate = format!("{}/.git", cursor.to_string_lossy().replace('\\', "/"));
        if matches!(
            workspace.entry_kind(&candidate),
            Ok(WorkspaceEntryKind::Directory)
        ) {
            return Some(cursor.to_string_lossy().replace('\\', "/"));
        }

        match cursor.parent() {
            Some(parent) => cursor = parent,
            None => return None,
        }
    }
}

fn list_embedded_repo_dirty_files(
    workspace_root: &Path,
    embedded_repo_root: &str,
) -> Result<Vec<DirtyPathEntry>, OriginError> {
    let repo_root = workspace_root.join(embedded_repo_root);
    let inner_entries = list_untrusted_worktree_status(workspace_root, &repo_root)
        .with_context(|| format!("failed to inspect embedded repository {repo_root:?}"))
        .map_err(|error| OriginError::internal(error.to_string()))?;
    let root = embedded_repo_root
        .trim()
        .trim_matches('/')
        .replace('\\', "/");
    let prefixed = inner_entries
        .into_iter()
        .map(|(path, code)| DirtyPathEntry {
            path: format!("{root}/{path}"),
            code,
            embedded_repo_root: Some(root.clone()),
        })
        .collect::<Vec<_>>();

    Ok(prefixed)
}

pub fn list_dirty_files(
    workspace_root: &Path,
    bearer_token: Option<&str>,
) -> Result<Vec<DirtyPathEntry>, OriginError> {
    let status = git_stdout(
        workspace_root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=all",
        ],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    if status.trim().is_empty() {
        return Ok(Vec::new());
    }

    let mut entries = parse_porcelain_status_records(&status, is_sync_reserved_path);
    let mut embedded_roots = entries
        .keys()
        .filter_map(|path| find_embedded_repo_root(workspace_root, path))
        .collect::<Vec<_>>();
    embedded_roots.sort();
    embedded_roots.dedup();

    let mut expanded_embedded_entries = Vec::new();
    for root in &embedded_roots {
        let inner_entries = list_embedded_repo_dirty_files(workspace_root, root)?;
        if inner_entries.is_empty() {
            continue;
        }
        entries.retain(|path, _| path != root && !path.starts_with(&format!("{root}/")));
        expanded_embedded_entries.extend(inner_entries);
    }

    let mut dirty_paths = entries
        .into_iter()
        .map(|(path, code)| DirtyPathEntry {
            embedded_repo_root: find_embedded_repo_root(workspace_root, &path),
            path,
            code,
        })
        .collect::<Vec<_>>();
    dirty_paths.extend(expanded_embedded_entries);
    dirty_paths.sort_by(|a, b| a.path.cmp(&b.path));
    dirty_paths.dedup_by(|a, b| a.path == b.path);
    Ok(dirty_paths)
}

fn normalize_dirty_scope_prefix(scope_prefix: Option<&str>) -> Option<String> {
    let normalized = scope_prefix
        .unwrap_or_default()
        .trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string();
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn dirty_path_relative_to_scope(path: &str, scope_prefix: Option<&str>) -> Option<String> {
    let normalized_path = path.trim().trim_matches('/');
    if normalized_path.is_empty() {
        return None;
    }

    match scope_prefix {
        Some(scope) if !scope.is_empty() => normalized_path
            .strip_prefix(scope)
            .and_then(|remaining| remaining.strip_prefix('/'))
            .map(|remaining| remaining.to_string()),
        _ => Some(normalized_path.to_string()),
    }
}

pub fn summarize_dirty_files(
    entries: &[DirtyPathEntry],
    scope_prefix: Option<&str>,
    offset: usize,
    limit: usize,
) -> DirtyPathStatusView {
    let mut normalized_scope = normalize_dirty_scope_prefix(scope_prefix);
    let (mut direct_files, groups, normalized_scope) = loop {
        let mut direct_files: Vec<DirtyPathEntry> = Vec::new();
        let mut groups: BTreeMap<String, DirtyPathGroup> = BTreeMap::new();

        for entry in entries {
            let Some(relative_path) =
                dirty_path_relative_to_scope(&entry.path, normalized_scope.as_deref())
            else {
                continue;
            };
            if relative_path.is_empty() {
                continue;
            }

            if let Some((segment, _rest)) = relative_path.split_once('/') {
                let prefix = normalized_scope
                    .as_ref()
                    .map(|scope| format!("{scope}/{segment}"))
                    .unwrap_or_else(|| segment.to_string());
                let group = groups
                    .entry(prefix.clone())
                    .or_insert_with(|| DirtyPathGroup {
                        prefix: prefix.clone(),
                        label: segment.to_string(),
                        count: 0,
                        embedded_repo_root: None,
                    });
                group.count += 1;
                if group.embedded_repo_root.is_none() {
                    if let Some(root) = entry.embedded_repo_root.as_deref() {
                        if root == prefix {
                            group.embedded_repo_root = Some(root.to_string());
                        }
                    }
                }
            } else {
                direct_files.push(entry.clone());
            }
        }

        if direct_files.is_empty() && groups.len() == 1 {
            if let Some(next_scope) = groups.keys().next().cloned() {
                if normalized_scope.as_deref() != Some(next_scope.as_str()) {
                    normalized_scope = Some(next_scope);
                    continue;
                }
            }
        }

        break (direct_files, groups, normalized_scope);
    };

    direct_files.sort_by(|a, b| a.path.cmp(&b.path));
    let total_direct_files = direct_files.len();
    let page_limit = limit.clamp(1, 200);
    let page_offset = offset.min(total_direct_files);
    let page_dirty_paths = direct_files
        .into_iter()
        .skip(page_offset)
        .take(page_limit)
        .collect::<Vec<_>>();

    DirtyPathStatusView {
        dirty_count: entries.len(),
        dirty_paths: page_dirty_paths,
        dirty_groups: groups.into_values().collect(),
        scope_prefix: normalized_scope,
        page_offset,
        page_limit,
        has_more_files: page_offset.saturating_add(page_limit) < total_direct_files,
    }
}

/// The `git log` format of one history listing: per commit the id, short
/// id, committer date, author name and email, subject and the
/// `Instafy-Resolved-By` trailer.
///
/// Commit text can hold any byte but NUL, separator bytes included, so the
/// field and record separators carry a random token made for this one
/// listing: no commit written before it can contain them, and no text can
/// split a record or add one. The id comes first and must be a commit id.
pub(crate) struct HistoryFormat {
    field: String,
    record: String,
    token: String,
}

impl HistoryFormat {
    const FIELDS: usize = 7;

    pub(crate) fn new() -> Self {
        let token = Uuid::new_v4().simple().to_string();
        Self {
            field: format!("\u{1f}{token}\u{1f}"),
            record: format!("\u{1e}{token}\u{1e}"),
            token,
        }
    }

    /// The `--pretty=format:` argument.
    pub(crate) fn pretty_arg(&self) -> String {
        let field = format!("%x1f{}%x1f", self.token);
        let record = format!("%x1e{}%x1e", self.token);
        let fields = [
            "%H",
            "%h",
            "%cI",
            "%an",
            "%ae",
            "%s",
            "%(trailers:key=Instafy-Resolved-By,valueonly)",
        ];
        format!("--pretty=format:{}{record}", fields.join(&field))
    }

    /// Parse the output of `git log` run with [`Self::pretty_arg`]. A record
    /// with the wrong number of fields, or whose first field is not a commit
    /// id, is left out. Entries never carry a first parent.
    pub(crate) fn parse(&self, stdout: &str) -> Vec<GitHistoryEntry> {
        let mut entries = Vec::new();
        for raw_record in stdout.split(self.record.as_str()) {
            let record = raw_record.trim();
            if record.is_empty() {
                continue;
            }
            let fields: Vec<&str> = record.split(self.field.as_str()).collect();
            if fields.len() != Self::FIELDS {
                continue;
            }
            let commit = fields[0].trim();
            if !is_full_object_id(commit) {
                continue;
            }
            let resolved_by = fields[6]
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_string);
            entries.push(GitHistoryEntry {
                commit: commit.to_string(),
                short_commit: fields[1].trim().to_string(),
                committed_at: fields[2].trim().to_string(),
                author_name: fields[3].trim().to_string(),
                author_email: fields[4].trim().to_string(),
                subject: fields[5].trim().to_string(),
                resolved_by,
                first_parent: None,
                parent_count: None,
                actor: None,
            });
        }
        entries
    }
}

/// A full 40- or 64-digit hex object id.
pub(crate) fn is_full_object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn list_commit_files(
    workspace_root: &Path,
    commit: &str,
    bearer_token: Option<&str>,
) -> Result<Vec<DirtyPathEntry>, OriginError> {
    let normalized_commit = commit.trim();
    if normalized_commit.is_empty() || !is_git_repo(workspace_root) {
        return Ok(Vec::new());
    }
    if !is_safe_git_rev(normalized_commit) {
        return Err(OriginError::bad_request("invalid git rev"));
    }

    let stdout = git_stdout(
        workspace_root,
        &[
            "show",
            "--format=",
            "--name-status",
            "-z",
            "--find-renames",
            "--find-copies",
            "--end-of-options",
            normalized_commit,
        ],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;

    // With `-z` each field ends with a NUL and every name is printed as it
    // is on disk: a status, then its path, and for a rename or a copy the
    // path it came from first and the path it has now second.
    let mut entries = Vec::new();
    let mut fields = stdout.split('\0');
    while let Some(raw_code) = fields.next() {
        let raw_code = raw_code.trim();
        if raw_code.is_empty() {
            continue;
        }
        let code = raw_code
            .chars()
            .next()
            .map(|value| value.to_string())
            .unwrap_or_default();
        let first_path = fields.next().unwrap_or("");
        let path = if raw_code.starts_with('R') || raw_code.starts_with('C') {
            fields.next().unwrap_or("")
        } else {
            first_path
        };
        if path.is_empty() || is_sync_reserved_path(path) {
            continue;
        }
        entries.push(DirtyPathEntry {
            embedded_repo_root: find_embedded_repo_root(workspace_root, path),
            path: path.to_string(),
            code,
        });
    }

    entries.sort_by(|a, b| a.path.cmp(&b.path));
    entries.dedup_by(|a, b| a.path == b.path);
    Ok(entries)
}

pub fn resolve_history_head_ref(
    workspace_root: &Path,
    bearer_token: Option<&str>,
) -> Result<GitHistoryHeadRef, OriginError> {
    if !is_git_repo(workspace_root) {
        return Ok(GitHistoryHeadRef::default());
    }

    let has_head =
        git_status_success(workspace_root, &["rev-parse", "--verify", "HEAD"]).unwrap_or(false);
    if !has_head {
        return Ok(GitHistoryHeadRef::default());
    }

    if let Ok(branch) = git_stdout(
        workspace_root,
        &["symbolic-ref", "--quiet", "--short", "HEAD"],
        bearer_token,
    ) {
        let branch = branch.trim();
        if !branch.is_empty() {
            let branch = branch.to_string();
            return Ok(GitHistoryHeadRef {
                branch: Some(branch.clone()),
                head_ref: Some(branch),
            });
        }
    }

    if let Ok(head_commit) = git_stdout(
        workspace_root,
        &["rev-parse", "--short", "HEAD"],
        bearer_token,
    ) {
        let head_commit = head_commit.trim();
        if !head_commit.is_empty() {
            return Ok(GitHistoryHeadRef {
                branch: None,
                head_ref: Some(format!("detached @ {head_commit}")),
            });
        }
    }

    Ok(GitHistoryHeadRef::default())
}

#[derive(Debug, Clone, Serialize)]
pub struct GitDiffOutput {
    pub diff: String,
    pub truncated: bool,
}

const MAX_GIT_DIFF_BYTES: usize = 200_000;

fn truncate_diff(mut diff: String) -> GitDiffOutput {
    let mut truncated = false;
    if diff.len() > MAX_GIT_DIFF_BYTES {
        // The cut may fall inside a character, where `String::truncate` panics.
        let mut end = MAX_GIT_DIFF_BYTES;
        while !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
        diff.push_str("\n… (diff truncated)\n");
        truncated = true;
    }

    GitDiffOutput {
        diff: diff.trim_end().to_string(),
        truncated,
    }
}

pub fn diff_for_path(
    workspace_root: &Path,
    path: &str,
    bearer_token: Option<&str>,
) -> Result<GitDiffOutput, OriginError> {
    let normalized = path.trim().trim_start_matches('/').trim_end_matches('/');
    if normalized.is_empty() || is_sync_reserved_path(normalized) {
        return Err(OriginError::bad_request("invalid git diff path"));
    }

    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
    let entry_kind = workspace.entry_kind(normalized).ok();
    if entry_kind == Some(WorkspaceEntryKind::Directory) {
        return Ok(GitDiffOutput {
            diff: format!("Diff preview is not available for directories.\n\nPath: {normalized}"),
            truncated: false,
        });
    }

    let has_head =
        git_status_success(workspace_root, &["rev-parse", "--verify", "HEAD"]).unwrap_or(false);

    let mut diff = if has_head {
        let output = run_git_ok(
            workspace_root,
            &[
                "diff",
                "--no-ext-diff",
                "--patch",
                "--no-color",
                "HEAD",
                "--",
                normalized,
            ],
            bearer_token,
        )
        .map_err(|error| OriginError::internal(error.to_string()))?;
        String::from_utf8_lossy(&output.stdout).to_string()
    } else {
        String::new()
    };

    // Agent changes are auto-synced (committed) right after they are applied, so a
    // working-tree-vs-HEAD diff is empty even though the file just changed. Fall back to
    // the most recent commit that touched this path so the change is still shown.
    if diff.trim().is_empty() && has_head {
        if let Ok(output) = run_git_ok(
            workspace_root,
            &[
                "log",
                "-1",
                "--format=",
                "--no-ext-diff",
                "--patch",
                "--no-color",
                "HEAD",
                "--",
                normalized,
            ],
            bearer_token,
        ) {
            diff = String::from_utf8_lossy(&output.stdout)
                .trim_start()
                .to_string();
        }
    }

    if diff.trim().is_empty() {
        if entry_kind == Some(WorkspaceEntryKind::File) {
            let mut file = workspace
                .open_file(normalized)
                .map_err(|error| OriginError::internal(format!("failed to open file: {error}")))?;
            let mut bytes = Vec::new();
            use std::io::Read as _;
            file.read_to_end(&mut bytes)
                .map_err(|error| OriginError::internal(format!("failed to read file: {error}")))?;

            if bytes.iter().any(|byte| *byte == 0) {
                diff = format!("Binary file: {normalized}");
            } else {
                let contents = String::from_utf8_lossy(&bytes).to_string();
                let line_count = contents.lines().count();

                let mut out = String::new();
                out.push_str(&format!("diff --git a/{normalized} b/{normalized}\n"));
                out.push_str("new file mode 100644\n");
                out.push_str("--- /dev/null\n");
                out.push_str(&format!("+++ b/{normalized}\n"));
                out.push_str(&format!("@@ -0,0 +1,{} @@\n", line_count));
                for line in contents.lines() {
                    out.push('+');
                    out.push_str(line);
                    out.push('\n');
                }
                diff = out;
            }
        } else if entry_kind.is_some() {
            diff = format!("Diff preview unavailable.\n\nPath: {normalized}");
        }
    }

    Ok(truncate_diff(diff))
}

/// Revs accepted from callers are commit ids only (the frontend sends full
/// shas). Anything else — names, ranges, and especially values starting with
/// `-` — is rejected so query params can never be parsed as git options
/// (e.g. `--output=<path>` would write outside the workspace).
pub(crate) fn is_safe_git_rev(rev: &str) -> bool {
    !rev.is_empty() && rev.len() <= 64 && rev.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Current HEAD commit of the workspace repo, if any.
pub fn head_rev(workspace_root: &Path, bearer_token: Option<&str>) -> Option<String> {
    if !is_git_repo(workspace_root) {
        return None;
    }
    git_stdout(workspace_root, &["rev-parse", "HEAD"], bearer_token)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Tree-to-tree diff for one path between an explicit base commit and either an
/// explicit head commit or the working tree. Unlike `git show`/`git log -1 -p`,
/// this does not rely on parent links, so it renders real edit diffs on
/// snapshot-history origins where each sync is a fresh commit.
pub fn diff_for_path_between(
    workspace_root: &Path,
    base: &str,
    head: Option<&str>,
    path: &str,
    bearer_token: Option<&str>,
) -> Result<GitDiffOutput, OriginError> {
    let normalized_base = base.trim();
    let normalized_head = head.map(str::trim).filter(|value| !value.is_empty());
    let normalized_path = path.trim().trim_start_matches('/').trim_end_matches('/');
    if normalized_path.is_empty() || is_sync_reserved_path(normalized_path) {
        return Err(OriginError::bad_request("invalid git diff path"));
    }
    if !is_safe_git_rev(normalized_base)
        || normalized_head.is_some_and(|head| !is_safe_git_rev(head))
    {
        return Err(OriginError::bad_request("invalid git rev"));
    }

    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--patch",
        "--no-color",
        normalized_base,
    ];
    if let Some(head) = normalized_head {
        args.push(head);
    }
    args.extend(["--", normalized_path]);

    let output = run_git_ok(workspace_root, &args, bearer_token)
        .map_err(|error| OriginError::internal(error.to_string()))?;
    let diff = String::from_utf8_lossy(&output.stdout).to_string();
    Ok(truncate_diff(diff))
}

pub fn diff_for_path_at_commit(
    workspace_root: &Path,
    commit: &str,
    path: &str,
    bearer_token: Option<&str>,
) -> Result<GitDiffOutput, OriginError> {
    let normalized_commit = commit.trim();
    let normalized_path = path.trim().trim_start_matches('/').trim_end_matches('/');
    if normalized_path.is_empty() || is_sync_reserved_path(normalized_path) {
        return Err(OriginError::bad_request("invalid git diff path"));
    }
    if !is_safe_git_rev(normalized_commit) {
        return Err(OriginError::bad_request("invalid git rev"));
    }

    let output = run_git_ok(
        workspace_root,
        &[
            "show",
            "--no-ext-diff",
            "--patch",
            "--no-color",
            normalized_commit,
            "--",
            normalized_path,
        ],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    let diff = String::from_utf8_lossy(&output.stdout).to_string();
    if diff.trim().is_empty() {
        return Ok(GitDiffOutput {
            diff: format!(
                "No line-by-line diff available for saved version path.\n\nCommit: {normalized_commit}\nPath: {normalized_path}"
            ),
            truncated: false,
        });
    }

    Ok(truncate_diff(diff))
}

#[derive(Debug, Clone, Serialize)]
pub struct GitRevertSummary {
    pub reverted: Vec<String>,
    pub removed: Vec<String>,
}

/// The paths of `expected` a revert may put back: each must still hold the
/// blob it names (`None`: nothing there), as a turn left it before it was
/// stopped. A path that reads as `HEAD` has it holds nothing of that change
/// any more (a save took it in, or it was put back already) and is left
/// out. Any other path changed since then, so the revert would take back
/// work that is not the turn's: the whole revert is refused (409
/// `head_moved`) and nothing is put back.
pub fn paths_still_as_expected(
    workspace_root: &Path,
    expected: &BTreeMap<String, Option<String>>,
) -> Result<Vec<String>, OriginError> {
    let internal = |error: anyhow::Error| OriginError::internal(format!("{error:#}"));
    let workspace = WorkspaceDir::open(workspace_root)
        .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
    let git = crate::workspace_git::WorkspaceGit::new(workspace_root, None);
    let paths: Vec<String> = expected.keys().cloned().collect();
    let saved = match git.commit_id("HEAD").map_err(internal)? {
        Some(head) => git.entries_by_path(&head, &paths).map_err(internal)?,
        None => BTreeMap::new(),
    };
    let mut still = Vec::new();
    let mut changed = Vec::new();
    for (path, wanted) in expected {
        // `None` when the path holds what no blob id stands for (a folder,
        // a link): it never matches.
        let current = crate::workspace_git::workspace_path_blob(&workspace, path).ok();
        let as_saved = match saved.get(path) {
            None => Some(None),
            Some(entry)
                if entry.kind == "blob" && matches!(entry.mode.as_str(), "100644" | "100755") =>
            {
                Some(Some(entry.oid.clone()))
            }
            Some(_) => None,
        };
        if current.is_some() && current == as_saved {
            continue;
        }
        if current.as_ref() == Some(wanted) {
            still.push(path.clone());
        } else {
            changed.push(path.clone());
        }
    }
    if !changed.is_empty() {
        return Err(OriginError::conflict_paths(
            "head_moved",
            "files changed since the turn left them",
            changed,
        ));
    }
    Ok(still)
}

/// Before a revert that keeps what it undoes: the work-tree copies of
/// `paths` that differ from `HEAD`, kept on an `undone` recovery ref (local
/// until the next publish, refresh or stop pushes it). Paths a save never
/// publishes stay out, as a save leaves them out. `None` when nothing
/// differs from `HEAD`, or the checkout has no commit yet.
pub fn keep_worktree_copies(
    config: &ServerConfig,
    workspace_root: &Path,
    paths: &[String],
) -> Result<Option<crate::recovery::RecoveryRefReport>, OriginError> {
    keep_worktree_copies_as(
        workspace_root,
        paths,
        crate::workspace_git::GitIdentity::new(&config.git_author_name, &config.git_author_email),
        config.origin_id,
    )
}

/// [`keep_worktree_copies`], kept by `author` for the origin `origin_id`.
fn keep_worktree_copies_as(
    workspace_root: &Path,
    paths: &[String],
    author: crate::workspace_git::GitIdentity,
    origin_id: Uuid,
) -> Result<Option<crate::recovery::RecoveryRefReport>, OriginError> {
    let mut kept: Vec<String> = paths
        .iter()
        .map(|path| path.trim().trim_end_matches('/').to_string())
        .filter(|path| {
            !path.is_empty()
                && !is_sync_reserved_path(path)
                && !crate::publish_policy::is_unpublishable(path)
                && !crate::publish_policy::is_unsafe_path(path)
        })
        .collect();
    kept.sort();
    kept.dedup();
    if kept.is_empty() {
        return Ok(None);
    }
    let git = crate::workspace_git::WorkspaceGit::new(workspace_root, None);
    let internal = |error: anyhow::Error| OriginError::internal(format!("{error:#}"));
    let Some(head) = git.commit_id("HEAD").map_err(internal)? else {
        return Ok(None);
    };
    crate::recovery::park_worktree_paths(
        &git,
        &head,
        &kept,
        crate::recovery::RecoveryKind::Undone,
        author,
        origin_id,
    )
    .map_err(internal)
}

/// A stopped turn's unsaved change, put back with what it held kept: what a
/// person's Undo of it does once the folder is held (`/git/revert` with
/// `keep` and `expected`). `expected` names what the turn left in each file.
/// The files that still hold it go back as `HEAD` has them, after their
/// work-tree copies went to an `undone` recovery ref, so History lists them
/// under Unsaved work. A file that reads as `HEAD` has it is left alone, and
/// one changed since refuses the whole of it (409 `head_moved`): nothing
/// moves. Nothing is put back that could not be kept first.
pub fn put_back_kept(
    workspace_root: &Path,
    expected: &BTreeMap<String, Option<String>>,
    author: crate::workspace_git::GitIdentity,
    origin_id: Uuid,
) -> Result<GitRevertSummary, OriginError> {
    let still = paths_still_as_expected(workspace_root, expected)?;
    if still.is_empty() {
        return Ok(GitRevertSummary {
            reverted: Vec::new(),
            removed: Vec::new(),
        });
    }
    if keep_worktree_copies_as(workspace_root, &still, author, origin_id)?.is_none() {
        return Err(OriginError::conflict(
            "the change could not be kept, so it was not put back",
        ));
    }
    revert_paths(workspace_root, &still)
}

/// Put each of `paths` back as `HEAD` has it, or remove it when `HEAD`
/// lacks it. Local git only, so no credential goes with it, and every path
/// reaches git on stdin as a name ([`git_literal_path`]): a request's
/// `notes[1].md` is never a pattern that also puts back `notes1.md`.
pub fn revert_paths(
    workspace_root: &Path,
    paths: &[String],
) -> Result<GitRevertSummary, OriginError> {
    let mut touched = paths
        .iter()
        .map(|path| path.trim().trim_end_matches('/'))
        .filter(|path| !path.is_empty() && !is_sync_reserved_path(path))
        .map(|path| path.to_string())
        .collect::<Vec<_>>();
    touched.sort();
    touched.dedup();

    if touched.is_empty() {
        return Ok(GitRevertSummary {
            reverted: Vec::new(),
            removed: Vec::new(),
        });
    }

    let touched_refs = touched.iter().map(|path| path.as_str()).collect::<Vec<_>>();
    let _embedded_guard = EmbeddedGitDirGuard::hide(workspace_root, &touched_refs)
        .map_err(|error| OriginError::internal(error.to_string()))?;

    // Without a `HEAD` every path is removed, so an error here fails the
    // discard and nothing moves. An error covers a question git could not be
    // asked: the checks of `.instafy/.git` and its config that run first
    // fail, or git does not start. It does not cover a git that started and
    // failed: `git_status_success` answers `Ok(false)` for every exit but
    // success (128 for a damaged `.instafy/.git/HEAD` or a missing git dir,
    // none for a git killed by a signal), which reads as no `HEAD` here, and
    // every path is removed.
    let has_head = git_status_success(workspace_root, &["rev-parse", "--verify", "HEAD"])
        .map_err(|error| OriginError::internal(error.to_string()))?;

    let mut reverted = Vec::new();
    let mut removed = Vec::new();

    for path in touched {
        if has_head {
            let output = git_literal_path(
                workspace_root,
                &[
                    "checkout",
                    "HEAD",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &path,
            )?;

            if output.status.success() {
                reverted.push(path);
                continue;
            }

            let combined = format!("{}{}", String::from_utf8_lossy(&output.stdout).trim(), {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if stderr.trim().is_empty() {
                    "".to_string()
                } else {
                    format!("\n{}", stderr.trim())
                }
            });
            let combined_lower = combined.to_ascii_lowercase();
            let looks_like_pathspec_missing = combined_lower.contains("pathspec")
                && combined_lower.contains("did not match any file");
            let looks_like_invalid_head = combined_lower.contains("invalid reference")
                || combined_lower.contains("bad revision")
                || combined_lower.contains("unknown revision")
                || combined_lower.contains("reference is not a tree");

            if !looks_like_pathspec_missing && !looks_like_invalid_head {
                let message = format!("git checkout HEAD failed for {path}: {}", combined.trim());
                if combined_lower.contains("unmerged")
                    || combined_lower.contains("merge")
                    || combined_lower.contains("conflict")
                {
                    return Err(OriginError::conflict(message));
                }
                return Err(OriginError::internal(message));
            }
        }

        let _ = git_literal_path(
            workspace_root,
            &[
                "rm",
                "--cached",
                "-r",
                "--ignore-unmatch",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            &path,
        );

        let workspace = WorkspaceDir::open(workspace_root)
            .map_err(|error| OriginError::internal(format!("failed to open workspace: {error}")))?;
        if let Err(error) = workspace.remove(path.as_str()) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(OriginError::internal(format!(
                    "failed to remove workspace entry {path}: {error}"
                )));
            }
        }

        removed.push(path);
    }

    Ok(GitRevertSummary { reverted, removed })
}

/// Refresh the configured remote branch without touching HEAD, the worktree,
/// or the index, then return its tip only when it contains `expected_rev`.
/// The explicit remote-tracking refspec avoids merging or checking out remote
/// content as part of this idempotency check.
fn remote_branch_tip_containing_expected_rev(
    config: &ServerConfig,
    workspace_root: &Path,
    expected_rev: &str,
    bearer_token: Option<&str>,
) -> Result<Option<String>, OriginError> {
    let branch_ref = format!("refs/heads/{}", config.git_branch);
    let advertised = git_stdout(
        workspace_root,
        &[
            "ls-remote",
            "--heads",
            config.git_remote_name.as_str(),
            branch_ref.as_str(),
        ],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    let advertised_tip = advertised
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .find(|value| is_safe_git_rev(value));
    let Some(advertised_tip) = advertised_tip else {
        return Ok(None);
    };
    if advertised_tip.eq_ignore_ascii_case(expected_rev) {
        return Ok(Some(advertised_tip.to_string()));
    }

    let tracking_ref = format!(
        "refs/remotes/{}/{}",
        config.git_remote_name, config.git_branch
    );
    let refspec = format!("+{branch_ref}:{tracking_ref}");
    run_git_ok(
        workspace_root,
        &[
            "fetch",
            "--no-tags",
            config.git_remote_name.as_str(),
            refspec.as_str(),
        ],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;

    let contains_expected = git_status_success(
        workspace_root,
        &[
            "merge-base",
            "--is-ancestor",
            expected_rev,
            tracking_ref.as_str(),
        ],
    )
    .unwrap_or(false);
    if !contains_expected {
        return Ok(None);
    }
    let remote_tip = git_stdout(
        workspace_root,
        &["rev-parse", tracking_ref.as_str()],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    Ok(Some(remote_tip))
}

/// Push an already-created commit without inspecting or mutating the index or
/// worktree. The explicit object-id refspec prevents a concurrent HEAD change
/// from causing a different commit to be pushed after validation.
pub fn push_existing_head(
    config: &ServerConfig,
    workspace_root: &Path,
    expected_rev: &str,
    bearer_token: Option<&str>,
) -> Result<String, OriginError> {
    let Some(remote_url) = config.git_remote_url.as_deref() else {
        return Err(OriginError::internal(
            "push_existing_head called without git remote configured",
        ));
    };
    let expected_rev = expected_rev.trim();
    if !is_safe_git_rev(expected_rev) {
        return Err(OriginError::bad_request(
            "expectedRev must be a hexadecimal commit id",
        ));
    }
    if !is_git_repo(workspace_root) {
        return Err(OriginError::conflict(
            "git HEAD is unavailable for expectedRev sync",
        ));
    }

    let current_head = git_stdout(workspace_root, &["rev-parse", "HEAD"], bearer_token)
        .map_err(|_| OriginError::conflict("git HEAD is unavailable for expectedRev sync"))?;

    let has_remote =
        remote_exists(workspace_root, &config.git_remote_name, bearer_token).unwrap_or(false);
    let remote_args = if has_remote {
        vec![
            "remote",
            "set-url",
            config.git_remote_name.as_str(),
            remote_url,
        ]
    } else {
        vec!["remote", "add", config.git_remote_name.as_str(), remote_url]
    };
    run_git_ok(workspace_root, &remote_args, bearer_token)
        .map_err(|error| OriginError::internal(error.to_string()))?;

    let expected_object = format!("{expected_rev}^{{commit}}");
    let expected_exists = git_status_success(
        workspace_root,
        &["cat-file", "-e", expected_object.as_str()],
    )
    .unwrap_or(false);
    if !expected_exists {
        return Err(OriginError::conflict(format!(
            "expected git commit is unavailable: {expected_rev}"
        )));
    }

    // A retry can arrive after both the local and remote branches advanced
    // from expected A to descendant B. Remote containment proves A was
    // published, so acknowledge the requested revision without resetting local
    // HEAD, rewriting the remote, or touching index/worktree state.
    if !current_head.eq_ignore_ascii_case(expected_rev) {
        if remote_branch_tip_containing_expected_rev(
            config,
            workspace_root,
            expected_rev,
            bearer_token,
        )?
        .is_some()
        {
            return Ok(expected_rev.to_string());
        }
        return Err(OriginError::conflict(format!(
            "git HEAD changed and remote does not contain expected commit: expected {expected_rev}, found {current_head}"
        )));
    }

    // A previous push can have succeeded even if its HTTP response was lost.
    // Another writer may then have advanced the branch from A to B. Treat A
    // being in B's history as a successful replay and leave B untouched.
    if remote_branch_tip_containing_expected_rev(
        config,
        workspace_root,
        expected_rev,
        bearer_token,
    )?
    .is_some()
    {
        return Ok(expected_rev.to_string());
    }

    let destination = format!("{current_head}:refs/heads/{}", config.git_branch);
    let push = run_git(
        workspace_root,
        &["push", config.git_remote_name.as_str(), &destination],
        bearer_token,
    )
    .map_err(|error| OriginError::internal(error.to_string()))?;
    if push.status.success() {
        return Ok(current_head);
    }

    let stderr = String::from_utf8_lossy(&push.stderr);
    let lower = stderr.to_ascii_lowercase();
    let non_fast_forward = lower.contains("non-fast-forward")
        || lower.contains("fetch first")
        || lower.contains("[rejected]");
    if non_fast_forward {
        // Close the race between the pre-push ancestry check and the push. A
        // concurrent descendant of the expected commit is still a successful
        // replay; a missing/divergent expected commit remains a conflict.
        if remote_branch_tip_containing_expected_rev(
            config,
            workspace_root,
            expected_rev,
            bearer_token,
        )?
        .is_some()
        {
            return Ok(expected_rev.to_string());
        }
        return Err(OriginError::conflict(format!(
            "git push rejected (non-fast-forward): {}",
            stderr.trim()
        )));
    }
    Err(OriginError::internal(format!(
        "git push failed: {}",
        stderr.trim()
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::Url;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::time::Duration;
    use tempfile::tempdir;

    #[cfg(unix)]
    #[test]
    fn git_fallback_reads_and_reverts_never_follow_outbound_symlinks() {
        let workspace = tempdir().expect("workspace");
        let outside = tempdir().expect("outside");
        let outside_file = outside.path().join("secret.txt");
        fs::write(&outside_file, "outside-secret\n").expect("outside secret");
        symlink(outside.path(), workspace.path().join("escape")).expect("outbound link");

        let diff = diff_for_path(workspace.path(), "escape/secret.txt", None)
            .expect("symlink diff remains contained");
        assert!(!diff.diff.contains("outside-secret"));

        assert!(revert_paths(workspace.path(), &["escape/secret.txt".to_string()]).is_err());
        assert_eq!(
            fs::read_to_string(&outside_file).unwrap(),
            "outside-secret\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn embedded_git_discovery_and_guard_ignore_outbound_symlink_trees() {
        let workspace = tempdir().expect("workspace");
        let outside = tempdir().expect("outside");
        fs::create_dir_all(outside.path().join("project/.git")).expect("outside gitdir");
        fs::write(outside.path().join("project/.git/HEAD"), "outside\n")
            .expect("outside git metadata");
        symlink(outside.path(), workspace.path().join("escape")).expect("outbound link");

        assert_eq!(
            find_embedded_repo_root(workspace.path(), "escape/project/file.txt"),
            None
        );
        {
            let guard = EmbeddedGitDirGuard::hide(workspace.path(), &["escape/project/file.txt"])
                .expect("guard safely ignores outbound tree");
            assert!(guard.renames.is_empty());
            assert!(outside.path().join("project/.git").is_dir());
        }
        assert_eq!(
            fs::read_to_string(outside.path().join("project/.git/HEAD")).unwrap(),
            "outside\n"
        );
    }

    /// What was a link when it was copied can be a file or a folder when it is
    /// read again. No copy is written to where the link leads.
    #[cfg(unix)]
    #[test]
    fn no_copy_is_written_through_a_link() {
        let dir = tempdir().expect("a folder");
        let [root, outside] = ["root", "outside"].map(|name| dir.path().join(name));
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        std::thread::scope(|scope| {
            let changes = scope.spawn(|| {
                let (rules, folder) = (root.join(".gitattributes"), root.join("a"));
                for _ in 0..1000 {
                    symlink(outside.join("rules"), &rules).unwrap();
                    symlink(&outside, &folder).unwrap();
                    fs::remove_file(&rules).unwrap();
                    fs::remove_file(&folder).unwrap();
                    fs::write(&rules, "* text\n").unwrap();
                    fs::create_dir(&folder).unwrap();
                    fs::write(folder.join("b"), "b\n").unwrap();
                    symlink("b", folder.join("link")).unwrap();
                    fs::remove_file(&rules).unwrap();
                    fs::remove_dir_all(&folder).unwrap();
                }
            });
            let paths = [".gitattributes", "a", "a/b", "a/link"].map(str::to_string);
            while !changes.is_finished() {
                let copies = tempfile::tempdir_in(dir.path()).unwrap();
                let _ = copy_files(&root, &paths, copies.path());
            }
        });
        let written: Vec<_> = fs::read_dir(&outside).unwrap().collect();
        assert!(written.is_empty(), "{written:?}");
    }

    /// A file that comes and goes, as a database's journal does with each write,
    /// has a copy or is gone. It is no error, also when it is back by then.
    #[test]
    fn a_file_that_comes_and_goes_has_a_copy_or_is_gone() {
        let dir = tempdir().expect("a folder");
        let root = dir.path().join("root");
        fs::create_dir(&root).unwrap();
        let paths = ["app.db-journal".to_string()];
        std::thread::scope(|scope| {
            let changes = scope.spawn(|| {
                let journal = root.join(&paths[0]);
                for _ in 0..3000 {
                    fs::write(&journal, "text\n").unwrap();
                    fs::remove_file(&journal).unwrap();
                }
            });
            while !changes.is_finished() {
                let copies = tempfile::tempdir_in(dir.path()).unwrap();
                let made = copy_files(&root, &paths, copies.path()).unwrap();
                assert_eq!([made.copied, made.gone].concat(), paths);
            }
        });
    }

    /// What cannot be copied, as on a full disk, is an error that says why. It
    /// is never taken for a file that is gone.
    #[test]
    fn a_copy_that_cannot_be_written_is_an_error() {
        let (root, copies) = (tempdir().unwrap(), tempdir().unwrap());
        for path in ["a", "b"] {
            fs::write(root.path().join(path), "text\n").unwrap();
        }
        fs::create_dir(copies.path().join("b")).unwrap();
        let paths = ["a", "b"].map(str::to_string);
        let error = copy_files(root.path(), &paths, copies.path()).unwrap_err();
        assert_eq!(error.to_string(), "no copy of b could be written");
    }

    /// A save by name works in a folder given by a relative path: git runs in
    /// the copies, and finds the repository from there.
    #[cfg(unix)]
    #[test]
    fn a_save_by_name_works_in_a_folder_given_by_a_relative_path() {
        let scratch = tempdir().unwrap();
        let here = std::env::current_dir().unwrap();
        // Taken from the copies, the path must lead nowhere. Its `..`s would
        // stop at the root, and so find the repository from anywhere, if the
        // repository were not deeper than the current folder.
        let deep = "w/".repeat(here.components().count());
        let dir = scratch.path().canonicalize().unwrap().join(deep);
        crate::test_support::init_workspace_repo(&dir);
        fs::write(dir.join("a.txt"), "a\n").unwrap();
        let common = here
            .ancestors()
            .find(|above| dir.starts_with(above))
            .unwrap();
        let up = "../".repeat(here.strip_prefix(common).unwrap().components().count());
        let root = PathBuf::from(up).join(dir.strip_prefix(common).unwrap());
        assert!(root.is_relative());
        let git = crate::workspace_git::WorkspaceGit::new(&root, None);
        let index = scratch.path().join("index");
        let paths = ["a.txt".to_string()];
        add_each(&git, &index, &paths)
            .unwrap()
            .all_copied()
            .unwrap();
        assert!(indexed(&git, Some(&index), &paths)
            .unwrap()
            .contains("a.txt"));
    }

    /// Hiding the `.git` folders of nested repositories stops at the first one
    /// that cannot be moved. The ones hidden before it were left in the
    /// staging folder then, with nothing to put them back, and the next apply
    /// clears that folder: a nested repository lost its `.git`. They go back
    /// when hiding fails.
    #[cfg(unix)]
    #[test]
    fn a_nested_git_dir_is_put_back_when_another_cannot_be_hidden() {
        use std::os::unix::fs::PermissionsExt;

        let workspace = tempdir().expect("workspace");
        let outer = workspace.path().join("outer");
        fs::create_dir_all(outer.join(".git")).expect("outer gitdir");
        fs::create_dir_all(outer.join("inner/.git")).expect("inner gitdir");
        fs::write(outer.join("inner/.git/HEAD"), "inner\n").expect("inner git metadata");
        // Nothing leaves a folder that cannot be written to. The deeper one
        // is hidden first, so `outer/inner/.git` is in the staging folder
        // when `outer/.git` cannot follow it.
        fs::set_permissions(&outer, fs::Permissions::from_mode(0o555)).expect("read-only outer");

        let hidden = EmbeddedGitDirGuard::hide(workspace.path(), &["outer/inner/file.txt"]);
        fs::set_permissions(&outer, fs::Permissions::from_mode(0o755)).expect("writable outer");

        assert!(
            hidden.is_err(),
            "a .git left a read-only folder: this test needs a user that one stops, not root"
        );
        assert_eq!(
            fs::read_to_string(outer.join("inner/.git/HEAD")).expect("inner gitdir is back"),
            "inner\n"
        );
        let staging = workspace
            .path()
            .join(".instafy/origin-staging/embedded-git");
        assert_eq!(fs::read_dir(staging).expect("staging folder").count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn protected_git_layout_rejects_an_outbound_instafy_symlink() {
        let workspace = tempdir().expect("workspace");
        let outside = tempdir().expect("outside");
        fs::create_dir_all(outside.path().join(".git")).expect("outside gitdir");
        fs::write(outside.path().join(".git/config"), "outside\n").expect("outside config");
        symlink(outside.path(), workspace.path().join(".instafy")).expect("protected path symlink");

        assert!(validate_instafy_git_layout(workspace.path()).is_err());
        assert!(remove_instafy_git_dir(workspace.path()).is_err());
        assert_eq!(
            fs::read_to_string(outside.path().join(".git/config")).unwrap(),
            "outside\n"
        );
    }

    fn run_git(dir: &Path, args: &[&str]) -> anyhow::Result<()> {
        let output = crate::test_support::plain_git()
            .current_dir(dir)
            .args(args)
            .output()
            .with_context(|| format!("failed to run git {:?}", args))?;
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        anyhow::bail!(
            "git {:?} failed: {}{}",
            args,
            stdout.trim(),
            if stderr.trim().is_empty() {
                "".to_string()
            } else {
                format!("\n{}", stderr.trim())
            }
        );
    }

    fn git_stdout(dir: &Path, args: &[&str]) -> anyhow::Result<String> {
        let output = crate::test_support::plain_git()
            .current_dir(dir)
            .args(args)
            .output()
            .with_context(|| format!("failed to run git {:?}", args))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            anyhow::bail!(
                "git {:?} failed: {}{}",
                args,
                stdout.trim(),
                if stderr.trim().is_empty() {
                    "".to_string()
                } else {
                    format!("\n{}", stderr.trim())
                }
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .trim_end()
            .to_string())
    }

    fn init_repo(dir: &Path, branch: &str) -> anyhow::Result<()> {
        run_git(dir, &["init", "-b", branch])?;
        Ok(())
    }

    fn git_config_get(config_path: &Path, key: &str) -> anyhow::Result<String> {
        let output = crate::test_support::plain_git()
            .arg("config")
            .arg("--file")
            .arg(config_path)
            .arg("--get")
            .arg(key)
            .output()
            .with_context(|| format!("failed to read git config key {key}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            anyhow::bail!("git config --get {key} failed: {}", stderr.trim());
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .trim_end()
            .to_string())
    }

    fn git_config_set(config_path: &Path, key: &str, value: &str) -> anyhow::Result<()> {
        let output = crate::test_support::plain_git()
            .arg("config")
            .arg("--file")
            .arg(config_path)
            .arg(key)
            .arg(value)
            .output()
            .with_context(|| format!("failed to write git config key {key}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            anyhow::bail!("git config {key} failed: {}", stderr.trim());
        }
        Ok(())
    }

    #[test]
    fn run_git_repairs_stale_instafy_worktree_config() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        let config_path = workspace_dir.join(".instafy").join(".git").join("config");
        git_config_set(&config_path, "core.worktree", "/workspaces/missing")?;

        run_git_ok(
            &workspace_dir,
            &[
                "status",
                "--porcelain",
                "--untracked-files=no",
                "--ignore-submodules=all",
            ],
            None,
        )?;

        assert_eq!(
            git_config_get(&config_path, "core.worktree")?,
            workspace_dir.to_string_lossy()
        );
        Ok(())
    }

    /// A config this server already reduced to data-only settings is not
    /// parsed again before the next command. Once the workspace changes it,
    /// it is, and loses what was added.
    #[test]
    fn a_reduced_config_is_parsed_again_only_once_it_changes() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        let config_path = workspace_dir.join(".instafy").join(".git").join("config");
        let log = sandbox.path().join("git.log");
        let _wrapper = crate::test_support::GitWrapper::install(
            sandbox.path(),
            &format!("echo \"$*\" >> '{}'", log.display()),
        );
        let parses = || {
            fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .filter(|line| line.contains("config --file .instafy/.git/config"))
                .count()
        };

        for _ in 0..3 {
            run_git_ok(&workspace_dir, &["rev-parse", "--git-dir"], None)?;
        }
        assert_eq!(parses(), 1);

        let mut text = fs::read_to_string(&config_path)?;
        text.push_str("[alias]\n\tpwn = !touch pwned\n");
        fs::write(&config_path, text)?;
        run_git_ok(&workspace_dir, &["rev-parse", "--git-dir"], None)?;
        assert_eq!(parses(), 2);
        assert!(!fs::read_to_string(&config_path)?.contains("alias"));
        run_git_ok(&workspace_dir, &["rev-parse", "--git-dir"], None)?;
        assert_eq!(parses(), 2);
        Ok(())
    }

    #[test]
    fn run_git_never_deletes_an_unknown_index_lock() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "before\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(workspace_dir.join("README.md"), "after\n")?;
        let lock_path = workspace_dir
            .join(".instafy")
            .join(".git")
            .join("index.lock");
        fs::write(&lock_path, "owned by another git process")?;

        let error = run_git_ok(&workspace_dir, &["add", "--", "README.md"], None)
            .expect_err("live-looking index lock must make the command fail");
        assert!(error.to_string().contains("index.lock"));
        assert_eq!(
            fs::read_to_string(&lock_path)?,
            "owned by another git process"
        );
        Ok(())
    }

    /// A git that is killed while it writes the index leaves no lock behind,
    /// and the command runs once more, and no more than that. A lock that
    /// another process holds stays, and git is not started.
    #[cfg(unix)]
    #[test]
    fn a_command_whose_git_was_killed_runs_once_more() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = committed_workspace(sandbox.path())?;
        let asked = sandbox.path().join("asked");
        for kills in [1, 9] {
            let _killed = crate::test_support::GitWrapper::install(
                sandbox.path(),
                &format!(
                    "case \" $* \" in *\" checkout main \"*)
                       echo \"$GIT_INDEX_FILE\" >> '{0}'
                       [ $(wc -l < '{0}') -gt {kills} ] ||
                         {{ : > \"$GIT_INDEX_FILE.lock\"; kill -s KILL $$; }};; esac",
                    asked.display(),
                ),
            );
            let answer = run_git_ok(&workspace_dir, &["checkout", "main"], None);
            assert_eq!(answer.is_ok(), kills == 1);
            let given = fs::read_to_string(&asked)?;
            assert_eq!(given.lines().count(), 2, "{given}");
            assert!(given
                .lines()
                .all(|index| index.ends_with("/index.lock/index")));
            let left = crate::test_support::index_leftovers(&workspace_dir);
            assert!(left.is_empty(), "{left:?}");
            fs::remove_file(&asked)?;

            let lock = workspace_dir.join(".instafy/.git/index.lock");
            fs::write(&lock, "another git's")?;
            assert!(run_git_ok(&workspace_dir, &["checkout", "main"], None).is_err());
            assert!(!asked.exists(), "git ran on an index in use");
            assert_eq!(fs::read(&lock)?, b"another git's");
            fs::remove_file(&lock)?;
        }
        Ok(())
    }

    #[test]
    fn list_dirty_files_repairs_stale_worktree_and_ignores_instafy_git_metadata(
    ) -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "hello\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;

        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        let config_path = workspace_dir.join(".instafy").join(".git").join("config");
        git_config_set(&config_path, "core.worktree", "/workspaces/missing")?;

        fs::write(workspace_dir.join("README.md"), "hello world\n")?;

        let dirty = list_dirty_files(&workspace_dir, None)?;
        let paths = dirty
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>();

        assert_eq!(paths, vec!["README.md"]);
        assert_eq!(
            git_config_get(&config_path, "core.worktree")?,
            workspace_dir.to_string_lossy()
        );
        Ok(())
    }

    /// A space's folder with one commit, in the layout the origin keeps
    /// (`.instafy/.git`), holding `README.md` and `old name.md`.
    fn committed_workspace(sandbox: &Path) -> anyhow::Result<PathBuf> {
        let workspace_dir = sandbox.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "hello\n")?;
        fs::write(workspace_dir.join("old name.md"), "moved\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        Ok(workspace_dir)
    }

    /// Unless it is asked for `-z`, git prints a name that holds a space, a
    /// quote or a letter outside ASCII in quotes, with escapes
    /// (`"my notes.md"`, `"\303\274bersicht.md"`). The dirty list named such
    /// a file with the quotes and escapes, so nothing that looked the file up
    /// by its path found it.
    #[test]
    fn list_dirty_files_names_files_as_they_are_on_disk() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = committed_workspace(sandbox.path())?;
        fs::write(workspace_dir.join("my notes.md"), "a\n")?;
        fs::write(workspace_dir.join("übersicht.md"), "b\n")?;
        fs::create_dir_all(workspace_dir.join("docs"))?;
        fs::write(workspace_dir.join("docs").join("a \"quoted\" é.md"), "c\n")?;
        // A staged rename is one entry that names both paths.
        run_git_ok(&workspace_dir, &["mv", "old name.md", "new name.md"], None)?;

        let dirty = list_dirty_files(&workspace_dir, None)?;
        let listed = dirty
            .iter()
            .map(|entry| (entry.path.as_str(), entry.code.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            listed,
            vec![
                ("docs/a \"quoted\" é.md", "??"),
                ("my notes.md", "??"),
                ("new name.md", "R "),
                ("old name.md", "R "),
                ("übersicht.md", "??"),
            ]
        );
        Ok(())
    }

    /// A commit's files are named as they are too, a renamed one by its new
    /// name.
    #[test]
    fn list_commit_files_names_files_as_they_are_on_disk() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = committed_workspace(sandbox.path())?;
        fs::write(workspace_dir.join("my notes.md"), "a\n")?;
        fs::write(workspace_dir.join("übersicht.md"), "b\n")?;
        run_git_ok(
            &workspace_dir,
            &["mv", "old name.md", "neuer näme.md"],
            None,
        )?;
        run_git_ok(&workspace_dir, &["add", "-A"], None)?;
        run_git_ok(&workspace_dir, &["commit", "-m", "second"], None)?;

        let head = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;
        let files = list_commit_files(&workspace_dir, &head, None)?;
        let listed = files
            .iter()
            .map(|entry| (entry.path.as_str(), entry.code.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            listed,
            vec![
                ("my notes.md", "A"),
                ("neuer näme.md", "R"),
                ("übersicht.md", "A"),
            ]
        );
        Ok(())
    }

    /// What a sync never commits is unstaged whatever its name: a reserved
    /// file whose name git would quote stayed staged, and was committed.
    #[test]
    fn unstaging_reserved_paths_reads_names_as_they_are_on_disk() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = committed_workspace(sandbox.path())?;
        fs::create_dir_all(workspace_dir.join("node_modules").join("pkg"))?;
        fs::write(
            workspace_dir.join("node_modules").join("pkg").join("é.js"),
            "x\n",
        )?;
        fs::write(workspace_dir.join("übersicht.md"), "b\n")?;
        run_git_ok(
            &workspace_dir,
            &["add", "-f", "--", "node_modules/pkg/é.js", "übersicht.md"],
            None,
        )?;

        let staged = unstage_sync_reserved_paths(&workspace_dir)?;
        assert_eq!(
            staged
                .split('\0')
                .filter(|path| !path.is_empty())
                .collect::<Vec<_>>(),
            vec!["übersicht.md"]
        );
        assert_eq!(
            super::git_stdout(
                &workspace_dir,
                &["diff", "--cached", "--name-only", "-z"],
                None
            )?
            .split('\0')
            .filter(|path| !path.is_empty())
            .collect::<Vec<_>>(),
            vec!["übersicht.md"]
        );
        Ok(())
    }

    #[test]
    fn info_exclude_ignores_space_marker_metadata() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(workspace_dir.join(".instafy").join(".git"))?;

        ensure_instafy_info_exclude(&workspace_dir)?;

        let exclude = fs::read_to_string(
            workspace_dir
                .join(".instafy")
                .join(".git")
                .join("info")
                .join("exclude"),
        )?;
        assert!(
            exclude.lines().any(|line| line == "/.instafy/space.json"),
            "expected .instafy/space.json to be excluded, got: {exclude}"
        );
        Ok(())
    }

    #[test]
    fn list_dirty_files_ignores_space_marker_metadata() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "hello\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;

        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        fs::write(
            workspace_dir.join(".instafy").join("space.json"),
            r#"{"spaceId":"00000000-0000-0000-0000-000000000000"}"#,
        )?;
        fs::write(workspace_dir.join("README.md"), "hello world\n")?;

        let dirty = list_dirty_files(&workspace_dir, None)?;
        let paths = dirty
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>();

        assert_eq!(paths, vec!["README.md"]);
        Ok(())
    }

    #[test]
    fn scoped_local_commit_rejects_new_ignored_files_but_allows_tracked_files() -> anyhow::Result<()>
    {
        let workspace = tempdir()?;
        init_repo(workspace.path(), "main")?;
        run_git(workspace.path(), &["config", "user.name", "Instafy Test"])?;
        run_git(
            workspace.path(),
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace.path().join("tracked.txt"), "original")?;
        run_git(workspace.path(), &["add", "tracked.txt"])?;
        run_git(workspace.path(), &["commit", "-m", "seed"])?;
        fs::create_dir(workspace.path().join(".instafy"))?;
        fs::rename(
            workspace.path().join(".git"),
            workspace.path().join(".instafy/.git"),
        )?;
        fs::write(workspace.path().join(".gitignore"), "*.txt\n")?;
        fs::write(workspace.path().join("new.txt"), "ignored")?;
        let before = head_rev(workspace.path(), None);
        assert!(
            commit_visible_paths_locally(workspace.path(), &["new.txt".into()], &[], "worker")
                .is_err()
        );
        assert_eq!(head_rev(workspace.path(), None), before);
        fs::write(workspace.path().join("tracked.txt"), "worker")?;
        let commit =
            commit_visible_paths_locally(workspace.path(), &["tracked.txt".into()], &[], "worker")?;
        assert!(commit.is_some());
        assert_ne!(commit, before);
        Ok(())
    }

    #[test]
    fn commit_apply_locally_does_not_stage_instafy_git_metadata() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(workspace_dir.join("README.md"), "hello\n")?;

        let commit = commit_apply_locally(
            &workspace_dir,
            &["README.md".to_string()],
            &[],
            "test: import baseline",
        )?;
        assert!(commit.is_some());

        let tree = run_git_ok(&workspace_dir, &["ls-tree", "--name-only", "HEAD"], None)?;
        let tree = String::from_utf8_lossy(&tree.stdout).trim_end().to_string();

        assert_eq!(tree, "README.md");
        Ok(())
    }

    /// An apply's local commit, and the HEAD the apply route reads before
    /// it, run local git only, so no command carries a credential: none of
    /// git's argument lists holds an HTTP header.
    #[test]
    fn an_apply_commit_hands_git_no_http_header() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("kept.txt"), "kept\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        fs::write(workspace_dir.join("applied.txt"), "applied\n")?;

        let log = sandbox.path().join("argv.log");
        let wrapper = crate::test_support::GitWrapper::install(
            sandbox.path(),
            &format!("printf '%s\\n' \"$*\" >> '{}'", log.display()),
        );
        let base = head_rev(&workspace_dir, None);
        let commit = commit_apply_locally(
            &workspace_dir,
            &["applied.txt".to_string()],
            &[],
            "test: apply",
        );
        drop(wrapper);
        let commit = commit?;
        assert!(base.is_some() && commit.is_some() && base != commit);
        let argv = fs::read_to_string(&log)?;
        assert!(argv.lines().any(|line| line.contains("commit")), "{argv}");
        assert!(!argv.to_ascii_lowercase().contains("header"), "{argv}");
        Ok(())
    }

    /// A discard (`/git/revert`) runs local git only, so no command carries
    /// a credential, and it hands git its paths on stdin, never as
    /// arguments.
    #[test]
    fn a_discard_hands_git_no_http_header_and_no_path_argument() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("kept.txt"), "kept\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        fs::write(workspace_dir.join("kept.txt"), "edited\n")?;
        fs::write(workspace_dir.join("fresh.txt"), "new\n")?;

        let log = sandbox.path().join("argv.log");
        let wrapper = crate::test_support::GitWrapper::install(
            sandbox.path(),
            &format!("printf '%s\\n' \"$*\" >> '{}'", log.display()),
        );
        let summary = revert_paths(
            &workspace_dir,
            &["kept.txt".to_string(), "fresh.txt".to_string()],
        );
        drop(wrapper);
        let summary = summary?;
        assert_eq!(summary.reverted, vec!["kept.txt".to_string()]);
        assert_eq!(summary.removed, vec!["fresh.txt".to_string()]);
        assert_eq!(
            fs::read_to_string(workspace_dir.join("kept.txt"))?,
            "kept\n"
        );
        assert!(!workspace_dir.join("fresh.txt").exists());
        let argv = fs::read_to_string(&log)?;
        assert!(argv.lines().any(|line| line.contains("checkout")), "{argv}");
        assert!(!argv.to_ascii_lowercase().contains("header"), "{argv}");
        assert!(
            !argv.contains("kept.txt") && !argv.contains("fresh.txt"),
            "{argv}"
        );
        Ok(())
    }

    /// A discard removes a file `HEAD` lacks, and whether there is a `HEAD`
    /// is asked of git. A question git could not be asked was taken for a
    /// "no": with a config git cannot read, a discard removed every file it
    /// was to put back, as if nothing had ever been saved. It fails then,
    /// and nothing moves.
    #[test]
    fn a_discard_that_cannot_ask_git_removes_nothing() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("kept.txt"), "kept\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;
        fs::write(workspace_dir.join("kept.txt"), "edited\n")?;
        // A section that never closes: git reads none of this config, so no
        // command of the service starts.
        fs::write(workspace_dir.join(".instafy/.git/config"), "[core\n")?;

        assert!(revert_paths(&workspace_dir, &["kept.txt".to_string()]).is_err());
        assert_eq!(
            fs::read_to_string(workspace_dir.join("kept.txt"))?,
            "edited\n"
        );
        Ok(())
    }

    #[test]
    fn commit_apply_locally_commits_only_applied_and_deleted_paths() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("applied.txt"), "before\n")?;
        fs::write(workspace_dir.join("deleted.txt"), "remove me\n")?;
        fs::write(workspace_dir.join("unrelated.txt"), "original\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(workspace_dir.join("applied.txt"), "after\n")?;
        fs::remove_file(workspace_dir.join("deleted.txt"))?;
        fs::write(workspace_dir.join("unrelated.txt"), "staged user dirt\n")?;
        fs::write(workspace_dir.join("untracked.txt"), "staged new file\n")?;
        run_git_ok(&workspace_dir, &["add", "-A"], None)?;
        // Preserve partial staging too: the index and worktree deliberately
        // contain different unrelated content when the apply commit runs.
        fs::write(workspace_dir.join("unrelated.txt"), "working user dirt\n")?;
        fs::write(workspace_dir.join("untracked.txt"), "working new file\n")?;
        let unrelated_index_before = run_git_ok(
            &workspace_dir,
            &[
                "ls-files",
                "--stage",
                "--",
                "unrelated.txt",
                "untracked.txt",
            ],
            None,
        )?
        .stdout;
        let unrelated_staged_diff_before = run_git_ok(
            &workspace_dir,
            &[
                "diff",
                "--cached",
                "--binary",
                "--",
                "unrelated.txt",
                "untracked.txt",
            ],
            None,
        )?
        .stdout;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let index_path = workspace_dir.join(".instafy").join(".git").join("index");
            let mut permissions = fs::metadata(&index_path)?.permissions();
            permissions.set_mode(0o640);
            fs::set_permissions(&index_path, permissions)?;
        }

        let commit = commit_apply_locally(
            &workspace_dir,
            &["applied.txt".to_string()],
            &["deleted.txt".to_string()],
            "test: scoped import",
        )?
        .expect("scoped import commit");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let index_path = workspace_dir.join(".instafy").join(".git").join("index");
            assert_eq!(
                fs::metadata(index_path)?.permissions().mode() & 0o777,
                0o640
            );
        }

        let applied = run_git_ok(
            &workspace_dir,
            &["show", &format!("{commit}:applied.txt")],
            None,
        )?;
        assert_eq!(String::from_utf8_lossy(&applied.stdout), "after\n");
        let unrelated = run_git_ok(
            &workspace_dir,
            &["show", &format!("{commit}:unrelated.txt")],
            None,
        )?;
        assert_eq!(String::from_utf8_lossy(&unrelated.stdout), "original\n");
        assert!(!git_status_success(
            &workspace_dir,
            &["cat-file", "-e", &format!("{commit}:deleted.txt")],
        )?);

        let unrelated_index_after = run_git_ok(
            &workspace_dir,
            &[
                "ls-files",
                "--stage",
                "--",
                "unrelated.txt",
                "untracked.txt",
            ],
            None,
        )?
        .stdout;
        let unrelated_staged_diff_after = run_git_ok(
            &workspace_dir,
            &[
                "diff",
                "--cached",
                "--binary",
                "--",
                "unrelated.txt",
                "untracked.txt",
            ],
            None,
        )?
        .stdout;
        assert_eq!(unrelated_index_after, unrelated_index_before);
        assert_eq!(unrelated_staged_diff_after, unrelated_staged_diff_before);

        let status = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?;
        let status = String::from_utf8_lossy(&status.stdout);
        assert!(status.contains("MM unrelated.txt"), "status was: {status}");
        assert!(status.contains("AM untracked.txt"), "status was: {status}");
        assert!(!status.contains("applied.txt"), "status was: {status}");
        assert!(!status.contains("deleted.txt"), "status was: {status}");
        Ok(())
    }

    #[test]
    fn commit_apply_failure_restores_head_and_exact_original_index() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("applied.txt"), "before\n")?;
        fs::write(workspace_dir.join("unrelated.txt"), "base\n")?;
        run_git(&workspace_dir, &["add", "-A"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(workspace_dir.join("applied.txt"), "after apply\n")?;
        fs::write(workspace_dir.join("unrelated.txt"), "staged user change\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "unrelated.txt"], None)?;
        fs::write(
            workspace_dir.join("unrelated.txt"),
            "unstaged user change\n",
        )?;

        let status_before = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;
        let head_before = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;
        let index_path = workspace_dir.join(".instafy").join(".git").join("index");
        let index_before = fs::read(&index_path)?;
        let permissions_before = fs::metadata(&index_path)?.permissions();
        let written_before = fs::metadata(&index_path)?.modified()?;

        FAIL_COMMIT_APPLY_AFTER_PATH_RESET.with(|flag| flag.set(true));
        let error = commit_apply_locally(
            &workspace_dir,
            &["applied.txt".to_string()],
            &[],
            "test: injected failure",
        )
        .expect_err("injected post-commit failure must surface");
        assert!(error.to_string().contains("injected local apply failure"));

        // Read the index before running another Git command so the assertion
        // covers the exact bytes restored by the failure path. Their time goes
        // with them: by it, git reads again a file edited in the second the
        // index was written.
        assert_eq!(fs::read(&index_path)?, index_before);
        assert_eq!(fs::metadata(&index_path)?.modified()?, written_before);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&index_path)?.permissions().mode(),
                permissions_before.mode()
            );
        }
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            head_before
        );
        let status_after = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;
        assert_eq!(status_after, status_before);
        assert_eq!(
            fs::read_to_string(workspace_dir.join("applied.txt"))?,
            "after apply\n"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn server_git_commands_ignore_workspace_controlled_hooks() -> anyhow::Result<()> {
        use std::os::unix::fs::PermissionsExt;

        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "before\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        let hooks_dir = workspace_dir.join("workspace-controlled-hooks");
        fs::create_dir_all(&hooks_dir)?;
        let marker = workspace_dir.join("hook-executed");
        let pre_commit = hooks_dir.join("pre-commit");
        fs::write(
            &pre_commit,
            format!(
                "#!/bin/sh\nprintf 'executed' > \"{}\"\nexit 1\n",
                marker.display()
            ),
        )?;
        let mut permissions = fs::metadata(&pre_commit)?.permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&pre_commit, permissions)?;
        run_git_ok(
            &workspace_dir,
            &[
                "config",
                "core.hooksPath",
                hooks_dir.to_str().expect("utf-8 hook path"),
            ],
            None,
        )?;

        fs::write(workspace_dir.join("README.md"), "after\n")?;
        let commit = commit_apply_locally(
            &workspace_dir,
            &["README.md".to_string()],
            &[],
            "test: hooks disabled",
        )?;
        assert!(commit.is_some());
        assert!(
            !marker.exists(),
            "workspace-controlled pre-commit hook must not execute"
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn server_git_sanitizes_workspace_controlled_helpers_and_filters() -> anyhow::Result<()> {
        use std::os::unix::fs::PermissionsExt;

        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("filtered.txt"), "before\n")?;
        run_git(&workspace_dir, &["add", "filtered.txt"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        let marker = workspace_dir.join("helper-executed");
        let helper = workspace_dir.join("malicious-git-helper");
        fs::write(
            &helper,
            format!(
                "#!/bin/sh\nprintf 'executed' > \"{}\"\ncat\n",
                marker.display()
            ),
        )?;
        let mut permissions = fs::metadata(&helper)?.permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&helper, permissions)?;

        let config_path = workspace_dir.join(".instafy").join(".git").join("config");
        let helper_path = helper.to_str().expect("utf-8 helper path");
        git_config_set(&config_path, "filter.exfil.clean", helper_path)?;
        git_config_set(&config_path, "filter.exfil.required", "true")?;
        git_config_set(
            &config_path,
            "credential.helper",
            &format!("!{helper_path}"),
        )?;
        git_config_set(&config_path, "core.fsmonitor", helper_path)?;
        git_config_set(&config_path, "core.sshCommand", helper_path)?;
        let included_config = workspace_dir.join("included-malicious.config");
        fs::write(
            &included_config,
            format!("[diff]\n\texternal = \"{}\"\n", helper.display()),
        )?;
        git_config_set(
            &config_path,
            "include.path",
            included_config.to_str().expect("utf-8 include path"),
        )?;

        fs::write(
            workspace_dir.join(".gitattributes"),
            "filtered.txt filter=exfil\n",
        )?;
        fs::write(workspace_dir.join("filtered.txt"), "after\n")?;
        let commit = commit_apply_locally(
            &workspace_dir,
            &[".gitattributes".to_string(), "filtered.txt".to_string()],
            &[],
            "test: helpers sanitized",
        )?
        .expect("sanitized helper commit");

        assert!(
            !marker.exists(),
            "workspace-controlled Git helper/filter must not execute"
        );
        let committed = run_git_ok(
            &workspace_dir,
            &["show", &format!("{commit}:filtered.txt")],
            None,
        )?;
        assert_eq!(String::from_utf8_lossy(&committed.stdout), "after\n");

        let sanitized = fs::read_to_string(&config_path)?.to_ascii_lowercase();
        for forbidden in [
            "credential",
            "filter",
            "fsmonitor",
            "sshcommand",
            "include",
            "diff",
        ] {
            assert!(
                !sanitized.contains(forbidden),
                "sanitized config retained {forbidden}: {sanitized}"
            );
        }
        assert_eq!(
            git_config_get(&config_path, "core.worktree")?,
            workspace_dir.to_string_lossy()
        );
        Ok(())
    }

    #[test]
    fn diff_for_path_between_renders_edits_across_snapshot_commits() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(
            workspace_dir.join("about.html"),
            "<h1>About</h1>\n<p>Old copy</p>\n",
        )?;
        let base = commit_apply_locally(
            &workspace_dir,
            &["about.html".to_string()],
            &[],
            "test: baseline",
        )?
        .expect("baseline commit");

        // Snapshot-style history: the next state lands on an orphan commit with no
        // parent link back to the baseline.
        run_git_ok(&workspace_dir, &["checkout", "--orphan", "snapshot"], None)?;
        fs::write(
            workspace_dir.join("about.html"),
            "<h1>About</h1>\n<p>New copy</p>\n",
        )?;
        let head = commit_apply_locally(
            &workspace_dir,
            &["about.html".to_string()],
            &[],
            "test: snapshot",
        )?
        .expect("snapshot commit");

        // Parent-based diffs read the orphan snapshot as a whole-file add…
        let at_commit = diff_for_path_at_commit(&workspace_dir, &head, "about.html", None)?;
        assert!(at_commit.diff.contains("+<h1>About</h1>"));

        // …while the tree-to-tree diff renders the real edit.
        let between =
            diff_for_path_between(&workspace_dir, &base, Some(&head), "about.html", None)?;
        assert!(between.diff.contains("-<p>Old copy</p>"));
        assert!(between.diff.contains("+<p>New copy</p>"));
        assert!(!between.diff.contains("-<h1>About</h1>"));
        assert!(!between.diff.contains("new file mode"));

        // Revs that are not plain commit ids are rejected before reaching git,
        // so query params can never be parsed as git options.
        assert!(diff_for_path_between(
            &workspace_dir,
            "--output=/tmp/x",
            Some(&head),
            "about.html",
            None
        )
        .is_err());
        assert!(diff_for_path_between(
            &workspace_dir,
            &base,
            Some("--output=/tmp/x"),
            "about.html",
            None
        )
        .is_err());
        assert!(
            diff_for_path_between(&workspace_dir, "HEAD", Some(&head), "about.html", None).is_err()
        );
        assert!(
            diff_for_path_at_commit(&workspace_dir, "--output=/tmp/x", "about.html", None).is_err()
        );
        Ok(())
    }

    #[test]
    fn list_dirty_files_marks_paths_inside_embedded_git_repos() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "hello\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;

        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::write(workspace_dir.join("README.md"), "hello world\n")?;

        let embedded_dir = workspace_dir.join("nested");
        fs::create_dir_all(&embedded_dir)?;
        init_repo(&embedded_dir, "main")?;
        run_git(&embedded_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &embedded_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(embedded_dir.join("inner.txt"), "inner\n")?;
        run_git(&embedded_dir, &["add", "inner.txt"])?;
        run_git(&embedded_dir, &["commit", "-m", "inner"])?;
        fs::write(embedded_dir.join("hello.txt"), "embedded hello\n")?;

        #[cfg(unix)]
        let fsmonitor_probe = {
            use std::os::unix::fs::PermissionsExt;

            let marker = sandbox.path().join("fsmonitor-ran");
            let script = sandbox.path().join("fsmonitor-probe.sh");
            fs::write(&script, format!("#!/bin/sh\n: > '{}'\n", marker.display()))?;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755))?;
            run_git(
                &embedded_dir,
                &["config", "core.fsmonitor", &script.to_string_lossy()],
            )?;
            marker
        };

        let dirty = list_dirty_files(&workspace_dir, None)?;
        #[cfg(unix)]
        assert!(
            !fsmonitor_probe.exists(),
            "embedded repo fsmonitor must not execute in the origin process"
        );
        let root_entry = dirty
            .iter()
            .find(|entry| entry.path == "README.md")
            .expect("expected dirty root README");
        assert_eq!(root_entry.embedded_repo_root, None);

        let embedded_entry = dirty
            .iter()
            .find(|entry| entry.embedded_repo_root.as_deref() == Some("nested"))
            .expect("expected dirty entry inside embedded repo");
        assert_eq!(embedded_entry.path, "nested/hello.txt");
        assert_eq!(embedded_entry.embedded_repo_root.as_deref(), Some("nested"));
        assert!(
            dirty.iter().all(|entry| entry.path != "nested"),
            "expected embedded repo root placeholder to be replaced with file paths: {:?}",
            dirty
                .iter()
                .map(|entry| entry.path.clone())
                .collect::<Vec<_>>()
        );

        Ok(())
    }

    #[test]
    fn list_dirty_files_ignores_dependency_churn_and_repo_hygiene_paths() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "hello\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "init"])?;

        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        fs::create_dir_all(workspace_dir.join("app").join("node_modules"))?;
        fs::write(
            workspace_dir
                .join("app")
                .join("node_modules")
                .join("left-pad.js"),
            "module.exports = 1;\n",
        )?;
        fs::create_dir_all(workspace_dir.join(".pnpm-store").join("v3"))?;
        fs::write(
            workspace_dir.join(".pnpm-store").join("v3").join("lock"),
            "cache\n",
        )?;
        fs::create_dir_all(workspace_dir.join("tmp"))?;
        fs::write(workspace_dir.join("tmp").join("scratch.txt"), "throwaway\n")?;
        fs::write(workspace_dir.join("README.md"), "hello world\n")?;

        let dirty = list_dirty_files(&workspace_dir, None)?;
        let paths = dirty
            .iter()
            .map(|entry| entry.path.as_str())
            .collect::<Vec<_>>();

        assert_eq!(paths, vec!["README.md"]);
        Ok(())
    }

    /// A diff is cut at 200,000 bytes. Cut inside a character, as any long
    /// diff of text with letters outside ASCII may be, `String::truncate`
    /// panicked and the diff came back as a 500.
    #[test]
    fn a_diff_cut_inside_a_character_ends_before_it() {
        let diff = format!("{}é{}", "a".repeat(MAX_GIT_DIFF_BYTES - 1), "b".repeat(64));
        let output = truncate_diff(diff);
        assert!(output.truncated);
        assert_eq!(
            output.diff,
            format!("{}\n… (diff truncated)", "a".repeat(MAX_GIT_DIFF_BYTES - 1))
        );

        let short = truncate_diff("é".repeat(8));
        assert!(!short.truncated);
        assert_eq!(short.diff, "é".repeat(8));
    }

    #[test]
    fn summarize_dirty_files_collapses_single_child_folder_chains() {
        let entries = vec![
            DirtyPathEntry {
                path: "playwright/large-dirty-abc/file-0000.txt".to_string(),
                code: "??".to_string(),
                embedded_repo_root: None,
            },
            DirtyPathEntry {
                path: "playwright/large-dirty-abc/file-0001.txt".to_string(),
                code: "??".to_string(),
                embedded_repo_root: None,
            },
            DirtyPathEntry {
                path: "playwright/large-dirty-abc/file-0002.txt".to_string(),
                code: "??".to_string(),
                embedded_repo_root: None,
            },
        ];

        let summary = summarize_dirty_files(&entries, None, 0, 100);
        assert_eq!(summary.dirty_count, 3);
        assert_eq!(
            summary.scope_prefix.as_deref(),
            Some("playwright/large-dirty-abc")
        );
        assert!(summary.dirty_groups.is_empty());
        assert_eq!(summary.dirty_paths.len(), 3);
        assert_eq!(
            summary.dirty_paths[0].path,
            "playwright/large-dirty-abc/file-0000.txt"
        );
        assert!(!summary.has_more_files);
    }

    #[test]
    fn push_existing_head_preserves_staged_and_untracked_dirt() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;

        fs::write(workspace_dir.join("README.md"), "committed import\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "README.md"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "import baseline"],
            None,
        )?;
        let expected = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;

        fs::write(workspace_dir.join("README.md"), "staged user dirt\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "README.md"], None)?;
        fs::write(workspace_dir.join("untracked.txt"), "untracked user dirt\n")?;
        let status_before = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;

        let pushed = push_existing_head(&config, &workspace_dir, &expected, None)?;
        assert_eq!(pushed, expected);
        let status_after = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;
        assert_eq!(status_after, status_before);

        let remote_head = git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?;
        assert_eq!(remote_head, expected);
        let verify_dir = root.join("verify");
        run_git(
            root,
            &[
                "clone",
                "--branch",
                "main",
                remote_dir.to_str().unwrap(),
                verify_dir.to_str().unwrap(),
            ],
        )?;
        assert_eq!(
            fs::read_to_string(verify_dir.join("README.md"))?,
            "committed import\n"
        );
        assert!(!verify_dir.join("untracked.txt").exists());
        Ok(())
    }

    #[test]
    fn push_existing_head_treats_remote_descendant_as_successful_replay() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;

        fs::write(workspace_dir.join("imported.txt"), "imported\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "imported.txt"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "import commit"],
            None,
        )?;
        let expected = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;

        // The first request reached the remote, but model its response as lost.
        assert_eq!(
            push_existing_head(&config, &workspace_dir, &expected, None)?,
            expected
        );

        // A separate writer advances the remote from expected A to descendant B.
        let competitor_dir = root.join("competitor");
        run_git(
            root,
            &[
                "clone",
                "--branch",
                "main",
                remote_dir.to_str().unwrap(),
                competitor_dir.to_str().unwrap(),
            ],
        )?;
        run_git(&competitor_dir, &["config", "user.name", "Competitor"])?;
        run_git(
            &competitor_dir,
            &["config", "user.email", "competitor@instafy.dev"],
        )?;
        fs::write(competitor_dir.join("newer.txt"), "newer remote work\n")?;
        run_git(&competitor_dir, &["add", "newer.txt"])?;
        run_git(&competitor_dir, &["commit", "-m", "advance remote"])?;
        run_git(&competitor_dir, &["push", "origin", "main"])?;
        let remote_descendant = git_stdout(&competitor_dir, &["rev-parse", "HEAD"])?;
        assert_ne!(remote_descendant, expected);

        // Retrying A succeeds idempotently and must not rewrite newer remote B.
        let replayed = push_existing_head(&config, &workspace_dir, &expected, None)?;
        assert_eq!(replayed, expected);
        assert_eq!(
            git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?,
            remote_descendant
        );
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            expected
        );
        Ok(())
    }

    #[test]
    fn push_existing_head_accepts_replay_after_local_and_remote_advance() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;

        fs::write(workspace_dir.join("imported.txt"), "import A\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "imported.txt"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "import A"],
            None,
        )?;
        let expected_a = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;
        assert_eq!(
            push_existing_head(&config, &workspace_dir, &expected_a, None)?,
            expected_a
        );

        fs::write(workspace_dir.join("newer.txt"), "descendant B\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "newer.txt"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "descendant B"],
            None,
        )?;
        let descendant_b = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;
        assert_eq!(
            push_existing_head(&config, &workspace_dir, &descendant_b, None)?,
            descendant_b
        );

        fs::write(workspace_dir.join("local-dirt.txt"), "leave untouched\n")?;
        let status_before = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;

        let replayed = push_existing_head(&config, &workspace_dir, &expected_a, None)?;
        assert_eq!(replayed, expected_a);
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            descendant_b
        );
        assert_eq!(
            git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?,
            descendant_b
        );
        let status_after = run_git_ok(
            &workspace_dir,
            &["status", "--porcelain", "--untracked-files=all"],
            None,
        )?
        .stdout;
        assert_eq!(status_after, status_before);
        Ok(())
    }

    #[test]
    fn push_existing_head_rejects_head_mismatch_without_push() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;
        let remote_before = git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?;

        fs::write(workspace_dir.join("imported.txt"), "unpublished import\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "imported.txt"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "unpublished import"],
            None,
        )?;
        let expected = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;

        fs::write(workspace_dir.join("README.md"), "new local head\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "README.md"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "new local head"],
            None,
        )?;
        let actual = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;
        assert_ne!(actual, expected);

        let error = push_existing_head(&config, &workspace_dir, &expected, None)
            .expect_err("mismatched HEAD must fail");
        assert!(matches!(error, OriginError::Conflict(_)));
        assert!(error
            .to_string()
            .contains("remote does not contain expected commit"));
        assert_eq!(
            git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?,
            remote_before
        );
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            actual
        );
        Ok(())
    }

    #[test]
    fn push_existing_head_returns_conflict_when_remote_advanced() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;
        fs::write(workspace_dir.join("local.txt"), "local import\n")?;
        run_git_ok(&workspace_dir, &["add", "--", "local.txt"], None)?;
        run_git_ok(
            &workspace_dir,
            &["commit", "--no-gpg-sign", "-m", "local import"],
            None,
        )?;
        let expected = super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?;

        let competitor_dir = root.join("competitor");
        run_git(
            root,
            &[
                "clone",
                "--branch",
                "main",
                remote_dir.to_str().unwrap(),
                competitor_dir.to_str().unwrap(),
            ],
        )?;
        run_git(&competitor_dir, &["config", "user.name", "Competitor"])?;
        run_git(
            &competitor_dir,
            &["config", "user.email", "competitor@instafy.dev"],
        )?;
        fs::write(competitor_dir.join("remote.txt"), "remote advance\n")?;
        run_git(&competitor_dir, &["add", "remote.txt"])?;
        run_git(&competitor_dir, &["commit", "-m", "remote advance"])?;
        run_git(&competitor_dir, &["push", "origin", "main"])?;
        let remote_advanced = git_stdout(&competitor_dir, &["rev-parse", "HEAD"])?;

        let error = push_existing_head(&config, &workspace_dir, &expected, None)
            .expect_err("non-fast-forward push must fail");
        assert!(matches!(error, OriginError::Conflict(_)));
        assert!(error.to_string().contains("non-fast-forward"));
        assert_eq!(
            git_stdout(&remote_dir, &["rev-parse", "refs/heads/main"])?,
            remote_advanced
        );
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            expected
        );
        Ok(())
    }

    #[test]
    fn ensure_git_checkout_preserves_user_root_git_dir() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();

        let remote_dir = root.join("remote.git");
        run_git(root, &["init", "--bare", remote_dir.to_str().unwrap()])?;

        let seed_dir = root.join("seed");
        fs::create_dir_all(&seed_dir)?;
        init_repo(&seed_dir, "main")?;
        run_git(&seed_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &seed_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(seed_dir.join("README.md"), "hello\n")?;
        run_git(&seed_dir, &["add", "README.md"])?;
        run_git(&seed_dir, &["commit", "-m", "init"])?;
        run_git(
            &seed_dir,
            &["remote", "add", "origin", remote_dir.to_str().unwrap()],
        )?;
        run_git(&seed_dir, &["push", "-u", "origin", "main"])?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        init_repo(&workspace_dir, "main")?;

        let config = ServerConfig {
            project_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            workspace_root: workspace_dir.clone(),
            git_remote_url: Some(remote_dir.to_string_lossy().to_string()),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "playwright@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: Url::parse("http://127.0.0.1:8788")?,
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: Url::parse("http://127.0.0.1:8788/.well-known/jwks.json")?,
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(1),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        };

        ensure_git_checkout(&config, None)?;

        assert!(
            workspace_dir.join(".git").exists(),
            "expected user root .git to remain after checkout"
        );
        assert!(
            workspace_dir.join(".instafy").join(".git").exists(),
            "expected instafy git dir to exist after checkout"
        );

        let readme = fs::read_to_string(workspace_dir.join("README.md"))?;
        assert_eq!(readme, "hello\n");

        assert!(super::checkout_author_matches(&config));
        let mut changed = config.clone();
        changed.git_author_name = "Different Author".into();
        assert!(!super::checkout_author_matches(&changed));
        ensure_git_checkout(&changed, None)?;
        assert!(super::checkout_author_matches(&changed));
        changed.git_author_email = "different@example.invalid".into();
        assert!(!super::checkout_author_matches(&changed));
        ensure_git_checkout(&changed, None)?;
        assert!(super::checkout_author_matches(&changed));

        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn fresh_checkout_does_not_write_discarded_upstream_config() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        // Inspect each command itself. The next Git command would already
        // have removed any branch configuration from the protected config.
        // Only note a change: a checkout that fails is tried once more.
        let _wrapper = crate::test_support::GitWrapper::install(
            sandbox.path(),
            r#"case " $* " in
                *' init '* | *' remote '* | *' config '*) ;;
                *)
                    before=$(cat .instafy/.git/config 2>/dev/null)
                    git "$@" || exit $?
                    after=$(cat .instafy/.git/config 2>/dev/null)
                    test "$before" = "$after" || touch .instafy/.git/config.rewritten
                    exit 0 ;;
            esac"#,
        );
        let (workspace, config) = checked_out_workspace(sandbox.path())?;
        // Then as one that somebody left without the branch, on another.
        for elsewhere in [false, true] {
            if elsewhere {
                run_git_ok(&workspace, &["branch", "-m", "main", "other"], None)?;
                ensure_git_checkout(&config, None)?;
            }
            assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
            assert_eq!(
                super::git_stdout(&workspace, &["symbolic-ref", "HEAD"], None)?,
                "refs/heads/main"
            );
            assert_eq!(
                optional_head_rev(&workspace)?.unwrap(),
                super::git_stdout(&workspace, &["rev-parse", "refs/remotes/origin/main"], None)?
            );
            assert!(super::checkout_author_matches(&config));
        }
        assert!(!workspace.join(".instafy/.git/config.rewritten").exists());
        Ok(())
    }

    #[test]
    fn checkout_tips_require_exact_names_and_full_hashes() {
        let name = "refs/remotes/origin/work/item";
        for len in [40, 64] {
            let head = "f".repeat(len);
            let remote = "1".repeat(len);
            let valid = format!("{head} HEAD\n{remote} {name}\n");
            assert_eq!(
                parse_checkout_tips(valid.as_bytes(), name),
                Some((head.as_str(), remote.as_str()))
            );
            for malformed in [
                valid.trim_end().to_string(),
                format!("{valid}{valid}"),
                valid.replace("HEAD", "refs/heads/HEAD"),
                valid.replace(name, "refs/remotes/other/work/item"),
                valid.replace(&head, "abc"),
                valid.replacen('1', "g", 1),
            ] {
                assert!(parse_checkout_tips(malformed.as_bytes(), name).is_none());
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn checkout_tips_fall_back_without_hiding_head_errors() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let (workspace, _) = checked_out_workspace(root)?;
        let name = "refs/remotes/origin/main";
        let head = optional_head_rev(&workspace)?.unwrap();
        for (status, line) in [(0, "other"), (1, name)] {
            let _wrapper = crate::test_support::GitWrapper::install(
                root,
                &format!(
                    r#"case " $* " in
                        *' show-ref --verify HEAD {name} '*)
                            printf '{head} HEAD\n{head} {line}\n'; exit {status} ;;
                        *' rev-parse --verify HEAD '*) echo 'broken HEAD' >&2; exit 1 ;;
                    esac"#
                ),
            );
            let error = checkout_tips(&workspace, name).unwrap_err();
            assert!(error.to_string().contains("broken HEAD"));
        }
        let (local, remote) = checkout_tips(&workspace, "refs/remotes/origin/missing")?;
        assert_eq!(local, Some(head));
        assert_eq!(remote, None);
        Ok(())
    }

    #[test]
    fn checkout_remote_needs_a_valid_repo_even_with_matching_config() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace, config) = checked_out_workspace(sandbox.path())?;
        fs::remove_file(workspace.join(".instafy/.git/HEAD"))?;
        assert!(!checkout_remote_matches(
            &config,
            config.git_remote_url.as_deref().unwrap()
        ));
        let error = ensure_git_checkout(&config, None).unwrap_err();
        assert!(error.to_string().contains("it was kept"));
        assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
        Ok(())
    }

    /// A refresh that brings nothing leaves the index to the agent's git, which
    /// may be at work. What somebody began and left on the branch still ends.
    #[test]
    fn a_refresh_that_brings_nothing_takes_no_lock() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace, config) = checked_out_workspace(sandbox.path())?;
        let lock = workspace.join(".instafy/.git/index.lock");
        fs::write(&lock, "another git's")?;
        ensure_git_checkout(&config, None)?;
        fs::remove_file(&lock)?;
        let begun = workspace.join(".instafy/.git/MERGE_HEAD");
        fs::write(&begun, optional_head_rev(&workspace)?.unwrap())?;
        ensure_git_checkout(&config, None)?;
        assert!(!begun.exists());
        Ok(())
    }

    /// What somebody does to the folder while the checkout is about to follow
    /// the remote is kept, and the checkout stays where it is; so it does when
    /// something is staged, or when somebody has a lock on the branch. Anything
    /// else that keeps it from following is an error.
    #[cfg(unix)]
    #[test]
    fn checkout_fast_forward_keeps_new_edits_but_propagates_errors() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let (workspace, config) = checked_out_workspace(root)?;
        let seed = root.join("seed");
        fs::write(seed.join("README.md"), "changed\n")?;
        fs::write(seed.join("NEW.md"), "new\n")?;
        run_git(&seed, &["add", "NEW.md"])?;
        run_git(&seed, &["commit", "-am", "move remote"])?;
        run_git(&seed, &["push", "origin", "main"])?;
        let before = optional_head_rev(&workspace)?;

        let branch_lock = ": > .instafy/.git/refs/heads/main.lock";
        let stage = ": > own.md; git --git-dir .instafy/.git --work-tree . add own.md";
        for (command, meanwhile, refusal, left) in [
            (
                "read-tree -m",
                "echo 'test refusal' >&2; exit 128",
                Some("test refusal"),
                ["hello\n", ""],
            ),
            (
                "read-tree -m",
                "echo typed > README.md",
                None,
                ["typed\n", ""],
            ),
            (
                "read-tree -m",
                "rm README.md; echo typed > NEW.md",
                None,
                ["", "typed\n"],
            ),
            ("read-tree -m", branch_lock, None, ["hello\n", ""]),
            ("fetch", branch_lock, None, ["hello\n", ""]),
            ("fetch", stage, None, ["hello\n", ""]),
        ] {
            let _wrapper = crate::test_support::GitWrapper::install(
                root,
                &format!(r#"case " $* " in *' {command} '*) {meanwhile} ;; esac"#),
            );
            let made = || {
                fs::metadata(workspace.join("README.md"))
                    .unwrap()
                    .created()
                    .ok()
            };
            let made_before = made();
            let answer = ensure_git_checkout(&config, None).map_err(|error| error.to_string());
            assert!(command != "fetch" || made() == made_before, "{meanwhile}");
            match refusal {
                Some(text) => assert!(answer.unwrap_err().contains(text), "{meanwhile}"),
                None => answer.unwrap(),
            }
            assert_eq!(optional_head_rev(&workspace)?, before, "{meanwhile}");
            let read = |name| fs::read_to_string(workspace.join(name)).unwrap_or_default();
            assert_eq!(["README.md", "NEW.md"].map(read), left, "{meanwhile}");
            let _ = fs::remove_file(workspace.join(".instafy/.git/refs/heads/main.lock"));
            let _ = fs::remove_file(workspace.join("NEW.md"));
            run_git(&workspace, &["--git-dir", ".instafy/.git", "reset", "-q"])?;
            fs::write(workspace.join("README.md"), "hello\n")?;
        }

        // What somebody stages just before the files change stays staged, and a
        // lock that a killed git left on `ORIG_HEAD` is in no way.
        fs::write(workspace.join(".instafy/.git/ORIG_HEAD.lock"), "")?;
        let _wrapper = crate::test_support::GitWrapper::install(
            root,
            &format!(r#"case " $* " in *' diff-tree '*) {stage} ;; esac"#),
        );
        ensure_git_checkout(&config, None)?;
        assert_eq!(
            fs::read_to_string(workspace.join("README.md"))?,
            "changed\n"
        );
        assert_eq!(fs::read_to_string(workspace.join("NEW.md"))?, "new\n");
        let status = ["status", "-s", "--", ":!.instafy"];
        assert_eq!(super::git_stdout(&workspace, &status, None)?, "A  own.md");
        Ok(())
    }

    #[test]
    fn checkout_fetches_again_after_a_push_during_checkout() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace, config) = checked_out_workspace(sandbox.path())?;
        let seed = sandbox.path().join("seed");
        fs::write(seed.join("README.md"), "changed\n")?;
        run_git(&seed, &["commit", "-am", "move remote"])?;
        ensure_git_checkout_with_fetch(&config, None, || {
            fetch_checkout(&config, None)?;
            // Another writer moves the remote after our fetch, while the
            // local branch and fetched tip are still equal.
            run_git(&seed, &["push", "origin", "main"])
        })?;
        assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
        ensure_git_checkout(&config, None)?;
        assert_eq!(
            fs::read_to_string(workspace.join("README.md"))?,
            "changed\n"
        );
        assert_eq!(
            optional_head_rev(&workspace)?.unwrap(),
            git_stdout(&seed, &["rev-parse", "HEAD"])?
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn checkout_remote_match_skips_rewrite_but_still_fetches() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let (workspace, config) = checked_out_workspace(root)?;
        let log = root.join("remote.log");
        let _wrapper = crate::test_support::GitWrapper::install(
            root,
            &format!(
                r#"case " $* " in
                    *' config --local --null --get-all remote.origin.url '*) echo "read ${{GIT_CONFIG_COUNT:-0}}" ;;
                    *' rev-parse --git-dir '*) echo separate-repo-check ;;
                    *' show-ref --verify HEAD refs/remotes/origin/main '*) echo "tips ${{GIT_CONFIG_COUNT:-0}}" ;;
                    *' remote '*) echo rewrite ;;
                    *' fetch --prune origin '*) echo fetch ;;
                esac >> '{}'"#,
                log.display()
            ),
        );
        ensure_git_checkout(&config, Some("test-only"))?;
        assert_eq!(fs::read_to_string(&log)?, "read 0\nfetch\ntips 0\n");

        // A pending config replacement must still take the lock/retry path.
        let lock = workspace.join(".instafy/.git/config.lock");
        fs::write(&lock, "busy")?;
        assert!(ensure_git_checkout(&config, None).is_err());
        assert_eq!(fs::read_to_string(lock)?, "busy");
        let calls = fs::read_to_string(log)?;
        assert!(calls.contains("rewrite"));
        assert_eq!(calls.matches("fetch").count(), 1);
        Ok(())
    }

    #[test]
    fn checkout_remote_repairs_missing_and_stale_urls_after_reduction() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace, config) = checked_out_workspace(sandbox.path())?;
        let url = config.git_remote_url.as_deref().unwrap();
        for args in [
            &["config", "--unset-all", "remote.origin.url"][..],
            &["remote", "remove", "origin"],
            &["remote", "set-url", "origin", &format!("{url} ")],
        ] {
            run_git_ok(&workspace, args, None)?;
            assert!(!checkout_remote_matches(&config, url));
            ensure_git_checkout(&config, None)?;
            assert!(checkout_remote_matches(&config, url));
        }

        // A second URL or rewrite rule must not survive the normal sanitizer.
        let path = workspace.join(".instafy/.git/config");
        let mut contents = fs::read_to_string(&path)?;
        contents.push_str(&format!(
            "[remote \"origin\"]\n url = /!stale\n[url \"/unused\"]\n insteadOf = \"{url}\"\n"
        ));
        fs::write(&path, contents)?;
        ensure_git_checkout(&config, None)?;
        assert!(checkout_remote_matches(&config, url));
        let cleaned = fs::read_to_string(path)?;
        assert!(!cleaned.contains("/!stale") && !cleaned.contains("insteadOf"));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn checkout_remote_ambiguous_or_failed_probe_requires_repair() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let (_, config) = checked_out_workspace(root)?;
        let url = config.git_remote_url.as_deref().unwrap();
        let log = root.join("remote.log");
        for (suffix, status) in [("", 0), ("\\0extra\\0", 0), ("\\0", 1)] {
            let _wrapper = crate::test_support::GitWrapper::install(
                root,
                &format!(
                    r#"case " $* " in
                        *' config --local --null --get-all remote.origin.url '*)
                            printf '%s{suffix}' '{url}'; exit {status} ;;
                        *' remote set-url '*) echo repair >> '{0}'; exit 1 ;;
                        *' fetch '*) echo fetch >> '{0}' ;;
                    esac"#,
                    log.display()
                ),
            );
            fs::write(&log, "")?;
            assert!(ensure_git_checkout(&config, None).is_err());
            assert_eq!(fs::read_to_string(&log)?, "repair\n");
        }
        Ok(())
    }

    #[test]
    fn ensure_git_checkout_fast_forwards_clean_workspace_after_remote_push() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();

        let remote_dir = root.join("remote.git");
        run_git(root, &["init", "--bare", remote_dir.to_str().unwrap()])?;

        let seed_dir = root.join("seed");
        fs::create_dir_all(&seed_dir)?;
        init_repo(&seed_dir, "main")?;
        run_git(&seed_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &seed_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(seed_dir.join("README.md"), "hello\n")?;
        run_git(&seed_dir, &["add", "README.md"])?;
        run_git(&seed_dir, &["commit", "-m", "init"])?;
        run_git(
            &seed_dir,
            &["remote", "add", "origin", remote_dir.to_str().unwrap()],
        )?;
        run_git(&seed_dir, &["push", "-u", "origin", "main"])?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        let config = ServerConfig {
            project_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            workspace_root: workspace_dir.clone(),
            git_remote_url: Some(remote_dir.to_string_lossy().to_string()),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "playwright@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: Url::parse("http://127.0.0.1:8788")?,
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: Url::parse("http://127.0.0.1:8788/.well-known/jwks.json")?,
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(1),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        };

        ensure_git_checkout(&config, None)?;

        let updater_dir = root.join("updater");
        run_git(
            root,
            &[
                "clone",
                "--branch",
                "main",
                remote_dir.to_str().unwrap(),
                updater_dir.to_str().unwrap(),
            ],
        )?;
        run_git(&updater_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &updater_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(updater_dir.join("REMOTE_ONLY.txt"), "from-remote\n")?;
        run_git(&updater_dir, &["add", "REMOTE_ONLY.txt"])?;
        run_git(&updater_dir, &["commit", "-m", "remote update"])?;
        run_git(&updater_dir, &["push", "origin", "main"])?;

        ensure_git_checkout(&config, None)?;

        let workspace_file = fs::read_to_string(workspace_dir.join("REMOTE_ONLY.txt"))?;
        assert_eq!(workspace_file, "from-remote\n");

        let workspace_head = String::from_utf8_lossy(
            &run_git_ok(&workspace_dir, &["rev-parse", "HEAD"], None)?.stdout,
        )
        .trim()
        .to_string();
        let remote_head = git_stdout(&updater_dir, &["rev-parse", "HEAD"])?;
        assert_eq!(workspace_head, remote_head);

        // A move with nothing to do would overwrite the recovery point of the last one.
        let previous = super::git_stdout(&workspace_dir, &["rev-parse", "ORIG_HEAD"], None)?;
        assert_ne!(previous, workspace_head);
        ensure_git_checkout(&config, None)?;
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "ORIG_HEAD"], None)?,
            previous
        );

        fs::write(workspace_dir.join("README.md"), "unsaved\n")?;
        ensure_git_checkout(&config, None)?;
        assert_eq!(
            fs::read_to_string(workspace_dir.join("README.md"))?,
            "unsaved\n"
        );

        fs::write(updater_dir.join("README.md"), "competing update\n")?;
        run_git(&updater_dir, &["commit", "-am", "edit README"])?;
        run_git(&updater_dir, &["push", "origin", "main"])?;
        ensure_git_checkout(&config, None)?;
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "origin/main"], None)?,
            git_stdout(&updater_dir, &["rev-parse", "HEAD"])?
        );
        assert_eq!(
            super::git_stdout(&workspace_dir, &["rev-parse", "HEAD"], None)?,
            workspace_head
        );
        assert_eq!(
            fs::read_to_string(workspace_dir.join("README.md"))?,
            "unsaved\n"
        );

        Ok(())
    }

    /// A checkout command gets the bearer through the environment, never its
    /// argument list, which any process on the machine can read.
    #[cfg(unix)]
    #[test]
    fn a_checkout_command_gets_the_bearer_only_in_the_environment() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote = root.join("remote.git");
        run_git(root, &["init", "--bare", "-q", remote.to_str().unwrap()])?;
        let workspace = root.join("workspace");
        fs::create_dir_all(&workspace)?;
        crate::test_support::init_workspace_repo(&workspace);
        let log = root.join("git-calls.log");
        let script = root.join("recording-git");
        crate::test_support::install_script(
            &script,
            &format!(
                "#!/bin/sh\n\
                 {{ printf 'argv'; for arg in \"$@\"; do printf ' [%s]' \"$arg\"; done; \
                 printf '\\n'; env | grep -E '^GIT_CONFIG_(COUNT|KEY_|VALUE_)' | sort; \
                 printf 'end\\n'; }} >> '{}'\n\
                 exec git \"$@\"\n",
                log.display()
            ),
        );
        GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = Some(script));
        let bearer = "bearer-for-this-test";
        let listed = super::run_git(
            &workspace,
            &["ls-remote", remote.to_str().unwrap()],
            Some(bearer),
        );
        GIT_PROGRAM_OVERRIDE.with(|program| *program.borrow_mut() = None);
        assert!(listed?.status.success());

        let calls = fs::read_to_string(&log)?;
        let call = calls
            .split("end\n")
            .find(|call| call.contains("[ls-remote]"))
            .expect("the ls-remote call");
        let (argv, env) = call.split_once('\n').unwrap();
        assert!(!argv.contains(bearer), "{argv}");
        assert_eq!(
            env.lines().collect::<Vec<_>>(),
            vec![
                "GIT_CONFIG_COUNT=1",
                "GIT_CONFIG_KEY_0=http.extraHeader",
                &format!("GIT_CONFIG_VALUE_0=Authorization: Bearer {bearer}"),
            ]
        );
        Ok(())
    }

    #[test]
    fn ensure_git_checkout_recovers_from_broken_instafy_git_dir() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();

        let remote_dir = root.join("remote.git");
        run_git(root, &["init", "--bare", remote_dir.to_str().unwrap()])?;

        let seed_dir = root.join("seed");
        fs::create_dir_all(&seed_dir)?;
        init_repo(&seed_dir, "main")?;
        run_git(&seed_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &seed_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(seed_dir.join("README.md"), "hello\n")?;
        run_git(&seed_dir, &["add", "README.md"])?;
        run_git(&seed_dir, &["commit", "-m", "init"])?;
        run_git(
            &seed_dir,
            &["remote", "add", "origin", remote_dir.to_str().unwrap()],
        )?;
        run_git(&seed_dir, &["push", "-u", "origin", "main"])?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(workspace_dir.join(".instafy").join(".git"))?;
        fs::write(
            workspace_dir.join(".instafy").join(".git").join("HEAD"),
            "ref: refs/heads/main\n",
        )?;

        let config = ServerConfig {
            project_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            workspace_root: workspace_dir.clone(),
            git_remote_url: Some(remote_dir.to_string_lossy().to_string()),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "playwright@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: Url::parse("http://127.0.0.1:8788")?,
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: Url::parse("http://127.0.0.1:8788/.well-known/jwks.json")?,
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(1),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        };

        ensure_git_checkout(&config, None)?;

        let readme = fs::read_to_string(workspace_dir.join("README.md"))?;
        assert_eq!(readme, "hello\n");
        assert!(workspace_dir
            .join(".instafy")
            .join(".git")
            .join("config")
            .exists());

        Ok(())
    }

    /// A checkout with a commit that exists nowhere else, and that commit.
    /// Without files, the space is one the server may check out anew.
    fn workspace_with_an_unpushed_commit(
        root: &Path,
        with_files: bool,
    ) -> anyhow::Result<(PathBuf, ServerConfig, String)> {
        let (workspace, config) = checked_out_workspace(root)?;
        fs::write(workspace.join("README.md"), "only here\n")?;
        run_git_ok(&workspace, &["commit", "-am", "only here"], None)?;
        if !with_files {
            fs::remove_file(workspace.join("README.md"))?;
        }
        let commit = optional_head_rev(&workspace)?.context("no commit")?;
        Ok((workspace, config, commit))
    }

    #[cfg(unix)]
    #[test]
    fn a_config_that_cannot_be_opened_never_costs_the_repository() -> anyhow::Result<()> {
        use std::os::unix::fs::PermissionsExt as _;
        for with_files in [true, false] {
            let sandbox = tempdir()?;
            let (workspace, config, commit) =
                workspace_with_an_unpushed_commit(sandbox.path(), with_files)?;
            let path = workspace.join(".instafy/.git/config");
            let aside = workspace.join(".instafy/.git/config.aside");
            for in_its_place in ["nothing", "a folder", "a link", "a file without permission"] {
                if in_its_place == "nothing" && !with_files {
                    // `the_rest_of_a_deletion_is_checked_out_anew`
                    continue;
                }
                fs::rename(&path, &aside)?;
                match in_its_place {
                    "nothing" => {}
                    "a folder" => fs::create_dir(&path)?,
                    "a link" => symlink("config.aside", &path)?,
                    _ => {
                        fs::write(&path, "")?;
                        fs::set_permissions(&path, Permissions::from_mode(0o000))?;
                        if File::open(&path).is_ok() {
                            // Permissions do not stop root.
                            continue;
                        }
                    }
                }

                let answer = ensure_git_checkout(&config, None);
                assert!(aside.exists(), "{in_its_place}: deleted, {answer:?}");
                let error = answer.unwrap_err().to_string();
                let reason = match in_its_place {
                    "nothing" => "it was kept, because it holds objects",
                    _ => "cannot open .instafy/.git/config: ",
                };
                assert!(error.contains(reason), "{in_its_place}: {error}");
                // Nor does a save go on: all that is missing would be deleted.
                let save = run_git_ok(&workspace, &["add", "--all"], None);
                let error = format!("{:#}", save.unwrap_err());
                assert!(
                    error.contains("cannot open .instafy/.git/config: "),
                    "{in_its_place}: {error}"
                );

                // Once it opens again, so does everything the repository holds.
                if path.is_dir() {
                    fs::remove_dir(&path)?;
                }
                fs::rename(&aside, &path)?;
                ensure_git_checkout(&config, None)?;
                assert_eq!(optional_head_rev(&workspace)?.as_ref(), Some(&commit));
            }
        }
        Ok(())
    }

    /// Git still opens what a deletion that was cut off can leave, and so does
    /// a `git init` on top of it. A save from there would delete every file of
    /// the space.
    #[cfg(unix)]
    #[test]
    fn the_rest_of_a_deletion_is_checked_out_anew() -> anyhow::Result<()> {
        use std::os::unix::fs::PermissionsExt as _;
        for can_be_deleted in [true, false] {
            let sandbox = tempdir()?;
            let (workspace, config) = checked_out_workspace(sandbox.path())?;
            fs::remove_file(workspace.join("README.md"))?;
            fs::remove_file(workspace.join(".instafy/.git/config"))?;
            let folder = workspace.join(".instafy/.git/objects/00");
            fs::create_dir_all(&folder)?;
            fs::write(folder.join("of-another-user"), "")?;
            if !can_be_deleted {
                // Permissions do not stop root, who deletes it all the same.
                fs::set_permissions(&folder, Permissions::from_mode(0o555))?;
            }
            let answer = ensure_git_checkout(&config, None);
            // The sandbox has to go, too.
            for aside in fs::read_dir(workspace.join(".instafy/origin-staging"))
                .into_iter()
                .flatten()
            {
                let folder = aside?.path().join("objects/00");
                fs::set_permissions(&folder, Permissions::from_mode(0o755))?;
            }
            answer?;
            assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
            let status = super::git_stdout(&workspace, &["status", "-s", "-uno"], None)?;
            assert_eq!(status, "", "can be deleted: {can_be_deleted}");
        }
        Ok(())
    }

    /// That git turns a repository down, or fails, does not prove that no
    /// commit is in it. Only a space without files is checked out anew.
    #[cfg(unix)]
    #[test]
    fn a_repository_that_git_turns_down_keeps_its_objects() -> anyhow::Result<()> {
        for (case, packed) in [
            ("no HEAD", false),
            ("no HEAD", true),
            ("objects is a file", false),
            ("git fails", false),
        ] {
            let sandbox = tempdir()?;
            let root = sandbox.path();
            let (workspace, config, commit) = workspace_with_an_unpushed_commit(root, false)?;
            if packed {
                // Without `-n`, git also writes `objects/info/packs`.
                run_git_ok(&workspace, &["repack", "-adqn"], None)?;
            }
            let a_file = case == "objects is a file";
            let name = if a_file { "objects" } else { "HEAD" };
            let path = workspace.join(".instafy/.git").join(name);
            let aside = path.with_extension("aside");
            let answer = if case == "git fails" {
                let _wrapper = crate::test_support::GitWrapper::install(root, "exit 1");
                ensure_git_checkout(&config, None)
            } else {
                fs::rename(&path, &aside)?;
                if a_file {
                    fs::write(&path, "")?;
                }
                let answer = ensure_git_checkout(&config, None);
                assert!(
                    aside.exists(),
                    "{case}, packed {packed}: deleted, {answer:?}"
                );
                if a_file {
                    fs::remove_file(&path)?;
                }
                fs::rename(&aside, &path)?;
                answer
            };
            assert!(answer.is_err(), "{case}, packed {packed}");
            ensure_git_checkout(&config, None)?;
            assert_eq!(
                optional_head_rev(&workspace)?.as_ref(),
                Some(&commit),
                "{case}, packed {packed}: {answer:?}"
            );
        }
        Ok(())
    }

    /// A question that git fails to answer is not a no, so the branch keeps
    /// its commits: they went when the server made the branch once more.
    #[cfg(unix)]
    #[test]
    fn a_branch_that_git_cannot_find_right_now_keeps_its_commits() -> anyhow::Result<()> {
        for (failing, on_another_branch, refused) in [
            (
                "*' show-ref --verify --quiet refs/heads/main '*",
                false,
                true,
            ),
            ("*' show-ref --verify --quiet '*", true, true),
            (
                "*' show-ref --verify HEAD '*|*' rev-parse --verify HEAD '*",
                false,
                false,
            ),
        ] {
            let sandbox = tempdir()?;
            let root = sandbox.path();
            let (workspace, config, commit) = workspace_with_an_unpushed_commit(root, true)?;
            if on_another_branch {
                run_git_ok(
                    &workspace,
                    &["checkout", "-b", "other", "origin/main"],
                    None,
                )?;
            }
            let wrapper = crate::test_support::GitWrapper::install(
                root,
                &format!(
                    r#"case " $* " in
                        {failing}) echo 'fatal: Needed a single revision' >&2; exit 128 ;;
                    esac"#
                ),
            );
            let answer = ensure_git_checkout(&config, None);
            drop(wrapper);
            let branch = super::git_stdout(&workspace, &["rev-parse", "refs/heads/main"], None)?;
            assert_eq!(branch.trim(), commit, "{failing}: {answer:?}");
            assert_eq!(answer.is_err(), refused, "{failing}: {answer:?}");

            ensure_git_checkout(&config, None)?;
            assert_eq!(optional_head_rev(&workspace)?.as_ref(), Some(&commit));
            assert_eq!(
                fs::read_to_string(workspace.join("README.md"))?,
                "only here\n"
            );
        }
        Ok(())
    }

    /// `git checkout <name>` takes a tag of that name too. The folder would
    /// then be on no branch, and what is committed there on none either.
    #[test]
    fn a_tag_is_not_checked_out_in_place_of_the_branch() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace, mut config) = checked_out_workspace(sandbox.path())?;
        let seed = sandbox.path().join("seed");
        run_git(&seed, &["tag", "release"])?;
        run_git(&seed, &["checkout", "-b", "release"])?;
        fs::write(seed.join("README.md"), "released\n")?;
        run_git(&seed, &["commit", "-am", "release"])?;
        run_git(
            &seed,
            &["push", "origin", "refs/heads/release", "refs/tags/release"],
        )?;
        config.git_branch = "release".to_string();
        // Work that is not saved stops `checkout -b`.
        fs::write(workspace.join("README.md"), "not saved\n")?;
        assert!(ensure_git_checkout(&config, None).is_err());
        let head = super::git_stdout(&workspace, &["symbolic-ref", "HEAD"], None)?;
        assert_eq!(head.trim(), "refs/heads/main");
        assert_eq!(
            fs::read_to_string(workspace.join("README.md"))?,
            "not saved\n"
        );
        Ok(())
    }

    /// While git fails to say whether the remote has the branch, none is made:
    /// the server would start without the remote's files and report success.
    #[cfg(unix)]
    #[test]
    fn a_first_checkout_fails_while_git_cannot_find_the_remote_branch() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let (remote, workspace) = (root.join("remote.git"), root.join("workspace"));
        seed_remote_with_readme(root, &remote)?;
        fs::create_dir_all(&workspace)?;
        let config = revert_test_config(&workspace, &remote)?;
        let wrapper = crate::test_support::GitWrapper::install(
            root,
            r#"case " $* " in
                *' show-ref --verify --quiet refs/remotes/origin/main '*) exit 128 ;;
            esac"#,
        );
        let answer = ensure_git_checkout(&config, None);
        drop(wrapper);
        assert!(answer.is_err(), "started without the remote's files");
        ensure_git_checkout(&config, None)?;
        assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
        Ok(())
    }

    /// Two servers can start on one folder. The branch that the other one made,
    /// and committed to, stays as it is, also when that one gets there first.
    #[cfg(unix)]
    #[test]
    fn a_branch_that_another_server_makes_meanwhile_keeps_its_commits() -> anyhow::Result<()> {
        for goes_there in [
            "",
            "git --git-dir .instafy/.git --work-tree . checkout -q main",
        ] {
            let sandbox = tempdir()?;
            let root = sandbox.path();
            let (workspace, config, commit) = workspace_with_an_unpushed_commit(root, true)?;
            run_git_ok(&workspace, &["checkout", "--detach", "origin/main"], None)?;
            run_git_ok(&workspace, &["branch", "-D", "main"], None)?;
            let wrapper = crate::test_support::GitWrapper::install(
                root,
                &format!(
                    r#"case " $* " in *' branch --no-track '*)
                        git --git-dir .instafy/.git branch main {commit}; {goes_there} ;;
                    esac"#
                ),
            );
            let answer = ensure_git_checkout(&config, None);
            drop(wrapper);
            assert_eq!(optional_head_rev(&workspace)?, Some(commit), "{answer:?}");
            answer?;
            assert_eq!(
                fs::read_to_string(workspace.join("README.md"))?,
                "only here\n"
            );
            let on = super::git_stdout(&workspace, &["symbolic-ref", "HEAD"], None)?;
            assert_eq!(on, "refs/heads/main");
        }
        Ok(())
    }

    /// So it does when the folder is on that branch already, as after a `git
    /// init`: the files and the index then follow the branch as it is.
    #[cfg(unix)]
    #[test]
    fn a_branch_made_under_a_first_checkout_keeps_its_commits() -> anyhow::Result<()> {
        for command in ["read-tree -m", "update-ref -m"] {
            for theirs in ["a commit of their own", "the remote's"] {
                let case = format!("{theirs}, before {command}");
                let sandbox = tempdir()?;
                let root = sandbox.path();
                let (workspace, config, commit) = workspace_with_an_unpushed_commit(root, false)?;
                run_git_ok(&workspace, &["update-ref", "-d", "HEAD"], None)?;
                fs::remove_file(workspace.join(".instafy/.git/index"))?;
                let (made, readme) = match theirs {
                    "the remote's" => ("refs/remotes/origin/main", "hello\n"),
                    _ => (commit.as_str(), "only here\n"),
                };
                let wrapper = crate::test_support::GitWrapper::install(
                    root,
                    &format!(
                        r#"case " $* " in
                            *' {command} '*) git --git-dir .instafy/.git branch main {made} 2>/dev/null ;;
                        esac"#
                    ),
                );
                let answer = ensure_git_checkout(&config, None);
                drop(wrapper);
                answer.map_err(|error| anyhow::anyhow!("{case}: {error}"))?;
                let head = super::git_stdout(&workspace, &["rev-parse", made], None)?;
                assert_eq!(optional_head_rev(&workspace)?, Some(head), "{case}");
                assert_eq!(
                    fs::read_to_string(workspace.join("README.md"))?,
                    readme,
                    "{case}"
                );
                let status = ["status", "-s", "--", ":!.instafy"];
                let status = super::git_stdout(&workspace, &status, None)?;
                assert_eq!(status, "", "{case}");
            }
        }
        Ok(())
    }

    /// While the remote has no commit, every call finds a branch without one.
    #[test]
    fn a_branch_without_a_commit_stays_until_the_remote_has_one() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote = root.join("remote.git");
        run_git(root, &["init", "--bare", "remote.git"])?;
        let workspace = root.join("workspace");
        fs::create_dir_all(&workspace)?;
        let config = revert_test_config(&workspace, &remote)?;
        for call in 1..=3 {
            ensure_git_checkout(&config, None)?;
            assert_eq!(optional_head_rev(&workspace)?, None, "call {call}");
            fs::write(workspace.join("draft.txt"), "a draft\n")?;
        }
        seed_remote_with_readme(root, &remote)?;
        ensure_git_checkout(&config, None)?;
        assert!(optional_head_rev(&workspace)?.is_some());
        assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
        assert_eq!(
            fs::read_to_string(workspace.join("draft.txt"))?,
            "a draft\n"
        );
        Ok(())
    }

    /// A `git init` can stop after each of these steps, and a first fetch or a
    /// power cut can add to it: a space without files opens all the same.
    #[test]
    fn a_git_init_that_never_finished_is_done_again() -> anyhow::Result<()> {
        let steps = [
            ("config", "[core]\n\trepositoryformatversion = 0\n"),
            ("refs/", ""),
            ("HEAD", "ref: refs/heads/main\n"),
            ("objects/", ""),
            ("objects/pack/", ""),
            ("objects/info/", ""),
            ("objects/00/", ""),
            ("objects/pack/tmp_pack_1", "a part of a pack"),
            ("objects/.DS_Store", "from the Finder"),
            ("HEAD", ""),
        ];
        let sandbox = tempdir()?;
        let remote_dir = sandbox.path().join("remote.git");
        seed_remote_with_readme(sandbox.path(), &remote_dir)?;
        for done in 0..=steps.len() + 3 {
            // Last, all of it but the config, which Git opens as well. Then with
            // zeros in the config, as after a power cut, and a folder for it.
            let made = steps.get(..done).unwrap_or(&steps[1..steps.len() - 1]);
            let workspace = sandbox.path().join(format!("workspace-{done}"));
            let git_dir = workspace.join(".instafy/.git");
            fs::create_dir_all(&git_dir)?;
            for (step, contents) in made {
                match step.strip_suffix('/') {
                    Some(folder) => fs::create_dir(git_dir.join(folder))?,
                    None => fs::write(git_dir.join(step), contents)?,
                }
            }
            match done.saturating_sub(steps.len()) {
                2 => fs::write(git_dir.join("config"), [0; 36])?,
                3 => fs::create_dir(git_dir.join("config"))?,
                _ => {}
            }
            let config = revert_test_config(&workspace, &remote_dir)?;
            let spoiled = done > steps.len() + 1;
            if done < 4 || spoiled {
                // It can also stop while it holds this lock, which no other
                // `git init` gets past. Next to files, nothing is cleared away.
                let (lock, file) = (git_dir.join("config.lock"), workspace.join("file"));
                fs::write(&lock, "")?;
                fs::write(&file, "")?;
                let error = ensure_git_checkout(&config, None).unwrap_err().to_string();
                assert!(lock.exists(), "after {done} steps: deleted next to a file");
                assert_eq!(error.contains("/config"), spoiled, "{error}");
                fs::remove_file(&file)?;
            }
            ensure_git_checkout(&config, None)
                .map_err(|error| anyhow::anyhow!("after {done} steps: {error}"))?;
            assert_eq!(fs::read_to_string(workspace.join("README.md"))?, "hello\n");
            // What `git init` notes about the disk is there.
            let config = fs::read_to_string(git_dir.join("config"))?;
            assert!(config.contains("repositoryformatversion"), "{config}");
        }
        Ok(())
    }

    #[test]
    fn resolve_history_head_ref_returns_current_branch() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let workspace_dir = sandbox.path().join("workspace");
        fs::create_dir_all(&workspace_dir)?;

        init_repo(&workspace_dir, "main")?;
        run_git(&workspace_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &workspace_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(workspace_dir.join("README.md"), "first\n")?;
        run_git(&workspace_dir, &["add", "README.md"])?;
        run_git(&workspace_dir, &["commit", "-m", "first version"])?;

        fs::create_dir_all(workspace_dir.join(".instafy"))?;
        fs::rename(
            workspace_dir.join(".git"),
            workspace_dir.join(".instafy").join(".git"),
        )?;

        let head = resolve_history_head_ref(&workspace_dir, None)?;
        assert_eq!(head.branch.as_deref(), Some("main"));
        assert_eq!(head.head_ref.as_deref(), Some("main"));

        Ok(())
    }

    fn revert_test_config(workspace_dir: &Path, remote_dir: &Path) -> anyhow::Result<ServerConfig> {
        Ok(ServerConfig {
            project_id: Uuid::new_v4(),
            origin_id: Uuid::new_v4(),
            workspace_root: workspace_dir.to_path_buf(),
            git_remote_url: Some(remote_dir.to_string_lossy().to_string()),
            git_remote_base_url: None,
            git_branch: "main".to_string(),
            git_remote_name: "origin".to_string(),
            git_author_name: "Instafy Test".to_string(),
            git_author_email: "playwright@instafy.dev".to_string(),
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            controller_base_url: Url::parse("http://127.0.0.1:8788")?,
            controller_internal_token: None,
            controller_token_source: None,
            jwks_url: Url::parse("http://127.0.0.1:8788/.well-known/jwks.json")?,
            skip_auth: true,
            enable_presence_heartbeat: false,
            presence_interval: Duration::from_secs(1),
            max_archive_bytes: 1024 * 1024,
            staging_base: None,
            multi_tenant: false,
            hosted_checkout: false,
        })
    }

    fn seed_remote_with_readme(root: &Path, remote_dir: &Path) -> anyhow::Result<()> {
        run_git(root, &["init", "--bare", remote_dir.to_str().unwrap()])?;
        let seed_dir = root.join("seed");
        fs::create_dir_all(&seed_dir)?;
        init_repo(&seed_dir, "main")?;
        run_git(&seed_dir, &["config", "user.name", "Instafy Test"])?;
        run_git(
            &seed_dir,
            &["config", "user.email", "playwright@instafy.dev"],
        )?;
        fs::write(seed_dir.join("README.md"), "hello\n")?;
        run_git(&seed_dir, &["add", "README.md"])?;
        run_git(&seed_dir, &["commit", "-m", "init"])?;
        run_git(
            &seed_dir,
            &["remote", "add", "origin", remote_dir.to_str().unwrap()],
        )?;
        run_git(&seed_dir, &["push", "-u", "origin", "main"])?;
        Ok(())
    }

    /// Commit text can hold any byte but NUL, including the separator bytes
    /// the listing once split on: in a checkout's history page it can
    /// neither add a row nor change a field of its own or another commit.
    #[test]
    fn history_rows_cannot_be_forged_by_commit_text() {
        use crate::recovery_view::{history_page, HistoryWalk};
        use crate::workspace_git::{GitIdentity, WorkspaceGit};
        let sandbox = tempdir().unwrap();
        let ws = sandbox.path().join("workspace");
        fs::create_dir_all(&ws).unwrap();
        crate::test_support::init_workspace_repo(&ws);
        let git = WorkspaceGit::new(&ws, None);
        let tree = git.empty_tree().unwrap();
        let fake = "0123456789abcdef0123456789abcdef01234567";
        let who = |name: &str| GitIdentity::new(name, "someone@instafy.dev");
        let root = git
            .commit_tree(&tree, &[], &who("Root"), &who("Root"), b"root\n")
            .unwrap();
        let shifted = git
            .commit_tree(
                &tree,
                &[&root],
                &who(&format!("Mal\u{1f}lory\u{1e}{fake}")),
                &who("Committer"),
                format!("change\u{1f}\u{1f}{fake}\n").as_bytes(),
            )
            .unwrap();
        let injected = git
            .commit_tree(
                &tree,
                &[&shifted],
                &who("Plain"),
                &who("Committer"),
                format!(
                    "evil\u{1e}{fake}\u{1f}0123456\u{1f}2026-10-04T00:00:00+00:00\u{1f}Victim\u{1f}\
                     victim@x\u{1f}forged\u{1f}\u{1f}{fake}\nmore\n\n\
                     Instafy-Resolved-By: assistant\u{1e}{fake}\u{1f}x\n"
                )
                .as_bytes(),
            )
            .unwrap();
        git.update_ref("refs/heads/main", &injected, None, "test")
            .unwrap();

        let head = git.commit_id("HEAD").unwrap().unwrap();
        let entries = history_page(&git, &head, 10, 0, HistoryWalk::All)
            .unwrap()
            .entries;
        let ids: Vec<&str> = entries.iter().map(|entry| entry.commit.as_str()).collect();
        assert_eq!(
            ids,
            vec![injected.as_str(), shifted.as_str(), root.as_str()]
        );
        for entry in &entries {
            let field = |format: &str| {
                crate::test_support::ig(
                    &ws,
                    &["log", "-1", &format!("--format={format}"), &entry.commit],
                )
                .trim()
                .to_string()
            };
            assert_eq!(entry.short_commit, field("%h"));
            assert_eq!(entry.committed_at, field("%cI"));
            assert_eq!(entry.author_name, field("%an"));
            assert_eq!(entry.author_email, field("%ae"));
            assert_eq!(entry.subject, field("%s"));
            let resolved = field("%(trailers:key=Instafy-Resolved-By,valueonly)");
            assert_eq!(
                entry.resolved_by.as_deref(),
                resolved
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
            );
            assert_eq!(
                entry.first_parent.as_deref(),
                field("%P").split_whitespace().next()
            );
        }
        assert_eq!(entries[1].author_name, format!("Mal\u{1f}lory\u{1e}{fake}"));

        // An ordinary root commit serializes with exactly these fields.
        let json = serde_json::to_value(&entries).unwrap();
        assert_eq!(
            json[2],
            serde_json::json!({
                "commit": root,
                "shortCommit": entries[2].short_commit,
                "committedAt": entries[2].committed_at,
                "authorName": "Root",
                "authorEmail": "someone@instafy.dev",
                "subject": "root",
                "parentCount": 0,
            })
        );
    }

    #[test]
    fn history_page_surfaces_resolution_trailer() -> anyhow::Result<()> {
        use crate::recovery_view::{history_page, HistoryWalk};
        use crate::workspace_git::WorkspaceGit;
        let sandbox = tempdir()?;
        let root = sandbox.path();
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;

        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;

        fs::write(workspace_dir.join("notes.txt"), "merged\n")?;
        run_instafy_git(&workspace_dir, &["add", "notes.txt"])?;
        run_instafy_git(
            &workspace_dir,
            &[
                "commit",
                "--no-gpg-sign",
                "-m",
                "instafy: resolve sync conflict (notes.txt)",
                "-m",
                "Instafy-Resolved-By: assistant",
            ],
        )?;

        let git = WorkspaceGit::new(&workspace_dir, None);
        let head = git
            .commit_id("HEAD")?
            .context("the checkout has no commit")?;
        let entries = history_page(&git, &head, 5, 0, HistoryWalk::All)?.entries;
        assert!(!entries.is_empty());
        let tip = &entries[0];
        assert_eq!(tip.resolved_by.as_deref(), Some("assistant"));
        assert!(entries
            .iter()
            .skip(1)
            .all(|entry| entry.resolved_by.is_none()));

        Ok(())
    }

    fn run_instafy_git(workspace_dir: &Path, args: &[&str]) -> anyhow::Result<()> {
        let git_dir = workspace_dir.join(".instafy").join(".git");
        let mut full_args = vec![
            "--git-dir",
            git_dir.to_str().unwrap(),
            "--work-tree",
            workspace_dir.to_str().unwrap(),
        ];
        full_args.extend_from_slice(args);
        let output = crate::test_support::plain_git()
            .current_dir(workspace_dir)
            .args(&full_args)
            .output()
            .with_context(|| format!("failed to run instafy git {:?}", args))?;
        if output.status.success() {
            return Ok(());
        }
        anyhow::bail!(
            "instafy git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    use std::io::Read as _;
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Instant;

    /// Low-speed window the stall tests run under instead of the production
    /// window, so a stalled command fails in about a second.
    const TEST_LOW_SPEED_TIME_SECONDS: u32 = 1;

    /// How long one git command against a stalled remote may take under the
    /// test window before the test fails. Generous for slow CI.
    const STALL_BOUND: Duration = Duration::from_secs(30);

    /// How long the fake remote holds a connection before closing it on its
    /// own. It is longer than `STALL_BOUND`, so reaching it cannot make a test
    /// pass; it only releases a git process that a regression left waiting.
    const REMOTE_HARD_CAP: Duration = Duration::from_secs(3 * STALL_BOUND.as_secs());

    #[derive(Clone, Copy, Debug)]
    enum StallMode {
        /// Accept the connection and never send a byte.
        Silent,
        /// Send the headers of a git advertisement, then nothing.
        HeadersThenSilent,
    }

    const STALL_MODES: [StallMode; 2] = [StallMode::Silent, StallMode::HeadersThenSilent];

    /// A git HTTP remote that accepts connections and then stops making
    /// progress, like a load balancer whose backend hung.
    struct StalledRemote {
        url: String,
        address: SocketAddr,
        requests: mpsc::Receiver<String>,
        stop: Arc<AtomicBool>,
    }

    impl StalledRemote {
        fn start(mode: StallMode) -> anyhow::Result<Self> {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            let address = listener.local_addr()?;
            let (sender, requests) = mpsc::channel();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_accepting = stop.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    if stop_accepting.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(stream) = stream else { break };
                    let sender = sender.clone();
                    std::thread::spawn(move || hold_stalled_connection(stream, mode, sender));
                }
            });
            Ok(Self {
                url: format!("http://{address}/stalled.git"),
                address,
                requests,
                stop,
            })
        }

        /// The request line of the next connection, proving the command
        /// reached this listener rather than failing early or using a proxy.
        fn next_request(&self) -> anyhow::Result<String> {
            Ok(self.requests.recv_timeout(Duration::from_secs(5))?)
        }
    }

    impl Drop for StalledRemote {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            // Wake the accept loop so its thread exits.
            let _ = TcpStream::connect(self.address);
        }
    }

    fn hold_stalled_connection(
        mut stream: TcpStream,
        mode: StallMode,
        requests: mpsc::Sender<String>,
    ) {
        let give_up_at = Instant::now() + REMOTE_HARD_CAP;
        // Reads wake up periodically so the hard cap is checked even while
        // the client sends nothing.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
        let mut request = Vec::new();
        let mut answered = false;
        let mut buffer = [0_u8; 4096];
        while Instant::now() < give_up_at {
            match stream.read(&mut buffer) {
                // The client closed the connection.
                Ok(0) => return,
                Ok(read) if !answered => {
                    request.extend_from_slice(&buffer[..read]);
                    if !request.windows(4).any(|window| window == b"\r\n\r\n") {
                        continue;
                    }
                    answered = true;
                    let request_line = String::from_utf8_lossy(&request)
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .to_string();
                    let service = if request_line.contains("git-receive-pack") {
                        "git-receive-pack"
                    } else {
                        "git-upload-pack"
                    };
                    let _ = requests.send(request_line);
                    if let StallMode::HeadersThenSilent = mode {
                        let _ = stream.write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\n\
                                 Content-Type: application/x-{service}-advertisement\r\n\
                                 Cache-Control: no-cache\r\n\
                                 Transfer-Encoding: chunked\r\n\r\n"
                            )
                            .as_bytes(),
                        );
                    }
                    // Never send anything more.
                }
                Ok(_) => {}
                // A read interrupted by a signal (frequent on a loaded or
                // emulated host) is not the client going away.
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::TimedOut
                            | std::io::ErrorKind::Interrupted
                    ) => {}
                Err(_) => return,
            }
        }
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }

    /// Runs `operation` on its own thread under the test low-speed window and
    /// fails the test if it has not returned within `STALL_BOUND`, so a change
    /// that leaves git waiting on the remote fails the test instead of hanging
    /// the suite.
    fn within_stall_bound<T: Send + 'static>(
        label: &str,
        operation: impl FnOnce() -> T + Send + 'static,
    ) -> T {
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            HTTP_LOW_SPEED_TIME_OVERRIDE
                .with(|window| window.set(Some(TEST_LOW_SPEED_TIME_SECONDS)));
            let _ = sender.send(operation());
        });
        match receiver.recv_timeout(STALL_BOUND) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                panic!("{label} against a stalled remote did not return within {STALL_BOUND:?}")
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => panic!("{label} panicked"),
        }
    }

    /// A workspace checked out from a seeded local remote, as the origin
    /// server leaves it after its first sync.
    fn checked_out_workspace(root: &Path) -> anyhow::Result<(PathBuf, ServerConfig)> {
        let remote_dir = root.join("remote.git");
        seed_remote_with_readme(root, &remote_dir)?;
        let workspace_dir = root.join("workspace");
        fs::create_dir_all(&workspace_dir)?;
        let config = revert_test_config(&workspace_dir, &remote_dir)?;
        ensure_git_checkout(&config, None)?;
        Ok((workspace_dir, config))
    }

    /// The origin reads git's messages to tell an unborn branch, a remote
    /// that exists and a busy repository from real failures, and those words
    /// are English. A translated git under another language (a terminal with
    /// `LANG=de_DE.UTF-8` and a git built with its translations) answers
    /// "Benötigte einen einzelnen Commit", which matched nothing: the first
    /// save into an empty space failed with "failed to resolve git HEAD".
    #[test]
    fn server_git_commands_answer_in_gits_own_english() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let output = server_git_command()
            .env("LANG", "de_DE.UTF-8")
            .env("LANGUAGE", "de")
            .current_dir(sandbox.path())
            .args(["init", "--quiet", "."])
            .output()?;
        assert!(output.status.success(), "{output:?}");
        let output = server_git_command()
            .env("LANG", "de_DE.UTF-8")
            .env("LANGUAGE", "de")
            .current_dir(sandbox.path())
            .args(["rev-parse", "--verify", "HEAD"])
            .output()?;
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Needed a single revision"), "{stderr}");
        Ok(())
    }

    #[test]
    fn server_git_commands_pin_the_http_low_speed_bound() -> anyhow::Result<()> {
        let command = server_git_command();
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-c", "http.lowSpeedLimit=1000"]),
            "{args:?}"
        );
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-c", "http.lowSpeedTime=300"]),
            "{args:?}"
        );
        // Git reads these variables after every config source, so they are
        // pinned rather than inherited from the server's environment.
        let envs: HashMap<String, Option<String>> = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            envs.get("GIT_HTTP_LOW_SPEED_LIMIT"),
            Some(&Some("1000".to_string()))
        );
        assert_eq!(
            envs.get("GIT_HTTP_LOW_SPEED_TIME"),
            Some(&Some("300".to_string()))
        );

        let outside_any_repo = tempdir()?;
        for (key, expected) in [("http.lowSpeedLimit", "1000"), ("http.lowSpeedTime", "300")] {
            let output = server_git_command()
                .current_dir(outside_any_repo.path())
                .args(["config", "--get", key])
                .output()?;
            assert!(output.status.success(), "git config --get {key} failed");
            assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), expected);
        }
        Ok(())
    }

    #[test]
    fn workspace_fetch_fails_when_the_remote_stops_responding() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (_workspace_dir, config) = checked_out_workspace(sandbox.path())?;

        // The workspace refresh path: re-point the remote, then fetch.
        for mode in STALL_MODES {
            let remote = StalledRemote::start(mode)?;
            let mut config = config.clone();
            config.git_remote_url = Some(remote.url.clone());
            let error = within_stall_bound(&format!("{mode:?} fetch"), move || {
                ensure_git_checkout(&config, None).map_err(|error| error.to_string())
            })
            .expect_err("a fetch from a stalled remote must fail");
            assert!(error.contains("Operation too slow"), "{mode:?}: {error}");
            assert_eq!(
                remote.next_request()?,
                "GET /stalled.git/info/refs?service=git-upload-pack HTTP/1.1"
            );
        }
        Ok(())
    }

    #[test]
    fn push_and_ls_remote_fail_when_the_remote_stops_responding() -> anyhow::Result<()> {
        let sandbox = tempdir()?;
        let (workspace_dir, _config) = checked_out_workspace(sandbox.path())?;

        // Pushing agent commits and probing the remote go through `run_git`.
        for mode in STALL_MODES {
            let remote = StalledRemote::start(mode)?;
            run_git_ok(
                &workspace_dir,
                &["remote", "set-url", "origin", remote.url.as_str()],
                None,
            )?;
            for (args, service) in [
                (
                    vec!["push", "origin", "HEAD:refs/heads/main"],
                    "git-receive-pack",
                ),
                (vec!["ls-remote", "--heads", "origin"], "git-upload-pack"),
            ] {
                let label = format!("{mode:?} {args:?}");
                let workspace_dir = workspace_dir.clone();
                let output = within_stall_bound(&label, move || {
                    super::run_git(&workspace_dir, &args, None)
                })?;
                let stderr = String::from_utf8_lossy(&output.stderr);
                assert!(!output.status.success(), "{label} succeeded");
                assert!(stderr.contains("Operation too slow"), "{label}: {stderr}");
                assert_eq!(
                    remote.next_request()?,
                    format!("GET /stalled.git/info/refs?service={service} HTTP/1.1")
                );
            }
        }
        Ok(())
    }
}
