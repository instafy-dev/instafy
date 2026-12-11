use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Component, Path};

use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, File, OpenOptions};
use uuid::Uuid;

pub fn open_workspace_root(path: &Path) -> io::Result<Dir> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "workspace root must be a real directory",
        ));
    }
    let dir = Dir::open_ambient_dir(path, ambient_authority())?;
    let opened_metadata = dir.try_clone()?.into_std_file().metadata()?;
    if !opened_metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "workspace root changed while it was opened",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.dev() != opened_metadata.dev() || metadata.ino() != opened_metadata.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "workspace root changed while it was opened",
            ));
        }
    }
    Ok(dir)
}

/// Puts a folder's entries on the drive, so that they outlast a power cut.
pub fn sync_dir(dir: &Dir) -> io::Result<()> {
    syncable_dir(dir)?.sync_all()
}

fn syncable_dir(dir: &Dir) -> io::Result<File> {
    // `cap_std::fs::Dir` deliberately uses `O_PATH` for capability directory
    // handles on Linux. Those handles are valid for relative filesystem
    // operations, but `fsync(2)` rejects them with `EBADF`. Re-open the
    // already-open directory through `.` with a normal readable, no-follow
    // file descriptor before flushing it. This stays capability-relative and
    // cannot be redirected through a path outside `dir`.
    let syncable = dir.open_with(Path::new("."), &read_nofollow_options())?;
    if !syncable.metadata()?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "directory sync target is not a directory",
        ));
    }
    Ok(syncable)
}

/// Hands what a file holds to the drive. A Mac's drive may keep that in its
/// own memory for a while, and emptying it ([`settle`]) is the slow part of
/// `sync_all`: once, after the last of many, does for all of them.
pub fn flush(file: &File) -> io::Result<()> {
    #[cfg(test)]
    test_disk::flushes(file)?;
    #[cfg(target_vendor = "apple")]
    return Ok(rustix::fs::fsync(file)?);
    #[cfg(not(target_vendor = "apple"))]
    file.sync_all()
}

/// [`flush`] for a folder's entries.
pub fn flush_dir(dir: &Dir) -> io::Result<()> {
    flush(&syncable_dir(dir)?)
}

/// Makes all that was [`flush`]ed to the drive `dir` lies on outlast a power
/// cut. Anywhere but on a Mac it does already.
pub fn settle(dir: &Dir) -> io::Result<()> {
    #[cfg(test)]
    test_disk::settles();
    #[cfg(target_vendor = "apple")]
    rustix::fs::fcntl_fullfsync(syncable_dir(dir)?)?;
    #[cfg(not(target_vendor = "apple"))]
    let _ = dir;
    Ok(())
}

pub fn open_or_create_child(parent: &Dir, name: &OsStr) -> io::Result<Dir> {
    let (child, created) = open_or_make_child(parent, name)?;
    if created {
        sync_dir(parent)?;
    }
    Ok(child)
}

/// Opens a child folder, making it where it is missing, and says whether it
/// did: a new one outlasts a power cut only once `parent` is flushed.
pub fn open_or_make_child(parent: &Dir, name: &OsStr) -> io::Result<(Dir, bool)> {
    match parent.open_dir_nofollow(name) {
        Ok(dir) => Ok((dir, false)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let created = match parent.create_dir(name) {
                Ok(()) => true,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
                Err(error) => return Err(error),
            };
            Ok((parent.open_dir_nofollow(name)?, created))
        }
        Err(error) => Err(error),
    }
}

/// Opens a folder for files that are in use only while this process runs,
/// making what is missing of it: none of it is flushed.
pub fn open_scratch_path(root: &Dir, relative: &Path) -> io::Result<Dir> {
    let mut dir = root.try_clone()?;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(unsafe_path());
        };
        dir = open_or_make_child(&dir, name)?.0;
    }
    Ok(dir)
}

/// Makes two names trade what they hold, in one step: whoever opens either
/// meanwhile finds the one entry or the other, never nothing. Links trade as
/// links. `NotFound` when one of the names holds nothing; [`no_such_rename`]
/// tells a disk that has no such step.
pub fn exchange(a: &Dir, a_name: &OsStr, b: &Dir, b_name: &OsStr) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    return rename_with(rustix::fs::RenameFlags::EXCHANGE, a, a_name, b, b_name);
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    {
        let _ = (a, a_name, b, b_name);
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }
}

/// Moves an entry to a name that holds nothing: `AlreadyExists`, and nothing
/// moves, where that name holds something.
pub fn rename_no_replace(
    from: &Dir,
    from_name: &OsStr,
    to: &Dir,
    to_name: &OsStr,
) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    match rename_with(
        rustix::fs::RenameFlags::NOREPLACE,
        from,
        from_name,
        to,
        to_name,
    ) {
        Err(error) if no_such_rename(&error) && !on_another_disk(&error) => {}
        renamed => return renamed,
    }
    // A disk without such a rename leaves a moment between the look and it.
    match to.symlink_metadata(to_name) {
        Ok(_) => Err(io::Error::from(io::ErrorKind::AlreadyExists)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            from.rename(from_name, to, to_name)
        }
        Err(error) => Err(error),
    }
}

/// A Mac's full disk refuses even the rename that puts an old file back, until
/// the drive has the ones before it ([`settle`]) and what they took is free.
#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn rename_with(
    flags: rustix::fs::RenameFlags,
    from: &Dir,
    from_name: &OsStr,
    to: &Dir,
    to_name: &OsStr,
) -> io::Result<()> {
    let rename = || -> io::Result<()> {
        #[cfg(test)]
        test_disk::refuses(flags, (from, from_name), (to, to_name))?;
        Ok(rustix::fs::renameat_with(
            from, from_name, to, to_name, flags,
        )?)
    };
    match rename() {
        Err(error) if error.kind() == io::ErrorKind::StorageFull && settle(from).is_ok() => {
            rename()
        }
        renamed => renamed,
    }
}

/// Whether the disk answered that it has no such kind of rename, or none
/// between these two folders.
pub fn no_such_rename(error: &io::Error) -> bool {
    #[cfg(unix)]
    if let Some(errno) = rustix::io::Errno::from_io_error(error) {
        use rustix::io::Errno;
        let answers = [
            Errno::INVAL,
            Errno::NOSYS,
            Errno::NOTSUP,
            Errno::OPNOTSUPP,
            Errno::XDEV,
        ];
        return answers.contains(&errno);
    }
    error.kind() == io::ErrorKind::Unsupported
}

/// Whether a rename failed because its two folders lie on different disks.
pub fn on_another_disk(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::CrossesDevices
}

/// What the disk of a test cannot do, and what it did (tests only).
#[cfg(test)]
pub(crate) mod test_disk {
    use std::cell::{Cell, RefCell};
    use std::ffi::OsStr;
    use std::io;

    use cap_std::fs::{Dir, File};
    use rustix::fs::RenameFlags;
    use rustix::io::Errno;

    /// Each lacks what the one before it lacks, and more.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd)]
    pub(crate) enum Disk {
        /// Like the one the test runs on.
        Real,
        /// HFS+.
        NoExchange,
        /// ExFAT, and those of Windows.
        PlainRenames,
    }

    /// Whether every folder is a disk of its own, and which system says so.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum Apart {
        No,
        Linux,
        /// It looks first whether there is anything to trade with.
        Mac,
    }

    thread_local! {
        pub(crate) static DISK: Cell<Disk> = const { Cell::new(Disk::Real) };
        pub(crate) static FOLDERS: Cell<Apart> = const { Cell::new(Apart::No) };
        /// What every rename fails with. A full disk (`NOSPC`) has room again
        /// once it is settled.
        pub(crate) static FAILS: Cell<Option<Errno>> = const { Cell::new(None) };
        /// The renames, by both names, and the flushes it was asked for.
        pub(crate) static STEPS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    fn step(step: String) {
        STEPS.with_borrow_mut(|steps| steps.push(step));
    }

    pub(super) fn flushes(file: &File) -> io::Result<()> {
        let folder = file.metadata()?.is_dir();
        step(format!("flush {}", if folder { "folder" } else { "file" }));
        Ok(())
    }

    pub(super) fn settles() {
        step("settle".to_string());
        FAILS.set(FAILS.get().filter(|errno| *errno != Errno::NOSPC));
    }

    pub(super) fn refuses(
        flags: RenameFlags,
        (from, from_name): (&Dir, &OsStr),
        (to, to_name): (&Dir, &OsStr),
    ) -> io::Result<()> {
        let trades = flags == RenameFlags::EXCHANGE;
        let [from_path, to_path] = [from_name, to_name].map(|name| name.to_string_lossy());
        let kind = if trades { "trade" } else { "move" };
        step(format!("{kind} {from_path} {to_path}"));
        if let Some(errno) = FAILS.get() {
            return Err(errno.into());
        }
        let folder = |dir: &Dir| {
            use cap_std::fs::MetadataExt as _;
            dir.dir_metadata().map(|metadata| metadata.ino())
        };
        if FOLDERS.get() != Apart::No && folder(from)? != folder(to)? {
            if trades && FOLDERS.get() == Apart::Mac {
                from.symlink_metadata(from_name)?;
            }
            return Err(Errno::XDEV.into());
        }
        // Linux answers EINVAL or ENOSYS, a Mac ENOTSUP.
        match (DISK.get(), trades) {
            (Disk::NoExchange, true) => Err(Errno::INVAL.into()),
            (Disk::PlainRenames, true) => Err(Errno::NOSYS.into()),
            (Disk::PlainRenames, false) => Err(Errno::NOTSUP.into()),
            _ => Ok(()),
        }
    }
}

pub fn read_nofollow_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    options
}

pub fn read_write_nofollow_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true).follow(FollowSymlinks::No);
    options
}

pub fn create_new_private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

pub fn create_new_content_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o666);
    }
    options
}

pub struct ScopedTempDir {
    parent: Dir,
    name: OsString,
    dir: Option<Dir>,
}

impl ScopedTempDir {
    pub fn new(parent: &Dir, prefix: &str) -> io::Result<Self> {
        for _ in 0..8 {
            let name = OsString::from(format!("{prefix}{}", Uuid::new_v4()));
            match parent.create_dir(&name) {
                Ok(()) => {
                    let dir = parent.open_dir_nofollow(&name)?;
                    return Ok(Self {
                        parent: parent.try_clone()?,
                        name,
                        dir: Some(dir),
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to allocate unique temporary directory",
        ))
    }

    pub fn dir(&self) -> &Dir {
        self.dir.as_ref().expect("temporary directory is open")
    }
}

impl Drop for ScopedTempDir {
    fn drop(&mut self) {
        if let Some(dir) = self.dir.take() {
            if dir.remove_open_dir_all().is_err() {
                let _ = self.parent.remove_dir_all(&self.name);
            }
        }
    }
}

fn unsafe_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "workspace-relative path contains an unsafe component",
    )
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use tempfile::TempDir;

    use super::{open_or_create_child, open_workspace_root, sync_dir};

    #[test]
    fn syncs_nested_directories_opened_with_nofollow_handles() {
        let workspace = TempDir::new().unwrap();
        let workspace = open_workspace_root(workspace.path()).unwrap();

        // On Linux both `workspace` and these child handles are backed by
        // O_PATH descriptors. This mirrors creation of the apply receipt
        // directory and regresses the container-only EBADF failure.
        let instafy = open_or_create_child(&workspace, OsStr::new(".instafy")).unwrap();
        let receipts = open_or_create_child(&instafy, OsStr::new("origin-apply-receipts")).unwrap();

        sync_dir(&receipts).unwrap();
    }
}
