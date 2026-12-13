//! The git this crate starts on its own.
//!
//! A turn can write a repository's settings, and whoever uses the computer has settings of their
//! own: the repository's config, its `info/attributes`, its hooks folder, the home config and the
//! system config can each name a program (a filter, a hook, a file monitor, a diff or merge
//! driver, a signing program), and git runs it as whoever reads the repository. The runtime reads
//! the workspace's repository in every job, with that job's credentials in its own environment,
//! so none of its own git commands may run such a program. No other file of this crate starts
//! `git` (`only_this_file_starts_git`). Each builds its command from one of two builders:
//!
//! - [`isolated`], for every command that reads files or history. git takes `HEAD` and the index
//!   from the repository's real git folder and its settings from a temporary folder that holds
//!   only data ([`IsolatedRepository`]). `.gitignore` and `.gitattributes` files apply as ever,
//!   but nothing defines a program an attribute could name.
//! - [`pinned`], for the few commands that have to work on the real git folder: reading or
//!   writing its config, asking where a repository is, and asking which attributes a path has
//!   ([`paths_with_a_filter`]). None of them runs what a config can name. A command that needs no
//!   repository at all (`merge-file`, reading one config file) is built by [`pinned_in`].
//!
//! Both get a small environment of their own: none of a job's secrets, neither the home nor the
//! system config except where the question is what those say ([`go_by_personal_config`]), and none
//! of the variables that would point git at another repository, index or object store, which git
//! exports to the commands `git rebase --exec` runs and to hooks.

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::io::{Seek, SeekFrom, Write};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use origin_http_server::git::line_ending_setting;
use origin_http_server::untrusted_git::{
    IsolatedRepository, output_with_timeout, pinned_git_command, pinned_git_command_in,
};
use parking_lot::Mutex;
use tracing::warn;

/// How long git may take to say what a person's config holds or which attributes a path has. Both
/// read a few small files, and a home folder that does not answer may not hold up the status.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// A repository opened for the runtime's own git ([`isolated`]).
#[derive(Debug)]
pub(crate) struct IsolatedGit {
    repository: IsolatedRepository,
    /// What git is told on its command line beside the repository's own settings, each `key=value`
    /// ([`isolated`]).
    settings: Vec<OsString>,
}

impl IsolatedGit {
    /// `git` in this repository, run from its work tree. The caller appends its own options and
    /// subcommand, and sets what else its command needs: `GIT_INDEX_FILE`, `GIT_OPTIONAL_LOCKS`,
    /// where its output goes, a time limit.
    ///
    /// Two things no setting covers stay with the caller. A status and a diff of the work tree
    /// pass `--ignore-submodules=dirty`, and a status does not ask for the changes inside the files
    /// as well (`-vv`), which that flag does not cover. A `git add` names no path that holds a
    /// submodule entry. git otherwise starts a git of its own inside such a nested repository,
    /// which reads that repository's settings.
    ///
    /// This value has to last until the command has ended: the temporary folder goes with it.
    pub(crate) fn command(&self) -> Command {
        let mut command = self.repository.command();
        for setting in &self.settings {
            command.arg("-c").arg(setting);
        }
        command
    }

    /// [`Self::command`] for async code, together with this repository.
    pub(crate) fn into_command(self) -> IsolatedCommand {
        IsolatedCommand {
            command: tokio::process::Command::from(self.command()),
            _repository: self,
        }
    }
}

/// A git command of an isolated repository ([`IsolatedGit::into_command`]) that keeps the
/// repository open for as long as it lasts itself, so the command is run to its end before this
/// value is dropped.
#[derive(Debug)]
pub(crate) struct IsolatedCommand {
    command: tokio::process::Command,
    _repository: IsolatedGit,
}

impl Deref for IsolatedCommand {
    type Target = tokio::process::Command;

    fn deref(&self) -> &Self::Target {
        &self.command
    }
}

impl DerefMut for IsolatedCommand {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.command
    }
}

/// Opens the repository whose `.git` entry is `git_dir` (a git folder, a link to one, or a `.git`
/// file that names one) with `work_tree` as its work tree, for git commands that run nothing the
/// repository, the home config or the system config names. Of the last two the person's ignore
/// file and their line endings still count ([`PersonalSettings`]), and like git, each only where
/// the repository's config says nothing of its own. Their line endings do not count for a
/// repository that is an `.instafy/.git`: what is stored there are the bytes of the files.
///
/// Opening reads a few small files and runs one short git: async code calls [`isolated_async`].
/// It fails for a repository plain git could not read either (a config it cannot parse, a format
/// it does not know), when this process's temporary folder is inside the work tree, and when no
/// folder can be made there. A setting with a value git would refuse is left out.
pub(crate) fn isolated(git_dir: &Path, work_tree: &Path) -> Result<IsolatedGit> {
    let repository = IsolatedRepository::open(work_tree, git_dir)?;
    let home = home_folder_for(work_tree);
    let personal = home.as_deref().map(personal_settings).unwrap_or_default();
    let ignore_file = match repository.own_setting("core.excludesfile") {
        Some(named) => match named.strip_prefix("~/") {
            Some(from_home) => home.map(|home| home.join(from_home)),
            None => Some(PathBuf::from(named)),
        },
        None => personal.ignore_file,
    }
    // git runs in the work tree, so a path that is not absolute is one from there. What is no
    // file there has no rules, and git would wait for a pipe.
    .map(|file| repository.work_tree().join(file))
    .filter(|file| file.is_file());

    let mut settings: Vec<OsString> = Vec::new();
    if let Some(file) = ignore_file {
        let mut setting = OsString::from("core.excludesFile=");
        setting.push(file);
        settings.push(setting);
    }
    if !git_dir.ends_with(".instafy/.git") {
        for (key, value) in personal.line_endings {
            if repository.own_setting(&key).is_none() {
                settings.push(format!("{key}={value}").into());
            }
        }
    }
    Ok(IsolatedGit {
        repository,
        settings,
    })
}

/// [`isolated`], opened on a blocking thread.
pub(crate) async fn isolated_async(git_dir: &Path, work_tree: &Path) -> Result<IsolatedGit> {
    let (git_dir, work_tree) = (git_dir.to_path_buf(), work_tree.to_path_buf());
    tokio::task::spawn_blocking(move || isolated(&git_dir, &work_tree))
        .await
        .context("the task that opens a repository failed")?
}

/// Whether the repository a workspace's status, its put-backs and its observations read is its
/// `.instafy/.git`: only in a folder with no `.git` of its own.
pub(crate) fn uses_instafy_git(folder: &Path) -> bool {
    folder.join(".instafy").join(".git").exists() && !folder.join(".git").exists()
}

/// [`isolated`] for the workspace's own repository ([`uses_instafy_git`]): its `.instafy/.git`,
/// else its own `.git`. A folder with neither has no repository of its own and does not open,
/// also when it lies inside another repository.
pub(crate) fn isolated_for_workspace(folder: &Path) -> Result<IsolatedGit> {
    let git_dir = if uses_instafy_git(folder) {
        folder.join(".instafy").join(".git")
    } else {
        folder.join(".git")
    };
    isolated(&git_dir, folder)
}

/// [`isolated_for_workspace`], opened on a blocking thread.
pub(crate) async fn isolated_for_workspace_async(folder: &Path) -> Result<IsolatedGit> {
    let folder = folder.to_path_buf();
    tokio::task::spawn_blocking(move || isolated_for_workspace(&folder))
        .await
        .context("the task that opens a repository failed")?
}

/// `git` for a command that has to work on a repository's real git folder: reading or writing
/// its config, asking where a repository is, and asking which attributes a path has. It has the
/// environment of an isolated git, with no hook, no file monitor and no transport, but it reads
/// the repository's own config, so it is never for a command that runs what a config can name:
/// one that reads the files or the history, or moves a ref. The caller names the repository, by
/// `--git-dir` and `--work-tree` or by the folder the command runs in.
pub(crate) fn pinned() -> Command {
    pinned_git_command()
}

/// [`pinned`] for a command that needs no repository and is to find none, run in `folder`, a
/// folder of the runtime's own.
pub(crate) fn pinned_in(folder: &Path) -> Command {
    pinned_git_command_in(folder)
}

/// The home folder of whoever uses this computer, for a git that works in `folder`.
#[cfg(not(test))]
fn home_folder_for(_folder: &Path) -> Option<PathBuf> {
    crate::cli_session::home_dir().filter(|home| home.is_absolute())
}

// A test reads no home but the one it names for its own folder.
#[cfg(test)]
use test_support::home_named_for as home_folder_for;

/// Has `command`, built by [`pinned`], go by the config of whoever uses this computer, as plain
/// git does: the system config, then the one in `home`. It is for a question that git answers by
/// reading them as data.
fn go_by_personal_config(command: &mut Command, home: &Path) {
    command
        .env("HOME", home)
        .env_remove("GIT_CONFIG_GLOBAL")
        .env_remove("GIT_CONFIG_SYSTEM")
        .env_remove("GIT_CONFIG_NOSYSTEM");
    // A test reads no system config but the one it put in its own home folder.
    #[cfg(test)]
    {
        let mut named = command.get_envs();
        assert!(
            named.all(|(key, value)| key != "GIT_CONFIG_SYSTEM" || value.is_none()),
            "outside a test git would not look for the system config itself"
        );
        command.env("GIT_CONFIG_SYSTEM", home.join(test_support::SYSTEM_CONFIG));
    }
}

/// What an isolated git goes by of the config of whoever uses this computer: their home config,
/// and the system config where that one says nothing. Neither setting can name a program.
#[derive(Clone, Debug, Default)]
struct PersonalSettings {
    /// Their ignore file, which git is given as a list of patterns: the one the config names
    /// (`core.excludesFile`), else the one git reads when it names none. Editors and systems leave
    /// files a person told git never to list (`.DS_Store`, an editor's folder), and without this
    /// file those would show as changes of every turn. A path that is not absolute is one from the
    /// work tree.
    ignore_file: Option<PathBuf>,
    /// `core.autocrlf` and `core.eol`, each with what the config says, where it says something
    /// ([`line_ending_setting`]). In a folder checked out with them a file has other line endings
    /// than git stored, and without them it would show as changed when nobody changed it. On
    /// Windows the installer of git writes `core.autocrlf` into the system config.
    line_endings: BTreeMap<String, String>,
}

/// The [`PersonalSettings`] of whoever has their home folder at `home`, found once for this process.
/// When git could not read one of the two configs that is no answer: both count as saying nothing,
/// and are read again the next time.
fn personal_settings(home: &Path) -> PersonalSettings {
    static FOUND: Mutex<BTreeMap<PathBuf, PersonalSettings>> = Mutex::new(BTreeMap::new());
    if let Some(found) = FOUND.lock().get(home) {
        return found.clone();
    }
    match read_personal_settings(home, ANSWER_TIMEOUT) {
        Ok(found) => {
            FOUND.lock().insert(home.to_path_buf(), found.clone());
            found
        }
        Err(error) => {
            warn!(
                error = %format!("{error:#}"),
                "could not read the home and system config of git: they count as saying nothing"
            );
            PersonalSettings::default()
        }
    }
}

/// What the config of whoever has their home folder at `home` says ([`PersonalSettings`]): the
/// ignore file it names, else `.config/git/ignore` there, or none when it names an empty one, and
/// the line endings.
///
/// git reads the system config, `.config/git/config` in `home` and then `.gitconfig` there, and
/// what the last one says counts. It is asked for these settings alone, in a folder with no
/// repository, for at most `limit`: it reads those files as data, with the files they include, and
/// runs nothing they name.
fn read_personal_settings(home: &Path, limit: Duration) -> Result<PersonalSettings> {
    let deadline = Instant::now() + limit;
    let mut found = PersonalSettings {
        ignore_file: Some(home.join(".config").join("git").join("ignore")),
        ..PersonalSettings::default()
    };
    let nowhere = tempfile::tempdir().context("failed to create an empty folder")?;
    let ask = |question: &[&str]| -> Result<Option<String>> {
        let mut command = pinned_in(nowhere.path());
        go_by_personal_config(&mut command, home);
        command
            .args(["config", "--includes", "--null"])
            .args(question);
        let left = deadline.saturating_duration_since(Instant::now());
        let answer = output_with_timeout(&mut command, Stdio::null(), left)?;
        match answer.status.code() {
            Some(0) => String::from_utf8(answer.stdout)
                .map(Some)
                .context("the answer is not UTF-8"),
            // The config does not say.
            Some(1) => Ok(None),
            _ => bail!("{}", String::from_utf8_lossy(&answer.stderr).trim()),
        }
    };
    if let Some(named) = ask(&["--type=path", "--get", "core.excludesFile"])? {
        let named = named.strip_suffix('\0').unwrap_or(&named);
        found.ignore_file = (!named.is_empty()).then(|| PathBuf::from(named));
    }
    let said = ask(&["--get-regexp", r"^core\.(autocrlf|eol)$"])?.unwrap_or_default();
    for setting in said.split_terminator('\0') {
        // A setting without a value is a switch that is on, and the last one of a name counts.
        let (key, value) = setting.split_once('\n').unwrap_or((setting, "true"));
        match line_ending_setting(key, value) {
            Some(value) => found.line_endings.insert(key.to_string(), value),
            None => found.line_endings.remove(key),
        };
    }
    Ok(found)
}

/// The paths among `paths` to which an attribute gives a filter, in a `folder` whose repository
/// is its own `.git`. In one whose repository is its `.instafy/.git` there are none: what is
/// stored there are the bytes of the files.
///
/// A filter is a program (Git LFS, one that strips a notebook's output), so none runs in the
/// runtime's git, and what the repository stored for such a file is not what the file holds. A
/// file that nobody changed can then be listed as changed, and the stored bytes written over it
/// would lose what the filter left out. So a put-back asks here first, and leaves such a path as
/// it is.
///
/// What says it are the `.gitattributes` files in the index, the folder's own version of the ones
/// among them that `unsaved` names, and the attributes files outside the folder's files
/// (`info/attributes` and the one a config names). git answers by reading them (`check-attr`),
/// which runs nothing that a config names. This one git goes by the person's own config, so that a
/// file named there (`core.attributesFile`) counts where git lets it count. When git does not
/// answer, every path counts as having a filter.
pub(crate) async fn paths_with_a_filter(
    folder: &Path,
    paths: &[String],
    unsaved: &[String],
) -> HashSet<String> {
    if paths.is_empty() || uses_instafy_git(folder) {
        return HashSet::new();
    }
    let (folder, asked, unsaved) = (folder.to_path_buf(), paths.to_vec(), unsaved.to_vec());
    let answer = async {
        tokio::task::spawn_blocking(move || {
            let mut found = ask_for_filters(&folder, &folder, &["--cached"], &asked)?;
            if !unsaved.is_empty() {
                // In a work tree with those files alone git goes by the index for the rest, and by
                // no other file that is in the folder now.
                let alone = tempfile::tempdir().context("failed to create an empty folder")?;
                for file in &unsaved {
                    let (from, to) = (folder.join(file), alone.path().join(file));
                    if std::fs::symlink_metadata(&from).is_ok_and(|entry| entry.is_file()) {
                        std::fs::create_dir_all(to.parent().context("no attributes file")?)?;
                        std::fs::copy(from, to)?;
                    }
                }
                found.extend(ask_for_filters(&folder, alone.path(), &[], &asked)?);
            }
            anyhow::Ok(found)
        })
        .await
        .context("the task that asks git for attributes failed")?
    };
    answer.await.unwrap_or_else(|error| {
        warn!(
            error = %format!("{error:#}"),
            "git did not say which files have a filter: each changed file counts as having one"
        );
        paths.iter().cloned().collect()
    })
}

/// Asks git which of `paths` have a filter in the repository of `folder`, by the attributes files
/// in `work_tree` and in the index, or as `options` of `git check-attr` say.
fn ask_for_filters(
    folder: &Path,
    work_tree: &Path,
    options: &[&str],
    paths: &[String],
) -> Result<HashSet<String>> {
    let mut asked = tempfile::tempfile().context("failed to create the list of paths")?;
    asked
        .write_all(paths.join("\0").as_bytes())
        .and_then(|()| asked.seek(SeekFrom::Start(0)))
        .context("failed to write the list of paths")?;
    let mut ask = pinned();
    if let Some(home) = home_folder_for(folder) {
        go_by_personal_config(&mut ask, &home);
    }
    ask.current_dir(work_tree)
        .arg("--git-dir")
        .arg(folder.join(".git"))
        .args(["--work-tree=.", "check-attr"])
        .args(options)
        .args(["-z", "--stdin", "filter"]);
    let answer = output_with_timeout(&mut ask, Stdio::from(asked), ANSWER_TIMEOUT)?;
    ensure!(
        answer.status.success(),
        "{}",
        String::from_utf8_lossy(&answer.stderr).trim()
    );
    // The path, the attribute's name and its value for each path, in the order asked. An
    // attribute with a value names a filter; the three words say that it has none.
    let answer = String::from_utf8(answer.stdout).context("the answer is not UTF-8")?;
    let answer: Vec<&str> = answer.split_terminator('\0').collect();
    ensure!(
        answer.len() == 3 * paths.len(),
        "the answer does not cover every path"
    );
    Ok(paths
        .iter()
        .zip(answer.chunks_exact(3))
        .filter(|(_, said)| !matches!(said[2], "unspecified" | "unset" | "set"))
        .map(|(path, _)| path.clone())
        .collect())
}

/// Plain `git` for a test's fixtures and for the readings a test compares with, without the
/// inherited variables that would point it at another repository, index or object store
/// ([`origin_http_server::git::REPOSITORY_ENV`]). git exports GIT_DIR, as an absolute path in a
/// linked worktree, to the commands `git rebase --exec` runs and to hooks, and GIT_INDEX_FILE to
/// commit hooks, so a test started from one would otherwise read and write the repository that
/// started it. Only tests have it: the runtime's own git is [`isolated`] or [`pinned`].
#[cfg(test)]
pub(crate) fn git_command() -> Command {
    let mut command = Command::new("git");
    for key in origin_http_server::git::REPOSITORY_ENV {
        command.env_remove(key);
    }
    command
}

/// What the tests of the runtime's own git share: fixtures that plain git builds, stand-ins for
/// the programs a repository's settings can name, and the home folder a test names for its folder.
#[cfg(test)]
pub(crate) mod test_support {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::Mutex;
    use std::time::{Duration, UNIX_EPOCH};

    /// The home folder a test named for a work tree ([`name_home_for`]).
    static NAMED_HOMES: Mutex<BTreeMap<PathBuf, PathBuf>> = Mutex::new(BTreeMap::new());

    /// Where a home folder that a test names holds what stands in for the system config.
    pub(crate) const SYSTEM_CONFIG: &str = "system-config";

    /// Makes `home` the home folder of whoever uses the computer, for the runtime's git in
    /// `work_tree`. A test reads neither a home nor a system config, so without this it has none.
    pub(crate) fn name_home_for(work_tree: &Path, home: &Path) {
        NAMED_HOMES
            .lock()
            .unwrap()
            .insert(work_tree.to_path_buf(), home.to_path_buf());
    }

    pub(super) fn home_named_for(work_tree: &Path) -> Option<PathBuf> {
        NAMED_HOMES.lock().unwrap().get(work_tree).cloned()
    }

    /// Plain git in `dir`, for building a fixture and as the reading to compare with: no home,
    /// global or system settings, and one identity and date, so that two repositories built the
    /// same way hold the same commits.
    pub(crate) fn fixture_git(dir: &Path) -> Command {
        let mut command = super::git_command();
        command
            .current_dir(dir)
            .env_remove("HOME")
            .env_remove("XDG_CONFIG_HOME")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Fixture")
            .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
            .env("GIT_AUTHOR_DATE", "1700000000 +0000")
            .env("GIT_COMMITTER_NAME", "Fixture")
            .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
            .env("GIT_COMMITTER_DATE", "1700000000 +0000")
            .stdin(Stdio::null());
        command
    }

    /// Plain git in `dir`, as whoever has their home folder at `home` runs it.
    pub(crate) fn persons_git(dir: &Path, home: &Path) -> Command {
        let mut command = fixture_git(dir);
        super::go_by_personal_config(&mut command, home);
        command
    }

    /// What `command`, which has to succeed, printed.
    pub(crate) fn printed(command: &mut Command) -> String {
        let output = command.output().expect("git starts");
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

    /// Plain git in the repository plain git finds from `dir`.
    pub(crate) fn git(dir: &Path, args: &[&str]) -> String {
        printed(fixture_git(dir).args(args))
    }

    /// Plain git in the `.instafy/.git` of `folder`, with the folder as its work tree, as the
    /// runtime named that repository before.
    pub(crate) fn plain_instafy_git(folder: &Path) -> Command {
        let mut command = fixture_git(folder);
        command
            .arg("--git-dir")
            .arg(folder.join(".instafy").join(".git"))
            .arg("--work-tree")
            .arg(folder);
        command
    }

    pub(crate) fn instafy_git(folder: &Path, args: &[&str]) -> String {
        printed(plain_instafy_git(folder).args(args))
    }

    pub(crate) fn write(path: &Path, contents: impl AsRef<[u8]>) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    /// A space's folder at `folder` whose repository is its `.instafy/.git`, as a hosted space's
    /// is, with `files` in its one commit.
    pub(crate) fn instafy_space(folder: &Path, files: &[(&str, &str)]) {
        std::fs::create_dir_all(folder.join(".instafy")).unwrap();
        instafy_git(folder, &["init", "-q", "-b", "main"]);
        for (path, contents) in files {
            write(&folder.join(path), contents);
            instafy_git(folder, &["add", "--", path]);
        }
        instafy_git(folder, &["commit", "-q", "--allow-empty", "-m", "saved"]);
    }

    /// A folder at `folder` with a repository of its own in its `.git`, with `files` in its one
    /// commit.
    pub(crate) fn own_repository(folder: &Path, files: &[(&str, &str)]) {
        std::fs::create_dir_all(folder).unwrap();
        git(folder, &["init", "-q", "-b", "main"]);
        for (path, contents) in files {
            write(&folder.join(path), contents);
            git(folder, &["add", "--", path]);
        }
        git(folder, &["commit", "-q", "--allow-empty", "-m", "saved"]);
    }

    /// Writes `contents`, as long as the old, over a tracked file, and gives the file another
    /// time than the index holds. git then cannot tell by the size whether the file changed and
    /// has to read it, which is when a clean filter runs.
    pub(crate) fn rewrite_for_a_second_look(path: &Path, contents: &str) {
        assert_eq!(
            std::fs::metadata(path).unwrap().len(),
            contents.len() as u64,
            "{path:?}: the new contents must be as long as the old"
        );
        std::fs::write(path, contents).unwrap();
        date(path, 1_000_000_000);
    }

    /// Gives the file at `path` a modification time, in seconds.
    pub(crate) fn date(path: &Path, seconds: u64) {
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    /// Saves a file with these `contents` in the own repository of `folder` through a filter that
    /// leaves out each line that starts with `output`, as one that strips a notebook does. The
    /// folder's attributes have to name the filter `strip` for the file.
    pub(crate) fn save_through_a_filter(folder: &Path, path: &str, contents: &str) {
        write(&folder.join(path), contents);
        // Older than the index, or git would read it again to be sure.
        date(&folder.join(path), 1_000_000_000);
        let add = ["-c", "filter.strip.clean=sed /^output/d", "add", "--", path];
        git(folder, &add);
        git(folder, &["commit", "-q", "-m", "through a filter"]);
        assert_ne!(git(folder, &["show", &format!("HEAD:{path}")]), contents);
    }

    /// Stand-ins for the programs a repository's settings can name. Each only appends its role to
    /// a marker file; as a filter or a textconv it also passes on what it is given. They are
    /// command lines, which is what git takes for these settings, so no test starts a file it
    /// wrote a moment before.
    pub(crate) struct Planted {
        marker: PathBuf,
    }

    /// The attributes that name the planted filter and diff driver for every text file.
    pub(crate) const PLANTED_ATTRIBUTES: &str = "*.txt filter=planted diff=planted\n";

    impl Planted {
        /// With its marker in `outside`, a folder outside every work tree.
        pub(crate) fn new(outside: &Path) -> Self {
            std::fs::create_dir_all(outside).unwrap();
            Self {
                marker: outside.join("planted-programs-ran"),
            }
        }

        /// The command line a setting holds to run a stand-in as `role`.
        pub(crate) fn command(&self, role: &str) -> String {
            let then = match role {
                "clean" | "smudge" | "textconv" => "cat",
                _ => "true",
            };
            format!("echo {role} >> '{}'; {then}", self.marker.display())
        }

        /// The roles that ran since the marker was last forgotten.
        pub(crate) fn ran(&self) -> Vec<String> {
            std::fs::read_to_string(&self.marker)
                .map(|roles| roles.lines().map(str::to_string).collect())
                .unwrap_or_default()
        }

        pub(crate) fn forget(&self) {
            let _ = std::fs::remove_file(&self.marker);
        }

        /// Defines, in the config of the repository whose git folder is `git_dir`, a filter and a
        /// diff driver named `planted`, an external diff and a file monitor.
        pub(crate) fn define_in(&self, git_dir: &Path) {
            for (key, role) in [
                ("filter.planted.clean", "clean"),
                ("filter.planted.smudge", "smudge"),
                ("diff.planted.textconv", "textconv"),
                ("diff.external", "diff-external"),
                ("core.fsmonitor", "fsmonitor"),
            ] {
                let command = self.command(role);
                printed(fixture_git(git_dir).arg("--git-dir").arg(git_dir).args([
                    "config",
                    key,
                    command.as_str(),
                ]));
            }
        }

        /// Hooks in the git folder `git_dir`, each a program of its own that runs a stand-in. A
        /// shell writes them: Linux starts no file that a process holds open for writing, as a
        /// child another test forks meanwhile would hold one this process writes.
        #[cfg(unix)]
        pub(crate) fn hooks_in(&self, git_dir: &Path, hooks: &[&str]) {
            let folder = git_dir.join("hooks");
            std::fs::create_dir_all(&folder).unwrap();
            for hook in hooks {
                let program = format!("#!/bin/sh\n{}\n", self.command(&format!("hook-{hook}")));
                let wrote = Command::new("sh")
                    .args(["-c", "printf %s \"$2\" > \"$1\" && chmod 755 \"$1\"", "sh"])
                    .arg(folder.join(hook))
                    .arg(program)
                    .status();
                assert!(wrote.unwrap().success());
            }
        }
    }
}

// Two of the fixture helpers below exist only on unix.
#[cfg(all(test, unix))]
mod tests {
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    use super::test_support::{
        Planted, SYSTEM_CONFIG, git, instafy_space, name_home_for, own_repository, persons_git,
        printed, write,
    };
    use super::{
        PersonalSettings, git_command, isolated, isolated_for_workspace, paths_with_a_filter,
        read_personal_settings,
    };

    /// No other file of this crate starts `git` itself. Each builds its command here, so none of
    /// the runtime's git reads a repository's settings unless this file says so, and a test's
    /// fixtures use [`git_command`].
    #[test]
    fn only_this_file_starts_git() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut folders = vec![src.clone()];
        let mut read = 0;
        let mut starting_git = Vec::new();
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                    continue;
                }
                if path.extension().is_none_or(|extension| extension != "rs")
                    || path == src.join("git_env.rs")
                {
                    continue;
                }
                read += 1;
                let source: String = std::fs::read_to_string(&path)
                    .unwrap()
                    .chars()
                    .filter(|character| !character.is_whitespace())
                    .collect();
                if source.contains("new(\"git\")") {
                    starting_git.push(path.strip_prefix(&src).unwrap().display().to_string());
                }
            }
        }
        assert!(read > 20, "the crate's sources are not under {src:?}");
        starting_git.sort();
        assert_eq!(
            starting_git,
            Vec::<String>::new(),
            "these files start git themselves: build the command with crate::git_env"
        );
    }

    /// A workspace's own repository is its `.instafy/.git` only where the folder has no `.git` of
    /// its own, and a folder with neither has none, also inside another repository: plain git
    /// would read the one above it.
    #[test]
    fn a_workspaces_git_reads_its_own_repository_and_none_above_it() {
        let temp = tempfile::tempdir().unwrap();
        let hosted = temp.path().join("hosted");
        instafy_space(&hosted, &[("in-instafy.txt", "a\n")]);
        let own = temp.path().join("own");
        own_repository(&own, &[("in-own.txt", "b\n")]);
        let both = temp.path().join("both");
        instafy_space(&both, &[("in-instafy.txt", "a\n")]);
        own_repository(&both, &[("in-own.txt", "b\n")]);
        let inside = own.join("inside");
        std::fs::create_dir(&inside).unwrap();

        let tracked = |folder: &Path| {
            let repository = isolated_for_workspace(folder).expect("a repository of its own");
            printed(repository.command().args(["ls-files"]))
        };
        assert_eq!(tracked(&hosted), "in-instafy.txt");
        assert_eq!(tracked(&own), "in-own.txt");
        assert_eq!(tracked(&both), "in-own.txt");
        assert!(isolated_for_workspace(&inside).is_err());
        assert!(isolated_for_workspace(&temp.path().join("nothing")).is_err());
    }

    /// What the runtime's git goes by of a home folder at `home` that holds these settings files.
    fn found_in(home: &Path, files: &[(&str, &str)]) -> anyhow::Result<PersonalSettings> {
        std::fs::create_dir_all(home).unwrap();
        for (file, settings) in files {
            write(&home.join(file), settings);
        }
        read_personal_settings(home, Duration::from_secs(60))
    }

    /// The person's ignore file is found by reading their config as data: the file it names, with
    /// the files it includes, else the one git reads when it names none. git reads the system
    /// config, `.config/git/config` and then `.gitconfig`, and the last one that names a file
    /// counts. Nothing that config names runs, and a config git cannot read, or one that keeps it
    /// waiting, is no answer.
    #[test]
    fn the_persons_ignore_file_is_found_by_reading_their_config_as_data() {
        let temp = tempfile::tempdir().unwrap();
        let planted = Planted::new(&temp.path().join("planted"));
        // The home folder `name` with these settings files, and the file found there.
        let found = |name: &str, files: &[(&str, &str)]| {
            let home = temp.path().join(name);
            found_in(&home, files).map(|found| {
                found.ignore_file.map(|file| {
                    let file = file.strip_prefix(&home).unwrap_or(&file);
                    file.display().to_string()
                })
            })
        };
        let names = |file: &str| format!("[core]\n\texcludesFile = {file}\n");
        let default = Some(".config/git/ignore".to_string());

        assert_eq!(found("no-config", &[]).unwrap(), default);
        let name = "[user]\n\tname = Someone\n";
        assert_eq!(found("names", &[(".gitconfig", name)]).unwrap(), default);

        let programs = format!(
            "{}\tfsmonitor = \"{}\"\n[filter \"planted\"]\n\tclean = \"{}\"\n",
            names("~/mine"),
            planted.command("fsmonitor"),
            planted.command("clean"),
        );
        let mine = Some("mine".to_string());
        assert_eq!(found("mine", &[(".gitconfig", &programs)]).unwrap(), mine);
        let (config, gitconfig) = (".config/git/config", ".gitconfig");
        let first = names("~/mine");
        for earlier in [SYSTEM_CONFIG, config] {
            let alone = [(earlier, first.as_str())];
            assert_eq!(found(&format!("{earlier}-alone"), &alone).unwrap(), mine);
            for (what, second, expected) in [
                ("other-has-no-word", name, &mine),
                ("other-is-later", &names("~/other"), &Some("other".into())),
                ("other-names-none", &names(""), &None),
            ] {
                let home = format!("{earlier}-{what}");
                let files = [alone[0], (gitconfig, second)];
                assert_eq!(found(&home, &files).unwrap(), *expected, "{home}");
            }
        }
        let included = [
            (gitconfig, "[include]\n\tpath = more.config\n"),
            ("more.config", first.as_str()),
        ];
        assert_eq!(found("included", &included).unwrap(), mine);
        // One from the work tree, as git takes it.
        let relative = [(gitconfig, "[core]\n\texcludesFile = some/ignore\n")];
        let some = Some("some/ignore".to_string());
        assert_eq!(found("relative", &relative).unwrap(), some);

        for damaged in [SYSTEM_CONFIG, gitconfig] {
            assert!(found(&format!("damaged-{damaged}"), &[(damaged, "[core\n")]).is_err());
        }
        let waiting = temp.path().join("waiting");
        std::fs::create_dir_all(&waiting).unwrap();
        make_a_pipe(&waiting.join(gitconfig));
        assert!(read_personal_settings(&waiting, Duration::from_millis(200)).is_err());
        assert_eq!(planted.ran(), Vec::<String>::new());
    }

    /// The person's line endings are found in the same reading: in each of those files and in one
    /// they include, the last word on each setting counts, and a word git does not know is none.
    #[test]
    fn the_persons_line_endings_are_found_by_reading_their_config_as_data() {
        let temp = tempfile::tempdir().unwrap();
        let (config, gitconfig) = (".config/git/config", ".gitconfig");
        let includes = "[core]\n\teol = lf\n[include]\n\tpath = more\n";
        for (home, files, expected) in [
            ("no-config", &[][..], &[][..]),
            ("no-word", &[(gitconfig, "[core]\n\tpager = cat\n")], &[]),
            (
                "both",
                &[(gitconfig, "[core]\n\tautocrlf = Input\n\teol = CRLF\n")],
                &[("core.autocrlf", "input"), ("core.eol", "crlf")],
            ),
            (
                "as-on-windows",
                &[(SYSTEM_CONFIG, "[core]\n\tautocrlf = true\n")],
                &[("core.autocrlf", "true")],
            ),
            (
                "one-in-each-file",
                &[
                    (SYSTEM_CONFIG, "[core]\n\tautocrlf = input\n\teol = lf\n"),
                    (config, "[core]\n\tautocrlf = false\n\teol = crlf\n"),
                    (gitconfig, "[core]\n\tautocrlf\n"),
                ],
                &[("core.autocrlf", "true"), ("core.eol", "crlf")],
            ),
            (
                "included",
                &[(gitconfig, includes), ("more", "[core]\n\teol = crlf\n")],
                &[("core.eol", "crlf")],
            ),
            (
                "unknown",
                &[(
                    gitconfig,
                    "[core]\n\tautocrlf = no\n\teol = lf\n\teol = cr\n",
                )],
                &[("core.autocrlf", "false")],
            ),
        ] {
            let found = found_in(&temp.path().join(home), files).unwrap();
            let expected = expected
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()));
            assert_eq!(found.line_endings, expected.collect(), "{home}");
        }
    }

    fn make_a_pipe(path: &Path) {
        let made = Command::new("mkfifo").arg(path).status();
        assert!(made.expect("mkfifo is available on Unix").success());
    }

    /// The untracked files of a workspace's own repository that no rule leaves out.
    fn new_files(folder: &Path) -> String {
        let repository = isolated_for_workspace(folder).expect("the repository opens");
        let list = ["ls-files", "--others", "--exclude-standard"];
        printed(repository.command().args(list))
    }

    /// The runtime's git goes by the person's ignore file, also when their config names one by
    /// a path from the work tree, and a home config it cannot read is read again the next time.
    /// Where the repository's own config names an ignore file, that one counts in its place, as
    /// it does for git, and what is no file has no rules.
    #[test]
    fn the_runtimes_git_goes_by_the_ignore_file_git_would_read() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        write(&home.join("mine"), "by-the-person\n");
        write(&home.join(".gitconfig"), "[core\n");
        write(
            &home.join(".config/git/config"),
            "[core]\n\texcludesFile = ~/mine\n",
        );
        let space = temp.path().join("space");
        own_repository(&space, &[("a.txt", "a\n")]);
        write(&space.join("by-the-person"), "x\n");
        write(&space.join("by-the-repository"), "x\n");
        write(&space.join("rules/its-own"), "by-the-repository\n");
        git(&space, &["add", "--", "rules"]);
        name_home_for(&space, &home);

        let both = "by-the-person\nby-the-repository";
        assert_eq!(new_files(&space), both, "a home config git cannot read");
        write(&home.join(".gitconfig"), "[user]\n\tname = Someone\n");
        assert_eq!(new_files(&space), "by-the-repository");

        for named in [
            "rules/its-own",
            &space.join("rules/its-own").display().to_string(),
        ] {
            git(&space, &["config", "core.excludesFile", named]);
            assert_eq!(new_files(&space), "by-the-person", "{named}");
        }
        git(&space, &["config", "core.excludesFile", "~/mine"]);
        assert_eq!(new_files(&space), "by-the-repository");
        make_a_pipe(&space.join("rules/pipe"));
        git(&space, &["config", "core.excludesFile", "rules/pipe"]);
        assert_eq!(new_files(&space), both, "a pipe");

        // The same person names a file by a path from the work tree.
        let relative = temp.path().join("relative");
        write(
            &relative.join(".gitconfig"),
            "[core]\n\texcludesFile = rules/its-own\n",
        );
        let other = temp.path().join("other");
        own_repository(&other, &[("rules/its-own", "by-the-repository\n")]);
        write(&other.join("by-the-repository"), "x\n");
        name_home_for(&other, &relative);
        assert_eq!(new_files(&other), "");
    }

    /// The runtime's git goes by the line endings plain git goes by: those the repository's config
    /// asks for, or the work tree's own, and the person's for a setting on which they say nothing.
    /// The person's do not count for an `.instafy/.git`, which stores the bytes of the files.
    #[test]
    fn the_runtimes_git_goes_by_the_line_endings_git_would_go_by() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let personal = "[core]\n\tautocrlf = input\n\teol = crlf\n";
        write(&home.join(".gitconfig"), personal);
        // What the git that `command` builds says of the two settings.
        let said = |command: &dyn Fn() -> Command| {
            ["core.autocrlf", "core.eol"].map(|key| {
                let answer = command().args(["config", "--get", key]).output().unwrap();
                String::from_utf8(answer.stdout).unwrap().trim().to_string()
            })
        };
        for (name, scope, settings, expected) in [
            ("nothing", "--local", &[][..], ["input", "crlf"]),
            (
                "one",
                "--local",
                &[("core.autocrlf", "true")],
                ["true", "crlf"],
            ),
            ("other", "--local", &[("core.eol", "lf")], ["input", "lf"]),
            (
                "work-trees-own",
                "--worktree",
                &[("core.autocrlf", "false"), ("core.eol", "native")],
                ["false", "native"],
            ),
        ] {
            let space = temp.path().join(name);
            own_repository(&space, &[]);
            git(&space, &["config", "extensions.worktreeConfig", "true"]);
            for (key, value) in settings {
                git(&space, &["config", scope, key, value]);
            }
            name_home_for(&space, &home);
            let repository = isolated_for_workspace(&space).unwrap();
            assert_eq!(said(&|| repository.command()), expected, "{name}");
            let plain = said(&|| persons_git(&space, &home));
            assert_eq!(plain, expected, "plain git, {name}");
        }

        let both = temp.path().join("both");
        instafy_space(&both, &[]);
        own_repository(&both, &[]);
        name_home_for(&both, &home);
        let instafy = isolated(&both.join(".instafy/.git"), &both).unwrap();
        assert_eq!(said(&|| instafy.command()), ["", ""]);
        let own = isolated_for_workspace(&both).unwrap();
        assert_eq!(said(&|| own.command()), ["input", "crlf"]);
    }

    /// Which paths have a filter is what plain git says of them: by the attributes files in the
    /// index, by the folder's own version of those that are named, by the repository's
    /// `info/attributes`, and by the file the person's config names, where the repository's config
    /// names none. Asking runs nothing. When git does not answer, every path counts, and in a
    /// space whose repository is its `.instafy/.git` none does.
    #[tokio::test]
    async fn the_paths_with_a_filter_are_those_git_gives_one() {
        let temp = tempfile::tempdir().unwrap();
        let planted = Planted::new(&temp.path().join("planted"));
        let names = [
            "home.x",
            "index.x",
            "info.x",
            "new.x",
            "none.x",
            "sub/deep.x",
            ":(top)a",
            "-z",
        ];
        let paths = names.map(str::to_string);
        let index = "index.x filter=planted\nnone.x -filter\n:(top)a filter\nhome.x text\n";
        let space = temp.path().join("space");
        let deep = ("sub/.gitattributes", "deep.x filter=planted\n");
        own_repository(&space, &[(".gitattributes", index), deep]);
        planted.define_in(&space.join(".git"));
        let info = "info.x filter=planted\n";
        write(&space.join(".git/info/attributes"), info);
        write(&space.join(".gitattributes"), "new.x filter=undefined\n");
        let home = temp.path().join("home");
        let personal = "home.x filter=planted\n";
        write(&home.join(".config/git/attributes"), personal);
        name_home_for(&space, &home);

        let filtered = async |folder: &Path, unsaved: &[&str]| {
            let unsaved: Vec<String> = unsaved.iter().map(|file| file.to_string()).collect();
            let found = paths_with_a_filter(folder, &paths, &unsaved).await;
            let mut found: Vec<String> = found.into_iter().collect();
            found.sort();
            found
        };
        assert_eq!(
            filtered(&space, &[]).await,
            ["home.x", "index.x", "info.x", "sub/deep.x"]
        );
        // The folder's version of the one file counts, and of no other.
        write(&space.join("sub/.gitattributes"), "* filter=planted\n");
        write(&space.join("sub/deep.x"), "x\n");
        assert_eq!(
            filtered(&space, &[".gitattributes", "not-there/.gitattributes"]).await,
            ["home.x", "index.x", "info.x", "new.x", "sub/deep.x"]
        );
        // A file that the system config names counts in place of the usual one.
        write(&home.join("by-the-system"), "new.x filter=planted\n");
        let system = "[core]\n\tattributesFile = ~/by-the-system\n";
        write(&home.join(SYSTEM_CONFIG), system);
        assert_eq!(
            filtered(&space, &[]).await,
            ["index.x", "info.x", "new.x", "sub/deep.x"]
        );
        // The repository's own file counts in place of the person's.
        write(&space.join("attributes"), "-z filter=planted\n");
        git(&space, &["config", "core.attributesFile", "attributes"]);
        assert_eq!(
            filtered(&space, &[]).await,
            ["-z", "index.x", "info.x", "sub/deep.x"]
        );

        write(&space.join(".git/config"), "[core\n");
        let mut every = paths.to_vec();
        every.sort();
        assert_eq!(filtered(&space, &[]).await, every);

        let hosted = temp.path().join("hosted");
        instafy_space(&hosted, &[(".gitattributes", index)]);
        assert_eq!(
            filtered(&hosted, &[".gitattributes"]).await,
            Vec::<String>::new()
        );
        assert_eq!(planted.ran(), Vec::<String>::new());
    }

    /// One test from each family of fixture helpers, and from the agent's own git they drive,
    /// that git once let write into, or read, the repository that started the run.
    const RUN_BY_GIT: &[&str] = &[
        "jobs::tests::routing_pre_observation_runs_safe_command",
        "jobs::workspace_change_detection::tests::fingerprints_dirty_embedded_edits_in_canonical_layout_without_touching_git_metadata",
        "jobs::learn::tests::runtime_pack_files_reach_a_canonical_checkout_with_history_and_stay_unsaved",
        "jobs::runtime_pack_files::tests::runtime_pack_files_are_excluded_in_a_plain_git_checkout",
        "jobs::stopped_turn::tests::a_turn_that_lost_its_lease_carries_what_it_changed",
        "jobs::tests::conditional_write_receipts_capture_real_and_resumed_edits_without_forcing_a_patch",
        "jobs::chat_attachments::tests::downloads_land_in_the_conversations_folder_and_are_ignored_by_git",
        "jobs::workspace_commit::tests::isolated_checkpoint_preserves_a_studio_save_after_the_scoped_commit",
        "jobs::space_pages::tests::a_held_pages_entry_goes_back_into_the_record",
        "agent::claude_code_tests::a_failed_turn_saves_nothing_and_reports_its_code",
        "claude_code::preflight::tests::a_seeded_space_passes",
    ];

    /// Run from `git rebase --exec` or a commit hook in a linked worktree, the tests get that
    /// worktree's GIT_DIR, an absolute path, and its GIT_INDEX_FILE. They must still build their
    /// fixtures in their own temp folders and leave that repository's config, refs, index and
    /// objects as they were.
    #[test]
    fn tests_run_by_git_leave_its_repository_alone() {
        let named = tempfile::tempdir().unwrap();
        let main = named.path().join("main");
        let linked = named.path().join("linked");
        std::fs::create_dir(&main).unwrap();
        let git = |dir: &Path, args: &[&str]| {
            let output = git_command()
                .current_dir(dir)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .args([
                    "-c",
                    "user.name=Named",
                    "-c",
                    "user.email=named@example.invalid",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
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
        let exclude = || std::fs::read_to_string(main.join(".git/info/exclude")).ok();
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
        let exclude_before = exclude();
        let before = state();

        let run = Command::new(std::env::current_exe().unwrap())
            .args(RUN_BY_GIT)
            .args(["--exact", "--test-threads=1"])
            .env("GIT_DIR", &git_dir)
            .env("GIT_INDEX_FILE", Path::new(&git_dir).join("index"))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let output = format!(
            "{}{}",
            String::from_utf8_lossy(&run.stdout),
            String::from_utf8_lossy(&run.stderr)
        );

        assert_eq!(
            config(),
            config_before,
            "a test changed the config of the repository GIT_DIR names"
        );
        assert_eq!(
            exclude(),
            exclude_before,
            "a test changed the info/exclude of the repository GIT_DIR names"
        );
        assert_eq!(
            state(),
            before,
            "a test changed the repository GIT_DIR names"
        );
        assert!(run.status.success(), "{output}");
        let all_passed = format!("test result: ok. {} passed;", RUN_BY_GIT.len());
        assert!(output.contains(&all_passed), "{output}");
    }
}
