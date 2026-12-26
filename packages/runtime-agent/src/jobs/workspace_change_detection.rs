use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::time::UNIX_EPOCH;

use origin_http_server::publish_policy::{RejectReason, unpublishable_reason};
use origin_http_server::untrusted_git::list_untrusted_worktree_status;
use serde::{Deserialize, Serialize};
use tracing::warn;

const FULL_FINGERPRINT_MAX_BYTES: u64 = 1024 * 1024;
const LARGE_FILE_SAMPLE_BYTES: usize = 64 * 1024;
const MAX_FINGERPRINT_FILES: usize = 4096;
const MAX_FINGERPRINT_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(10);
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
/// a new commit there is still listed, uncommitted edits inside it are not.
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
        let mut command = crate::git_env::isolated_for_workspace_async(workspace_dir)
            .await?
            .into_command();
        command
            .args(GIT_STATUS_ARGS)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .kill_on_drop(true);
        anyhow::Ok(command.output().await?)
    };
    let output = match tokio::time::timeout(GIT_STATUS_TIMEOUT, status).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            warn!(
                workspace_dir = %workspace_dir.display(),
                error = %format!("{error:#}"),
                "failed to run git status; workspace file-change detection is unavailable"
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

    if !output.status.success() {
        warn!(
            workspace_dir = %workspace_dir.display(),
            stderr = %String::from_utf8_lossy(&output.stderr).trim(),
            "git status failed; workspace file-change detection is unavailable"
        );
        return None;
    }

    let Some(mut statuses) = parse_porcelain_status(&output.stdout) else {
        warn!(
            workspace_dir = %workspace_dir.display(),
            "git status returned an invalid path; workspace file-change detection is unavailable"
        );
        return None;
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
        status.fingerprint = fingerprints.get(path).cloned().flatten();
    }

    Some(statuses)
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
        let relative = Path::new(&path);
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|component| matches!(component, std::path::Component::Normal(_)))
        {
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
        let status_repo = workspace_dir.join(&embedded_root);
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
        if inner_statuses.is_empty() {
            continue;
        }

        let prefix = format!("{embedded_root}/");
        statuses.retain(|path, _| path != &embedded_root && !path.starts_with(&prefix));
        for (path, code) in inner_statuses {
            statuses.insert(
                format!("{embedded_root}/{path}"),
                GitStatusEntry::new(code, None),
            );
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

fn hash_reader(file: &mut File, hash: &mut u64, max_bytes: usize) -> std::io::Result<()> {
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
        PLANTED_ATTRIBUTES, Planted, date, fixture_git, instafy_space, name_home_for,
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
