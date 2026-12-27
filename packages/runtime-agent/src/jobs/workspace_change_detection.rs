use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result, ensure};
use futures_util::future::BoxFuture;
use futures_util::{FutureExt, StreamExt, stream};
use origin_http_server::publish_policy::{RejectReason, unpublishable_reason};
use origin_http_server::untrusted_git::list_untrusted_worktree_status;
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::git_env::IsolatedGit;

const FULL_FINGERPRINT_MAX_BYTES: u64 = 1024 * 1024;
const LARGE_FILE_SAMPLE_BYTES: usize = 64 * 1024;
const MAX_FINGERPRINT_FILES: usize = 4096;
const MAX_FINGERPRINT_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(10);
/// How many submodules of one repository a status looks into at a time.
const SUBMODULES_AT_A_TIME: usize = 8;
const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct GitStatusEntry {
    pub(super) code: String,
    fingerprint: Option<String>,
}

impl GitStatusEntry {
    pub(super) fn new(code: impl Into<String>, fingerprint: Option<String>) -> Self {
        Self {
            code: code.into(),
            fingerprint,
        }
    }

    // Only for inferred dependency receipts. The full status, including
    // mtime, still matters to restoration and write guards.
    pub(super) fn same_dependency_contents(&self, before: &Self) -> bool {
        fn full_key(entry: &GitStatusEntry) -> Option<&str> {
            // file:<mtime>:<length>:<hash>. Large files use a partial sample.
            let file = entry.fingerprint.as_deref()?.strip_prefix("file:")?;
            let (_, key) = file.split_once(':')?;
            let (len, _) = key.split_once(':')?;
            (len.parse::<u64>().ok()? <= FULL_FINGERPRINT_MAX_BYTES).then_some(key)
        }
        self.code == before.code && full_key(self).is_some_and(|key| full_key(before) == Some(key))
    }

    // A changed sampling budget, including on resume, is not evidence that
    // this turn edited the file. Compare the detail common to both samples.
    // Keep exact equality for operations such as restoring read-only pages.
    pub(super) fn changed_for_receipt(&self, before: Option<&Self>) -> bool {
        let Some(before) = before else { return true };
        if self.code != before.code {
            return true;
        }
        let (Some(a), Some(b)) = (&self.fingerprint, &before.fingerprint) else {
            return self.fingerprint != before.fingerprint;
        };
        let mixed_match = |meta: &str, full: &str| {
            let Some(fields) = meta.strip_prefix("file-meta:") else {
                return false;
            };
            full.strip_prefix("file:")
                .and_then(|f| f.rsplit_once(':'))
                .is_some_and(|(metadata, _)| metadata == fields)
        };
        a != b && !mixed_match(a, b) && !mixed_match(b, a)
    }
}

/// What the status of a workspace's own repository is asked for: every path on a line of its own,
/// untracked files one by one, and no look inside a nested repository that the index lists as a
/// submodule. git starts a git of its own there otherwise, which reads that repository's settings;
/// a new commit there is still listed, and [`add_edited_submodules`] finds uncommitted edits.
const GIT_STATUS_ARGS: [&str; 6] = [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=all",
    "--ignore-submodules=dirty",
];

/// The status of the workspace's own repository ([`crate::git_env::isolated_for_workspace`]), by
/// path, or `None` when it cannot be read: a folder with no repository of its own, a repository
/// git cannot read, or a status that takes too long. The git that reads it runs no program the
/// repository's settings name, takes no lock and leaves the repository's index as it is.
pub(super) async fn collect_git_status_porcelain(
    workspace_dir: &Path,
) -> Option<HashMap<String, GitStatusEntry>> {
    let status = async {
        let repository = crate::git_env::isolated_for_workspace_async(workspace_dir).await?;
        let listed = git_output(&repository, &GIT_STATUS_ARGS).await?;
        let mut statuses =
            parse_porcelain_status(&listed).context("git status returned an invalid path")?;
        add_edited_submodules(&repository, workspace_dir, &mut statuses).await?;
        anyhow::Ok(statuses)
    };
    let mut statuses = match tokio::time::timeout(GIT_STATUS_TIMEOUT, status).await {
        Ok(Ok(statuses)) => statuses,
        Ok(Err(error)) => {
            warn!(
                workspace_dir = %workspace_dir.display(),
                error = %format!("{error:#}"),
                "git status failed; workspace file-change detection is unavailable"
            );
            return None;
        }
        Err(_) => {
            warn!(
                workspace_dir = %workspace_dir.display(),
                "git status timed out; workspace file-change detection is unavailable"
            );
            return None;
        }
    };
    expand_embedded_repo_statuses(workspace_dir, &mut statuses).await;

    let fingerprint_root = workspace_dir.to_path_buf();
    let mut fingerprint_paths = statuses
        .iter()
        .map(|(path, status)| (status.code == "??", path.clone()))
        .collect::<Vec<_>>();
    let fingerprints = tokio::task::spawn_blocking(move || {
        // Put untracked build output and dependency trees last so they
        // cannot displace an authored file from the bounded content sample.
        for (deferred, path) in &mut fingerprint_paths {
            *deferred = *deferred && unpublishable_reason(path) == Some(RejectReason::Excluded);
        }
        fingerprint_paths.sort_unstable();
        let mut budget = FingerprintBudget::default();
        fingerprint_paths
            .into_iter()
            .map(|(_, path)| {
                let fingerprint = workspace_path_fingerprint(&fingerprint_root, &path, &mut budget);
                (path, fingerprint)
            })
            .collect::<HashMap<_, _>>()
    })
    .await
    .unwrap_or_default();
    for (path, status) in &mut statuses {
        if status.fingerprint.is_none() {
            status.fingerprint = fingerprints.get(path).cloned().flatten();
        }
    }

    Some(statuses)
}

/// What a git command prints in `repository`, where it takes no lock. One that fails is an error.
async fn git_output(repository: &IsolatedGit, args: &[&str]) -> Result<Vec<u8>> {
    let output = tokio::process::Command::from(repository.command())
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .kill_on_drop(true)
        .output()
        .await?;
    ensure!(
        output.status.success(),
        "git {} failed: {}",
        args[0],
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

/// Lists in `statuses`, the status of the `repository` in `folder`, the submodules that hold
/// uncommitted edits, each as one changed path, as plain git lists it. The path's fingerprint is
/// that of the edits ([`submodule_edits`]), so a further one shows, and so does a commit of one.
async fn add_edited_submodules(
    repository: &IsolatedGit,
    folder: &Path,
    statuses: &mut HashMap<String, GitStatusEntry>,
) -> Result<()> {
    let index = git_output(repository, &["ls-files", "-v", "--stage", "-z"]).await?;
    let looks: Vec<_> = submodules_in(&index)
        .filter(|path| {
            // One that is gone, or that something else took the place of, holds none.
            statuses
                .get(*path)
                .is_none_or(|entry| entry.code.ends_with([' ', 'M']))
        })
        .map(|path| {
            let (path, edits) = (path.to_string(), submodule_edits(folder.join(path)));
            async move { Some((path, edits.await?)) }
        })
        .collect();
    let edited: Vec<Option<(String, String)>> = stream::iter(looks)
        .buffer_unordered(SUBMODULES_AT_A_TIME)
        .collect()
        .await;
    for (path, edits) in edited.into_iter().flatten() {
        let entry = statuses
            .entry(path)
            .or_insert_with(|| GitStatusEntry::new("  ", None));
        entry.code.replace_range(1.., "M");
        entry.fingerprint = Some(edits);
    }
    Ok(())
}

/// The paths of the submodules in what `git ls-files -v --stage -z` prints that can hold edits a
/// status does not list yet: not one in a conflict, which is listed as that, and not one that `git
/// update-index` was told to take for unchanged or to leave out of the work tree.
fn submodules_in(index: &[u8]) -> impl Iterator<Item = &str> {
    index
        .split(|byte| *byte == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok()?.split_once('\t'))
        .filter(|(entry, _)| entry.starts_with("H 160000 "))
        .map(|(_, path)| path)
        .filter(|path| is_plain_relative_path(Path::new(path)))
}

/// A fingerprint of the uncommitted edits of the submodule in `folder`: its changed, deleted and
/// new files, each with its time and size, the edits of its own submodules, and the commit they
/// are made on. `None` when it holds none. It is read like the workspace's repository, so nothing
/// its settings name runs. One that is not checked out, or that can't be read, counts as holding
/// none.
fn submodule_edits(folder: PathBuf) -> BoxFuture<'static, Option<String>> {
    async move {
        let git_dir = folder.join(".git");
        if !git_dir.exists() {
            return None;
        }
        let look = async {
            let repository = crate::git_env::isolated_async(&git_dir, &folder).await?;
            let args = [
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=all",
                "--ignore-submodules=dirty",
            ];
            let listed = git_output(&repository, &args).await?;
            let listed = String::from_utf8_lossy(&listed).into_owned();
            // Each entry by itself. A name that a status takes for no path is an edit all the same:
            // `listed` has it.
            let entries = listed.split('\0');
            let mut statuses: HashMap<_, _> = entries
                .filter_map(|entry| parse_porcelain_status(entry.as_bytes()))
                .flatten()
                .collect();
            add_edited_submodules(&repository, &folder, &mut statuses).await?;
            if listed.is_empty() && statuses.is_empty() {
                return Ok(None);
            }
            // One with no commit yet has none to name.
            let commit = git_output(&repository, &["rev-parse", "HEAD"]).await;
            let commit = String::from_utf8_lossy(&commit.unwrap_or_default()).into_owned();
            anyhow::Ok(Some((vec![listed, commit], statuses)))
        };
        let (mut edits, statuses) = look
            .await
            .inspect_err(|error| {
                warn!(
                    submodule = %folder.display(),
                    error = %format!("{error:#}"),
                    "a submodule could not be read; edits inside it are not listed"
                );
            })
            .ok()??;
        let fingerprint = tokio::task::spawn_blocking(move || {
            // Of a file its time and size, and nothing of what it holds.
            let mut reads_none = FingerprintBudget {
                files_remaining: 0,
                bytes_remaining: 0,
            };
            edits.extend(statuses.into_iter().map(|(path, entry)| {
                let found = entry
                    .fingerprint
                    .or_else(|| workspace_path_fingerprint(&folder, &path, &mut reads_none))
                    // The time of a folder is also that of a file git ignores in it.
                    .filter(|found| !found.starts_with("other:"));
                format!("{} {path} {found:?}\0", entry.code)
            }));
            edits.sort_unstable();
            let edits = edits.concat();
            let mut hash = FNV_OFFSET_BASIS;
            hash_reader(&mut edits.as_bytes(), &mut hash, edits.len()).ok()?;
            Some(format!("submodule:{hash:016x}"))
        });
        fingerprint.await.ok()?
    }
    .boxed()
}

fn is_plain_relative_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
}

fn parse_porcelain_status(raw: &[u8]) -> Option<HashMap<String, GitStatusEntry>> {
    let mut statuses = HashMap::new();
    for record in raw
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        if record.len() < 4 || record[2] != b' ' {
            return None;
        }
        let status = std::str::from_utf8(&record[..2]).ok()?;
        let path = std::str::from_utf8(&record[3..]).ok()?.replace('\\', "/");
        if !is_plain_relative_path(Path::new(&path)) {
            return None;
        }
        if path == ".git" || path.starts_with(".git/") {
            continue;
        }
        statuses.insert(path, GitStatusEntry::new(status, None));
    }
    Some(statuses)
}

async fn expand_embedded_repo_statuses(
    workspace_dir: &Path,
    statuses: &mut HashMap<String, GitStatusEntry>,
) {
    let mut embedded_roots = statuses
        .keys()
        .filter_map(|path| find_embedded_repo_root(workspace_dir, path))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    embedded_roots.sort();

    for embedded_root in embedded_roots {
        let status_workspace = workspace_dir.to_path_buf();
        let embedded_dir = workspace_dir.join(&embedded_root);
        let status_repo = embedded_dir.clone();
        let inner_statuses = match tokio::task::spawn_blocking(move || {
            list_untrusted_worktree_status(&status_workspace, &status_repo)
        })
        .await
        {
            Ok(Ok(statuses)) => statuses,
            Ok(Err(error)) => {
                warn!(
                    embedded_repo_root = %embedded_root,
                    %error,
                    "isolated embedded git status failed during workspace change detection"
                );
                continue;
            }
            Err(error) => {
                warn!(
                    embedded_repo_root = %embedded_root,
                    %error,
                    "embedded git status task failed during workspace change detection"
                );
                continue;
            }
        };
        let mut inner_statuses: HashMap<String, GitStatusEntry> = inner_statuses
            .into_iter()
            .map(|(path, code)| (path, GitStatusEntry::new(code, None)))
            .collect();
        let submodules = async {
            // Most hold none, and a folder of many clones is asked for each at every status.
            if !embedded_dir.join(".gitmodules").exists() {
                return Ok(());
            }
            let git_dir = embedded_dir.join(".git");
            let repository = crate::git_env::isolated_async(&git_dir, &embedded_dir).await?;
            add_edited_submodules(&repository, &embedded_dir, &mut inner_statuses).await
        };
        let looked = tokio::time::timeout(GIT_STATUS_TIMEOUT, submodules).await;
        if let Err(error) = looked.unwrap_or_else(|elapsed| Err(elapsed.into())) {
            warn!(
                embedded_repo_root = %embedded_root,
                error = %format!("{error:#}"),
                "the submodules of an embedded repository could not be read; edits inside them are not listed"
            );
        }
        if inner_statuses.is_empty() {
            continue;
        }

        let prefix = format!("{embedded_root}/");
        statuses.retain(|path, _| path != &embedded_root && !path.starts_with(&prefix));
        for (path, entry) in inner_statuses {
            statuses.insert(format!("{embedded_root}/{path}"), entry);
        }
    }
}

fn find_embedded_repo_root(workspace_dir: &Path, path: &str) -> Option<String> {
    let canonical_git_dir = workspace_dir.join(".instafy").join(".git");
    let mut cursor = PathBuf::from(path.trim().trim_matches('/'));

    loop {
        if cursor.as_os_str().is_empty() {
            return None;
        }
        let candidate = workspace_dir.join(&cursor).join(".git");
        if candidate.exists() && candidate != canonical_git_dir {
            return Some(cursor.to_string_lossy().replace('\\', "/"));
        }
        if !cursor.pop() {
            return None;
        }
    }
}

#[derive(Debug)]
struct FingerprintBudget {
    files_remaining: usize,
    bytes_remaining: u64,
}

impl Default for FingerprintBudget {
    fn default() -> Self {
        Self {
            files_remaining: MAX_FINGERPRINT_FILES,
            bytes_remaining: MAX_FINGERPRINT_TOTAL_BYTES,
        }
    }
}

impl FingerprintBudget {
    fn reserve(&mut self, requested_bytes: u64) -> bool {
        if self.files_remaining == 0 || requested_bytes > self.bytes_remaining {
            return false;
        }
        self.files_remaining -= 1;
        self.bytes_remaining -= requested_bytes;
        true
    }
}

fn workspace_path_fingerprint(
    workspace_dir: &Path,
    relative_path: &str,
    budget: &mut FingerprintBudget,
) -> Option<String> {
    let path = workspace_dir.join(relative_path);
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_nanos())
        .unwrap_or_default();

    if metadata.file_type().is_symlink() {
        let target = std::fs::read_link(&path).ok()?;
        return Some(format!("link:{modified_nanos}:{}", target.display()));
    }
    if !metadata.is_file() {
        return Some(format!("other:{modified_nanos}:{}", metadata.len()));
    }

    let requested_bytes = if metadata.len() <= FULL_FINGERPRINT_MAX_BYTES {
        metadata.len()
    } else {
        (LARGE_FILE_SAMPLE_BYTES * 2) as u64
    };
    if !budget.reserve(requested_bytes) {
        return Some(format!("file-meta:{modified_nanos}:{}", metadata.len()));
    }

    let mut file = File::open(path).ok()?;
    let mut hash = FNV_OFFSET_BASIS;
    if metadata.len() <= FULL_FINGERPRINT_MAX_BYTES {
        hash_reader(&mut file, &mut hash, metadata.len() as usize).ok()?;
    } else {
        hash_reader(&mut file, &mut hash, LARGE_FILE_SAMPLE_BYTES).ok()?;
        file.seek(SeekFrom::End(-(LARGE_FILE_SAMPLE_BYTES as i64)))
            .ok()?;
        hash_reader(&mut file, &mut hash, LARGE_FILE_SAMPLE_BYTES).ok()?;
    }

    Some(format!(
        "file:{modified_nanos}:{}:{hash:016x}",
        metadata.len()
    ))
}

fn hash_reader(file: &mut impl Read, hash: &mut u64, max_bytes: usize) -> std::io::Result<()> {
    let mut remaining = max_bytes;
    let mut buffer = [0_u8; 16 * 1024];
    while remaining > 0 {
        let chunk_len = remaining.min(buffer.len());
        let read = file.read(&mut buffer[..chunk_len])?;
        if read == 0 {
            break;
        }
        for byte in &buffer[..read] {
            *hash ^= u64::from(*byte);
            *hash = hash.wrapping_mul(FNV_PRIME);
        }
        remaining -= read;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use anyhow::{Context, Result, ensure};

    use super::*;
    use crate::git_env::test_support::{
        PLANTED_ATTRIBUTES, Planted, date, fixture_git, git, instafy_space, name_home_for,
        own_repository, plain_instafy_git, rewrite_for_a_second_look, write,
    };

    fn run_git(repo: &Path, args: &[&str]) -> Result<()> {
        let output = crate::git_env::git_command()
            .args(args)
            .current_dir(repo)
            .output()?;
        ensure!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }

    fn init_repo(repo: &Path) -> Result<()> {
        std::fs::create_dir_all(repo)?;
        run_git(repo, &["init", "-b", "main"])?;
        run_git(repo, &["config", "user.name", "Instafy Test"])?;
        run_git(repo, &["config", "user.email", "test@instafy.dev"])?;
        Ok(())
    }

    #[test]
    fn only_a_full_dependency_fingerprint_can_ignore_a_new_timestamp() {
        let entry = |key| GitStatusEntry::new("??", Some(String::from(key)));
        let file = entry("file:100:42:aa");
        assert!(file.same_dependency_contents(&entry("file:101:42:aa")));
        for other in [
            entry("file:100:42:bb"),
            entry("file:101:43:aa"),
            entry("file-meta:101:42"),
            entry("link:101:42:aa"),
            GitStatusEntry::new("??", None),
            GitStatusEntry::new(" M", Some("file:101:42:aa".into())),
        ] {
            assert!(!file.same_dependency_contents(&other));
        }
        assert!(
            !entry("file:100:1048577:aa").same_dependency_contents(&entry("file:101:1048577:aa"))
        );
    }

    #[test]
    fn a_resumed_turn_compares_the_available_file_metadata() {
        let meta = GitStatusEntry::new("??", Some("file-meta:100:42".into()));
        let full = GitStatusEntry::new("??", Some("file:100:42:aa".into()));
        assert!(!full.changed_for_receipt(Some(&meta)));
        assert!(!meta.changed_for_receipt(Some(&full)));
        assert!(full.changed_for_receipt(None));
        for other in [
            GitStatusEntry::new(" M", Some("file-meta:100:42".into())),
            GitStatusEntry::new("??", Some("file-meta:101:42".into())),
            GitStatusEntry::new("??", Some("file-meta:100:43".into())),
            GitStatusEntry::new("??", Some("file:100:42:bb".into())),
            GitStatusEntry::new("??", Some("link:100:42".into())),
        ] {
            assert!(full.changed_for_receipt(Some(&other)));
        }
    }

    #[tokio::test]
    async fn dependency_install_preserves_dirty_file_fingerprints() -> Result<()> {
        use super::super::{collect_git_status_porcelain as snapshot, git_status_delta_paths};

        let temp = tempfile::tempdir()?;
        let workspace = temp.path();
        init_repo(workspace)?;
        run_git(
            workspace,
            &["config", "core.excludesFile", ".git/info/exclude"],
        )?;
        let dependencies = workspace.join("node_modules");
        std::fs::create_dir_all(&dependencies)?;
        let tracked = "node_modules/z-tracked.txt";
        std::fs::write(workspace.join(tracked), "base\n")?;
        run_git(workspace, &["add", "-f", tracked])?;
        std::fs::write(workspace.join("z-untouched.md"), "unrelated\n")?;

        // Both edits keep their Git status, length and mtime. Only the content hash changes.
        let rewrite = |text: &str| -> Result<()> {
            for name in [tracked, "z-notes.md"] {
                let path = workspace.join(name);
                std::fs::write(&path, text)?;
                File::options()
                    .write(true)
                    .open(path)?
                    .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))?;
            }
            Ok(())
        };
        rewrite("alpha\n")?;
        let before = snapshot(workspace).await.context("before install")?;
        for i in 0..MAX_FINGERPRINT_FILES {
            std::fs::write(dependencies.join(format!("{i}.js")), "x")?;
        }
        let installed = snapshot(workspace).await.context("after install")?;
        assert_eq!(installed.len(), before.len() + MAX_FINGERPRINT_FILES);
        assert_eq!(before["z-untouched.md"], installed["z-untouched.md"]);

        // One new file costs one dependency its hash. The dependency
        // is still on disk, unmodified, and should not count as an edit.
        std::fs::write(workspace.join("z-new.md"), "new\n")?;
        let added = snapshot(workspace).await.context("after addition")?;
        let files =
            super::super::infer_codex_files_from_git_status_delta(workspace, &installed, &added);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].workspace_path, "z-new.md");

        rewrite("bravo\n")?;
        let edited = snapshot(workspace).await.context("after edits")?;
        assert_eq!(
            git_status_delta_paths(&added, &edited),
            [tracked, "z-notes.md"]
        );
        Ok(())
    }

    #[tokio::test]
    async fn fingerprints_dirty_embedded_edits_in_canonical_layout_without_touching_git_metadata()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path();
        init_repo(workspace)?;
        std::fs::write(workspace.join("README.md"), "outer\n")?;
        run_git(workspace, &["add", "README.md"])?;
        run_git(workspace, &["commit", "-m", "outer"])?;

        let canonical_git_dir = workspace.join(".instafy").join(".git");
        std::fs::create_dir_all(canonical_git_dir.parent().context("canonical parent")?)?;
        std::fs::rename(workspace.join(".git"), &canonical_git_dir)?;

        let nested = workspace.join("nested");
        init_repo(&nested)?;
        std::fs::write(nested.join("tracked.txt"), "clean\n")?;
        run_git(&nested, &["add", "tracked.txt"])?;
        run_git(&nested, &["commit", "-m", "nested"])?;
        std::fs::write(nested.join("tracked.txt"), "alpha\n")?;
        std::fs::write(nested.join("notes.md"), "alpha\n")?;
        let nested_git_config_before = std::fs::read(nested.join(".git/config"))?;

        let before = collect_git_status_porcelain(workspace)
            .await
            .context("missing before status")?;
        std::fs::write(nested.join("notes.md"), "bravo\n")?;
        std::fs::write(nested.join("tracked.txt"), "bravo\n")?;
        let after = collect_git_status_porcelain(workspace)
            .await
            .context("missing after status")?;

        ensure!(before.contains_key("nested/notes.md"));
        ensure!(after.contains_key("nested/notes.md"));
        ensure!(before.get("nested/notes.md") != after.get("nested/notes.md"));
        ensure!(before.get("nested/tracked.txt") != after.get("nested/tracked.txt"));
        ensure!(!after.contains_key("nested"));
        ensure!(nested.join(".git/config").is_file());
        ensure!(std::fs::read(nested.join(".git/config"))? == nested_git_config_before);
        Ok(())
    }

    #[tokio::test]
    async fn fingerprints_repeated_edits_with_the_same_git_status_code() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path();
        init_repo(workspace)?;
        std::fs::write(workspace.join("tracked.txt"), "clean\n")?;
        run_git(workspace, &["add", "tracked.txt"])?;
        run_git(workspace, &["commit", "-m", "baseline"])?;
        std::fs::write(workspace.join("tracked.txt"), "alpha\n")?;

        let before = collect_git_status_porcelain(workspace)
            .await
            .context("missing before status")?;
        std::fs::write(workspace.join("tracked.txt"), "bravo\n")?;
        let after = collect_git_status_porcelain(workspace)
            .await
            .context("missing after status")?;

        ensure!(before.get("tracked.txt") != after.get("tracked.txt"));
        Ok(())
    }

    /// The status as the runtime read it before: plain git with only the file monitor off, on
    /// `.instafy/.git` where that is the folder's repository. `home` is the home folder whose
    /// config it reads, if any.
    fn status_as_before(folder: &Path, instafy: bool, home: Option<&Path>) -> Vec<u8> {
        let mut command = if instafy {
            plain_instafy_git(folder)
        } else {
            fixture_git(folder)
        };
        if let Some(home) = home {
            command.env("HOME", home).env_remove("GIT_CONFIG_GLOBAL");
        }
        let output = command
            .args(["-c", "core.fsmonitor=false"])
            .args(&GIT_STATUS_ARGS[..5])
            .env("GIT_OPTIONAL_LOCKS", "0")
            .output()
            .expect("git starts");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    /// Each path of a status with its two letters.
    fn codes(status: &HashMap<String, GitStatusEntry>) -> BTreeMap<&str, &str> {
        status
            .iter()
            .map(|(path, entry)| (path.as_str(), entry.code.as_str()))
            .collect()
    }

    /// A turn can write the repository's config and its `info/attributes`, and any save can
    /// write a `.gitattributes`: a filter and a file monitor planted there do not run when the
    /// runtime reads the folder's status, whether the repository is the folder's `.instafy/.git`
    /// or its own `.git`, and the status is the one plain git gives of the same folder with
    /// nothing planted. It leaves the repository's index as it is, also where a file nobody
    /// changed has another time. Read as before, the same folder runs the planted filter.
    #[tokio::test]
    async fn a_status_runs_no_program_the_repositorys_settings_name() -> Result<()> {
        for instafy in [true, false] {
            for named_in_the_folder in [true, false] {
                let temp = tempfile::tempdir()?;
                let planted = Planted::new(&temp.path().join("planted"));
                let build = |name: &str| {
                    let folder = temp.path().join(name);
                    let files = [
                        ("a.txt", "alpha\n"),
                        ("b.txt", "beta\n"),
                        ("sub/c.txt", "gamma\n"),
                    ];
                    if instafy {
                        instafy_space(&folder, &files);
                    } else {
                        own_repository(&folder, &files);
                    }
                    if named_in_the_folder {
                        write(&folder.join(".gitattributes"), PLANTED_ATTRIBUTES);
                    }
                    // What a turn leaves: a tracked file git has to read again to know whether
                    // it changed, a deleted one, a new one and the runtime's own log.
                    rewrite_for_a_second_look(&folder.join("a.txt"), "ALPHA\n");
                    date(&folder.join("sub/c.txt"), 1_000_000_000);
                    std::fs::remove_file(folder.join("b.txt")).unwrap();
                    write(&folder.join("new.txt"), "new\n");
                    write(&folder.join(".instafy/agent/logs/run.txt"), "a line\n");
                    folder
                };
                let (space, twin) = (build("space"), build("twin"));
                let git_dir = if instafy {
                    space.join(".instafy").join(".git")
                } else {
                    space.join(".git")
                };
                planted.define_in(&git_dir);
                if !named_in_the_folder {
                    write(&git_dir.join("info/attributes"), PLANTED_ATTRIBUTES);
                }
                let what =
                    format!("instafy: {instafy}, named in the folder: {named_in_the_folder}");

                status_as_before(&space, instafy, None);
                ensure!(
                    planted.ran().contains(&"clean".to_string()),
                    "{what}: read as before, the planted filter runs: {:?}",
                    planted.ran()
                );
                planted.forget();

                let index = std::fs::read(git_dir.join("index"))?;
                let status = collect_git_status_porcelain(&space)
                    .await
                    .context("the status")?;
                ensure!(planted.ran().is_empty(), "{what}: ran {:?}", planted.ran());
                ensure!(std::fs::read(git_dir.join("index"))? == index, "{what}");
                let plain = parse_porcelain_status(&status_as_before(&twin, instafy, None))
                    .context("the twin's status")?;
                ensure!(
                    codes(&status) == codes(&plain),
                    "{what}: {:?} is not {:?}",
                    codes(&status),
                    codes(&plain)
                );
                ensure!(codes(&status).get("a.txt") == Some(&" M"), "{what}");
                ensure!(codes(&status).get("b.txt") == Some(&" D"), "{what}");
                ensure!(codes(&status).get("new.txt") == Some(&"??"), "{what}");
                ensure!(
                    codes(&status).get(".instafy/agent/logs/run.txt") == Some(&"??"),
                    "{what}"
                );
            }
        }
        Ok(())
    }

    /// Of a person's home config the status of an `.instafy/.git` reads their ignore file, as a
    /// list of patterns, and nothing else: a file they told git never to list stays out of a
    /// turn's changes, and a filter their config defines does not run, though an attribute names
    /// it. Read as before, with that home folder, the same status runs the filter.
    #[tokio::test]
    async fn a_status_reads_the_persons_ignore_file_and_nothing_else_of_their_home_config()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let planted = Planted::new(&temp.path().join("planted"));
        let home = temp.path().join("home");
        write(&home.join(".gitignore_global"), ".DS_Store\n.idea/\n");
        write(
            &home.join(".gitconfig"),
            format!(
                "[core]\n\texcludesFile = ~/.gitignore_global\n[filter \"planted\"]\n\tclean = \"{}\"\n",
                planted.command("clean")
            ),
        );
        write(&home.join(".config/git/attributes"), PLANTED_ATTRIBUTES);
        let space = temp.path().join("space");
        instafy_space(&space, &[("a.txt", "alpha\n")]);
        rewrite_for_a_second_look(&space.join("a.txt"), "ALPHA\n");
        write(&space.join(".DS_Store"), "finder\n");
        write(&space.join(".idea/workspace.xml"), "<project/>\n");
        write(&space.join("new.txt"), "new\n");

        // Without their ignore file, what they never want listed is a change of every turn.
        let unnamed = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        ensure!(unnamed.contains_key(".DS_Store"), "{:?}", codes(&unnamed));

        name_home_for(&space, &home);
        let status = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        ensure!(
            codes(&status) == BTreeMap::from([("a.txt", " M"), ("new.txt", "??")]),
            "{:?}",
            codes(&status)
        );
        ensure!(planted.ran().is_empty(), "ran {:?}", planted.ran());

        let before = parse_porcelain_status(&status_as_before(&space, true, Some(&home)))
            .context("the status as before")?;
        ensure!(codes(&before) == codes(&status), "{:?}", codes(&before));
        ensure!(
            planted.ran().contains(&"clean".to_string()),
            "read as before, the filter of the home config runs: {:?}",
            planted.ran()
        );
        Ok(())
    }

    /// Lists the repository at `path` as a submodule of the one of `of`, and returns where its git
    /// folder is: in it, or (`elsewhere`) in the one of `of`, as `git submodule add` leaves it.
    fn list_submodule(of: &Path, path: &str, elsewhere: bool) -> PathBuf {
        let mut git_dir = of.join(path).join(".git");
        if elsewhere {
            git_dir = of.join(".git").join(format!("of-{path}"));
            let moved = git_dir.to_str().unwrap();
            git(&of.join(path), &["init", "-q", "--separate-git-dir", moved]);
        }
        git(of, &["add", "--", path]);
        git(of, &["commit", "-q", "-m", "a submodule"]);
        git_dir
    }

    /// Edits inside a submodule are changes of the folder, as plain git has them: the submodule is
    /// one changed path, also for an edit in a submodule of its own, and it is listed by its files
    /// where its git folder is the `.git` in it, as an embedded repository is. No program that the
    /// submodules' settings name runs for that; read as before, they ran. A submodule whose git
    /// folder is gone takes nothing from the rest of the status.
    #[tokio::test]
    async fn a_status_lists_the_edits_inside_submodules_and_runs_nothing_they_name() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let space = temp.path().join("space");
        for folder in [
            "",
            "elsewhere",
            "elsewhere/deep",
            "inside",
            "staged",
            "clone",
            "clone/deep",
        ] {
            own_repository(&space.join(folder), &[("in.txt", "inner\n")]);
        }
        // A repository that no index lists is looked at for submodules where it names any.
        let clone = space.join("clone");
        write(&clone.join(".gitmodules"), "[submodule \"deep\"]\n");
        git(&clone, &["add", "--", ".gitmodules"]);
        let git_dirs = [
            list_submodule(&space.join("elsewhere"), "deep", false),
            list_submodule(&clone, "deep", false),
            list_submodule(&space, "inside", false),
            list_submodule(&space, "elsewhere", true),
            list_submodule(&space, "staged", true),
        ];
        git(&space, &["reset", "-q", "--soft", "HEAD~1"]);
        let planted = Planted::new(&temp.path().join("planted"));
        for git_dir in &git_dirs {
            planted.define_in(git_dir);
            write(&git_dir.join("info/attributes"), PLANTED_ATTRIBUTES);
        }

        let unedited = BTreeMap::from([("clone/", "??"), ("staged", "A ")]);
        let status = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        ensure!(codes(&status) == unedited, "{:?}", codes(&status));
        for (edited, listed, code) in [
            ("elsewhere/in.txt", "elsewhere", " M"),
            ("elsewhere/new.txt", "elsewhere", " M"),
            ("elsewhere/deep/in.txt", "elsewhere", " M"),
            ("staged/in.txt", "staged", "AM"),
            ("inside/in.txt", "inside/in.txt", " M"),
            ("inside/new.txt", "inside/new.txt", "??"),
            ("clone/deep/in.txt", "clone/deep", " M"),
        ] {
            let file = space.join(edited);
            let new = !file.exists();
            if new {
                write(&file, "new\n");
            } else {
                rewrite_for_a_second_look(&file, "INNER\n");
            }
            planted.forget();
            let status = collect_git_status_porcelain(&space)
                .await
                .context("the status")?;
            ensure!(
                planted.ran().is_empty(),
                "{edited}: ran {:?}",
                planted.ran()
            );
            let mut expected = unedited.clone();
            if listed.starts_with("clone/") {
                expected.remove("clone/");
            }
            expected.insert(listed, code);
            ensure!(codes(&status) == expected, "{edited}: {:?}", codes(&status));

            let (top, _) = edited.split_once('/').unwrap();
            let (folder, path) = match top {
                "clone" => (space.join(top), "deep"),
                _ => (space.clone(), top),
            };
            let plain = parse_porcelain_status(&status_as_before(&folder, false, None))
                .context("the status as before")?;
            let as_before = if top == "staged" { "AM" } else { " M" };
            ensure!(
                codes(&plain).get(path) == Some(&as_before),
                "{edited}: {:?}",
                codes(&plain)
            );
            ensure!(
                new || planted.ran().contains(&"clean".to_string()),
                "{edited}: read as before, the planted filter runs: {:?}",
                planted.ran()
            );
            if new {
                std::fs::remove_file(&file)?;
            } else {
                rewrite_for_a_second_look(&file, "inner\n");
            }
        }

        // A file renamed and staged, and a name that a status takes for no path.
        let renamed = |folder: &str, from: &str, to: &str| {
            git(&space.join(folder), &["mv", from, to]);
            planted.forget();
        };
        for (folder, listed) in [
            ("elsewhere", vec![("elsewhere", " M")]),
            ("elsewhere/deep", vec![("elsewhere", " M")]),
            (
                "inside",
                vec![("inside/in.txt", "D "), ("inside/moved.txt", "A ")],
            ),
        ] {
            renamed(folder, "in.txt", "moved.txt");
            let status = collect_git_status_porcelain(&space)
                .await
                .context("the status")?;
            let mut expected = unedited.clone();
            expected.extend(listed);
            ensure!(codes(&status) == expected, "{folder}: {:?}", codes(&status));
            ensure!(
                planted.ran().is_empty(),
                "{folder}: ran {:?}",
                planted.ran()
            );
            renamed(folder, "moved.txt", "in.txt");
        }
        let odd = space.join("elsewhere").join("\\odd.txt");
        write(&odd, "new\n");
        let status = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        ensure!(codes(&status).get("elsewhere") == Some(&" M"));
        std::fs::remove_file(odd)?;

        // One whose git folder is gone, and one that is to be taken for unchanged.
        write(&space.join("elsewhere/new.txt"), "new\n");
        write(&space.join("inside/new.txt"), "new\n");
        std::fs::rename(&git_dirs[3], temp.path().join("gone"))?;
        let status = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        let mut expected = unedited.clone();
        expected.insert("inside/new.txt", "??");
        ensure!(codes(&status) == expected, "{:?}", codes(&status));
        git(&space, &["update-index", "--assume-unchanged", "inside"]);
        let status = collect_git_status_porcelain(&space)
            .await
            .context("the status")?;
        ensure!(codes(&status) == unedited, "{:?}", codes(&status));
        Ok(())
    }

    /// A submodule that is one changed path already, as here for a new folder, is the same path
    /// after a further edit. Its fingerprint tells the two apart, also for a file edited before,
    /// for an edit in a submodule of its own and for one that is committed there. It is the same
    /// where nothing changed, or only what a status leaves out.
    #[tokio::test]
    async fn a_further_edit_in_a_listed_submodule_shows() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let space = temp.path().join("space");
        for folder in ["", "lib", "lib/deep"] {
            own_repository(&space.join(folder), &[("in.txt", "inner\n")]);
        }
        list_submodule(&space.join("lib"), "deep", false);
        list_submodule(&space, "lib", true);
        write(&space.join("lib/new/in.txt"), "new\n");

        let listed = || async {
            let status = collect_git_status_porcelain(&space).await;
            let status = status.context("the status")?;
            ensure!(codes(&status) == BTreeMap::from([("lib", " M")]));
            anyhow::Ok(status)
        };
        let mut before = listed().await?;
        for (edited, text) in [
            ("lib/in.txt", "edited\n"),
            ("lib/in.txt", "edited more\n"),
            ("lib/new/in.txt", "edited\n"),
            // A name that a status takes for no path, and then a further edit beside it.
            ("lib/\\odd.txt", "new\n"),
            ("lib/in.txt", "edited once more\n"),
            ("lib/deep/in.txt", "edited\n"),
            ("lib/deep/in.txt", "edited more\n"),
            ("lib/deep/new.txt", "new\n"),
        ] {
            // A file that comes and goes in the new folder.
            write(&space.join("lib/new/lock"), "");
            std::fs::remove_file(space.join("lib/new/lock"))?;
            let unchanged = listed().await?;
            ensure!(unchanged == before, "{edited}: {unchanged:?} {before:?}");
            write(&space.join(edited), text);
            let after = listed().await?;
            ensure!(after != before, "{edited}: {after:?}");
            before = after;
        }

        let commit = || {
            let lib = space.join("lib");
            git(&lib, &["commit", "-q", "-m", "an edit", "--", "in.txt"]);
        };
        commit();
        before = listed().await?;
        write(&space.join("lib/in.txt"), "edited again\n");
        commit();
        let after = listed().await?;
        ensure!(after != before, "a commit: {after:?}");
        Ok(())
    }

    #[test]
    fn only_the_submodules_a_status_looks_into_are_taken_from_an_index() {
        let index = [
            "H 100644 aa 0\ta.txt",
            "H 160000 bb 0\tvendor/lib",
            "M 160000 cc 1\tin a conflict",
            "h 160000 dd 0\tassumed unchanged",
            "S 160000 ee 0\tskipped",
            "H 160000 ff 0\t../outside",
            "H 160000 99 0\twith\ta tab",
            "",
        ];
        assert_eq!(
            submodules_in(index.join("\0").as_bytes()).collect::<Vec<_>>(),
            ["vendor/lib", "with\ta tab"]
        );
    }

    #[test]
    fn fingerprint_budget_falls_back_to_metadata_without_exceeding_limits() -> Result<()> {
        let temp = tempfile::tempdir()?;
        std::fs::write(temp.path().join("tracked.txt"), "content\n")?;
        let mut budget = FingerprintBudget {
            files_remaining: 0,
            bytes_remaining: 0,
        };

        let fingerprint = workspace_path_fingerprint(temp.path(), "tracked.txt", &mut budget)
            .context("missing metadata fingerprint")?;

        ensure!(fingerprint.starts_with("file-meta:"));
        ensure!(budget.files_remaining == 0);
        ensure!(budget.bytes_remaining == 0);
        Ok(())
    }
}
