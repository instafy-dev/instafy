//! Only automatic creation and authenticated deletion enter this path.
//! Existing repositories need no lock, even when they have no commits.
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};

use super::{init_bare_repo, seed_initial_commit};
use crate::config::GitShardConfig;

/// The optional external location keeps transient files outside repository
/// backups. Never silently fall back to another mount or a different lock.
pub fn prepare_seed_root(config: &GitShardConfig) -> Result<PathBuf> {
    let repos = &config.repo_root;
    let metadata = repos.symlink_metadata()?;
    ensure!(metadata.is_dir(), "expected a real repository root");
    let root = match &config.seed_root {
        None => repos.join(".instafy-seed-work"),
        Some(path) => {
            ensure!(
                path.is_absolute()
                    && !path
                        .components()
                        .any(|c| c == std::path::Component::ParentDir),
                "GIT_SEED_ROOT must be absolute without parent traversal"
            );
            let name = path.file_name().context("missing seed directory name")?;
            let parent = path
                .parent()
                .context("missing seed parent")?
                .canonicalize()?;
            let root = parent.join(name);
            let canonical_repos = repos.canonicalize()?;
            ensure!(
                !root.starts_with(&canonical_repos) && !canonical_repos.starts_with(&root),
                "GIT_SEED_ROOT must be separate from GIT_REPO_ROOT"
            );
            root
        }
    };
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(&root) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e).context("creating seed directory"),
    }
    let stage = root.symlink_metadata()?;
    ensure!(stage.is_dir(), "expected a real seed directory");
    if config.seed_root.is_some() {
        let actual = root.canonicalize()?;
        let repos = repos.canonicalize()?;
        ensure!(
            !actual.starts_with(&repos) && !repos.starts_with(&actual),
            "GIT_SEED_ROOT must resolve outside GIT_REPO_ROOT"
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            stage.dev() == metadata.dev(),
            "seed directory is on a different filesystem"
        );
        ensure!(
            stage.ino() != metadata.ino(),
            "seed directory aliases the repository root"
        );
        ensure!(
            stage.uid() == rustix::process::geteuid().as_raw() && stage.mode() & 0o777 == 0o700,
            "seed directory must be private to the shard user (0700)"
        );
    }
    Ok(root)
}

// A stable file per repository allows unrelated first clones to proceed
// independently. Fold case for case-insensitive volumes. Never unlink the
// file while any shard could still have its inode open.
fn lock_path(root: &Path, repo: &str) -> PathBuf {
    let key = repo.to_ascii_lowercase();
    root.join(format!("{}.lck", key.strip_suffix(".git").unwrap_or(&key)))
}

pub(super) struct RepositoryLock {
    file: File,
    held: bool,
}

impl RepositoryLock {
    fn try_lock(&mut self) -> Result<bool> {
        match self.file.try_lock() {
            Ok(()) => {
                self.held = true;
                Ok(true)
            }
            Err(TryLockError::WouldBlock) => Ok(false),
            Err(TryLockError::Error(e)) => Err(e).context("locking repository"),
        }
    }
}

impl Drop for RepositoryLock {
    fn drop(&mut self) {
        if self.held {
            // Closing alone can leave a concurrent Git child holding a
            // duplicate until exec. Release at the end of our operation.
            let _ = self.file.unlock();
        }
    }
}

fn open_lock(root: &Path, repo: &str) -> Result<RepositoryLock> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(lock_path(root, repo))?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "not a regular seed lock");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(metadata.nlink() == 1, "unexpected link to seed lock");
    }
    Ok(RepositoryLock { file, held: false })
}

pub(super) fn lock_delete(config: &GitShardConfig, repo: &str) -> Result<RepositoryLock> {
    // A busy delete must not queue behind a creator, consume its short grant
    // or return an authoritative acknowledgement of absence.
    let mut file = open_lock(&prepare_seed_root(config)?, repo)?;
    ensure!(file.try_lock()?, "repository operation in progress");
    Ok(file)
}

pub(super) fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => {
            ensure!(meta.is_dir(), "repository must be a real directory");
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).context("inspecting repository"),
    }
}

// A waiter may use the finished repository but must never become another
// writer after a successful delete or an abandoned creation. Probe the same
// open lock before checking the destination so a failure can return early.
fn wait_for_writer(lock: &mut RepositoryLock, destination: &Path) -> Result<()> {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(10));
        let released = lock.try_lock()?;
        if exists(destination)? {
            return Ok(());
        }
        ensure!(!released, "repository was not published, retry");
    }
    anyhow::bail!("repository operation in progress, retry")
}

pub(super) fn create(config: &GitShardConfig, repo: &str) -> Result<()> {
    let root = prepare_seed_root(config)?;
    let destination = config.repo_root.join(repo);
    let mut guard = open_lock(&root, repo)?;
    if !guard.try_lock()? {
        return wait_for_writer(&mut guard, &destination);
    }
    if exists(&destination)? {
        return Ok(());
    }

    // Only the writer's unique private directory is cleaned on return. A
    // process killed before publication may leave scratch. Never reuse it.
    #[cfg(unix)]
    let destination_root = fs::File::open(&config.repo_root)?;
    let scratch = tempfile::Builder::new().prefix("seed-").tempdir_in(&root)?;
    let staged = scratch.path().join("repo");
    init_bare_repo(&staged, &config.default_branch)?;
    seed_initial_commit(&staged, &config.default_branch)?;
    #[cfg(unix)]
    {
        // Do not publish from a stale writer if storage was moved or a
        // lock file was replaced while Git was running.
        use std::os::unix::fs::MetadataExt;
        for (original, path) in [
            (&guard.file, lock_path(&root, repo)),
            (&destination_root, config.repo_root.clone()),
        ] {
            let held = original.metadata()?;
            let current = path.symlink_metadata()?;
            ensure!(
                (held.dev(), held.ino()) == (current.dev(), current.ino()),
                "repository storage changed during initialization"
            );
        }
    }
    publish(&staged, &destination).context("publishing new repository")
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn publish(staged: &Path, dest: &Path) -> Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    // Even an empty directory or a dangling link that appears during seeding
    // belongs to somebody else. No check-then-rename or copy fallback.
    renameat_with(CWD, staged, CWD, dest, RenameFlags::NOREPLACE)?;
    Ok(())
}

#[cfg(windows)]
fn publish(staged: &Path, dest: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let from = wide(staged);
    let to = wide(dest);
    // SAFETY: Both paths are live, NUL-terminated UTF-16. No flags that
    // permit replacing an existing entry or copying across volumes.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(any(
    windows,
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple"
)))]
fn publish(_: &Path, _: &Path) -> Result<()> {
    anyhow::bail!("atomic no-replace publication is unavailable on this platform")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ServiceError;
    use crate::repo::{delete_bare_repo, ensure_repo_exists, tests::test_config};

    fn hold(root: &Path, name: &str) -> Result<RepositoryLock> {
        let mut file = open_lock(root, name)?;
        assert!(file.try_lock()?);
        Ok(file)
    }

    #[cfg(unix)]
    #[test]
    fn a_duplicate_descriptor_cannot_keep_a_finished_operation_busy() -> Result<()> {
        let root = tempfile::tempdir()?;
        let name = "new.git";
        let owner = hold(root.path(), name)?;
        // A concurrent Git spawn can hold the same open file description
        // between fork and exec, even with close-on-exec.
        let _inherited = owner.file.try_clone()?;
        assert!(!open_lock(root.path(), name)?.try_lock()?);
        drop(owner);
        let _next = hold(root.path(), name)?;
        Ok(())
    }

    #[test]
    fn a_waiter_does_not_create_after_the_previous_writer_left() -> Result<()> {
        let root = tempfile::tempdir()?;
        let name = "new.git";
        let target = root.path().join(name);
        let writer = hold(root.path(), name)?;
        let mut waiter = open_lock(root.path(), name)?;
        assert!(!waiter.try_lock()?);
        drop(writer);
        let error = wait_for_writer(&mut waiter, &target).unwrap_err();
        assert_eq!(error.to_string(), "repository was not published, retry");
        assert!(!target.exists());
        drop(waiter);
        let _retry = hold(root.path(), name)?;
        Ok(())
    }

    #[test]
    fn only_a_first_writer_may_publish_and_a_busy_delete_never_reports_absence() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let repos = temp.path().join("repos");
        fs::create_dir(&repos)?;
        let mut config = test_config(repos.clone(), true);
        config.seed_root = Some(temp.path().join("outside"));
        let root = prepare_seed_root(&config)?;
        let name = format!("{}.git", uuid::Uuid::new_v4());
        let target = repos.join(&name);
        assert_eq!(
            lock_path(&root, &name),
            lock_path(&root, &name.to_ascii_uppercase())
        );
        let held = hold(&root, &name)?;
        assert!(!open_lock(&root, &name)?.try_lock()?);
        assert!(matches!(
            delete_bare_repo(&config, &name),
            Err(ServiceError::Internal(_))
        ));
        assert!(!target.exists());
        drop(held);

        let other = root.join("unrelated");
        fs::write(&other, "keep")?;
        assert_eq!(ensure_repo_exists(&config, &name)?, target);
        let held = hold(&root, &name)?;
        assert!(delete_bare_repo(&config, &name).is_err());
        assert_eq!(ensure_repo_exists(&config, &name)?, target);
        drop(held);
        delete_bare_repo(&config, &name)?;
        assert!(matches!(
            delete_bare_repo(&config, &name),
            Err(ServiceError::NotFound(_))
        ));
        assert_eq!(fs::read_to_string(other)?, "keep");
        Ok(())
    }

    #[test]
    fn unrelated_projects_can_always_initialize_concurrently() -> Result<()> {
        let root = tempfile::tempdir()?;
        // These projects collide if locks share a 4096-slot routing table.
        let a = "00000000-0000-0000-0000-00000000002f.git";
        let b = "00000000-0000-0000-0000-0000000000c9.git";
        let _held = hold(root.path(), a)?;
        let _other = hold(root.path(), b)?;
        assert!(!open_lock(root.path(), a)?.try_lock()?);
        Ok(())
    }

    #[test]
    fn a_late_empty_destination_is_not_replaced() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let staged = temp.path().join("staged");
        let target = temp.path().join("already.git");
        fs::create_dir(&staged)?;
        fs::write(staged.join("file"), "seed")?;
        fs::create_dir(&target)?;
        assert!(publish(&staged, &target).is_err());
        assert!(target.read_dir()?.next().is_none());
        assert!(staged.join("file").exists());
        Ok(())
    }

    #[test]
    fn reject_overlaps_and_traversal_without_writing_to_the_destination() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let repos = temp.path().join("repos");
        fs::create_dir(&repos)?;
        let mut config = test_config(repos.clone(), true);
        for bad in [
            repos.clone(),
            repos.join("staging"),
            temp.path().to_owned(),
            PathBuf::from("relative"),
            repos.join("../other"),
        ] {
            config.seed_root = Some(bad);
            assert!(prepare_seed_root(&config).is_err());
        }
        config.seed_root = None;
        for bad in ["../other.git", "first.git/second.git", "/outside.git", ".."] {
            assert!(ensure_repo_exists(&config, bad).is_err());
        }
        config.auto_init = false;
        assert!(matches!(
            ensure_repo_exists(&config, "missing.git"),
            Err(ServiceError::NotFound(_))
        ));
        assert!(repos.read_dir()?.next().is_none());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn reject_links_and_shared_staging() -> Result<()> {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let temp = tempfile::tempdir()?;
        let repos = temp.path().join("repos");
        fs::create_dir(&repos)?;
        let config = test_config(repos.clone(), true);
        let external = temp.path().join("outside");
        fs::create_dir(&external)?;
        let root = prepare_seed_root(&config)?;
        let name = "test.git";
        let target = repos.join(name);
        let staged = root.join("staged");
        fs::create_dir(&staged)?;
        symlink(&external, &target)?;
        assert!(ensure_repo_exists(&config, name).is_err());
        assert!(publish(&staged, &target).is_err());
        fs::remove_file(&target)?;
        let lock = lock_path(&root, name);
        symlink(external.join("untouched"), &lock)?;
        assert!(ensure_repo_exists(&config, name).is_err());
        fs::remove_file(lock)?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755))?;
        assert!(prepare_seed_root(&config).is_err());
        fs::rename(&root, temp.path().join("saved"))?;
        symlink(&external, &root)?;
        assert!(prepare_seed_root(&config).is_err());
        assert!(external.read_dir()?.next().is_none());
        Ok(())
    }
}
