//! A Claude Code turn's folder of its own (docs/Local-Engine-Turns.md 11.23, D55).
//!
//! On a computer that runs Claude Code turns at once, each turn works in a copy of the space's
//! folder, made after the pre-turn refresh, the scaffold and the controller's pages: a
//! copy-on-write clone of the whole folder (APFS `clonefile`), so tracked, untracked and ignored
//! files and the repository are all there, at the cost of a moment and no disk until a file in
//! it changes ([`TurnFolder::clone_of`]).
//!
//! - **Its place** is `<WORKSPACE_DIR>/.instafy-turns/<space id>/<name>` ([`TurnFolderPlace`]):
//!   outside the space's folder, so no tool or watcher there sees it, and on its volume. The name
//!   is the turn's agent's, so an agent's Claude Code sessions, kept by folder, stay in one place;
//!   a second running turn of the same agent takes `<name>-2`, and so on.
//! - **Its repository** is fixed when the folder is made ([`TurnRepo`]): the clone's copy of the
//!   origin's `.instafy/.git`, else of the folder's own `.git` directory. A `git init` the turn
//!   runs changes nothing of what it reads, and a folder whose `.git` is a file (a linked
//!   worktree or a submodule, which would share the person's real repository with the clone) gets
//!   no turn folder at all.
//! - **What the turn changed** has two parts, both read from how the folder began
//!   ([`TurnFolder::begin`], [`TurnFolder::changes`]):
//!   - the files a save sends: what differs between two trees of the clone's repository, as the
//!     turn began and as it ended, so ignored files stay out, as a status delta leaves them out,
//!     and a commit Claude Code made in its copy counts too. A file both trees hold the same of
//!     counts where its bytes changed all the same, such as its line endings alone;
//!   - everything else: what differs between two walks of the folder, its ignored files, Claude
//!     Code's own files, unpublishable files and nested repositories included, by kind, size and
//!     modification time, which a clone keeps. All that the turn changed is of this part when git
//!     cannot read how the folder ended.
//! - **Its save** merges the first part into the space's folder ([`plan_merge`],
//!   `workspace_commit::save_turn_folder`): a path the space's folder still holds as the turn
//!   found it takes the turn's version, a text file both changed merges three ways, and anything
//!   else is kept aside, never overwritten. The second part goes into the space's folder as it is,
//!   where the space's folder still holds what the turn found ([`bring_back`]), as a turn that ran
//!   there would have left it.
//! - **It is removed** once its changes reached the space's folder ([`TurnFolder::done`]), in the
//!   background. A record beside it ([`Record`]) says how it began, so what a process that stopped
//!   mid-turn left is brought into the space's folder when the runtime starts again
//!   ([`recover`]). Once the files a save sends went where they go, the record also says what is
//!   left of the rest and which of the turn's versions nothing kept, so a space's folder that stays
//!   locked or cannot take a copy, or a version neither a ref nor a copy kept, keeps the folder for
//!   the next start, which does only that ([`TurnFolder::bring_in_rest`]).

use std::collections::{BTreeMap, HashSet};
#[cfg(unix)]
use std::ffi::{CStr, CString};
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{CodexFileDescriptor, FileChangeDescriptor, FileChangeKind};
use origin_http_server::workspace_git::copy_index;

/// The folder under `WORKSPACE_DIR` that holds each space's turn folders.
pub(crate) const PLACE: &str = ".instafy-turns";

/// The end of a turn folder's record's name, beside the folder.
const RECORD_SUFFIX: &str = ".start.json";

/// The names a turn folder tries before one with a suffix of its own: `<name>`, `<name>-2`, …
/// `<name>-9`. A name stays taken while its folder is there, so a folder that stays for the next
/// start, or that could not be removed, holds its name until then ([`take_a_name`]).
const MAX_NAMES: usize = 9;

/// How long a git command of a turn folder may take.
const GIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// How long bringing changes into the space's folder waits for its apply lock.
const SPACE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

/// The turn folders this process holds, by path: a name stays taken until its folder is gone.
static IN_USE: LazyLock<parking_lot::Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| parking_lot::Mutex::new(HashSet::new()));

/// Where one space's turn folders go, when a turn folder can be a clone of the space's folder.
#[derive(Clone, Debug)]
pub(crate) struct TurnFolderPlace {
    root: PathBuf,
    space_folder: PathBuf,
}

/// A folder an earlier process of this space left, with its record when it has one.
#[derive(Debug)]
pub(crate) struct Leftover {
    folder: PathBuf,
    record: PathBuf,
}

impl TurnFolderPlace {
    /// The place of `project_id`'s turn folders under `workspace_root`, when each can be a
    /// copy-on-write clone of `space_folder`: on macOS, outside the space's folder (and the space's
    /// folder outside it), and on the same APFS volume. `None` otherwise: the computer then runs one
    /// turn at a time, in the space's folder (D54).
    pub(crate) fn of(workspace_root: &Path, space_folder: &Path, project_id: Uuid) -> Option<Self> {
        if !cfg!(target_os = "macos") {
            return None;
        }
        let workspace_root = workspace_root.canonicalize().ok()?;
        let space_folder = space_folder.canonicalize().ok()?;
        let root = workspace_root.join(PLACE).join(project_id.to_string());
        if root.starts_with(&space_folder) || space_folder.starts_with(&root) {
            return None;
        }
        std::fs::create_dir_all(&root).ok()?;
        if !clones_between(&space_folder, &root) {
            return None;
        }
        Some(Self { root, space_folder })
    }

    /// What an earlier process left here, each folder taken, so no new turn's name removes it
    /// before [`recover`] brings its changes into the space's folder.
    pub(crate) fn leftovers(&self) -> Vec<Leftover> {
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return Vec::new();
        };
        let mut in_use = IN_USE.lock();
        let mut leftovers = Vec::new();
        let mut records = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(folder) = name.strip_suffix(RECORD_SUFFIX) {
                records.push((self.root.join(folder), path));
                continue;
            }
            if in_use.contains(&path) {
                continue;
            }
            in_use.insert(path.clone());
            leftovers.push(Leftover {
                record: record_of(&path),
                folder: path,
            });
        }
        // A record whose folder is gone: the folder was being removed.
        for (folder, record) in records {
            if !folder.exists() {
                let _ = std::fs::remove_file(record);
            }
        }
        leftovers
    }
}

/// The record beside `folder`.
fn record_of(folder: &Path) -> PathBuf {
    let mut name = folder
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(RECORD_SUFFIX);
    folder.with_file_name(name)
}

/// Whether a folder of `space_folder`'s can be cloned into `root`: both on one APFS volume.
#[cfg(target_os = "macos")]
fn clones_between(space_folder: &Path, root: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let (Ok(space), Ok(place)) = (std::fs::metadata(space_folder), std::fs::metadata(root)) else {
        return false;
    };
    space.dev() == place.dev() && is_apfs(space_folder)
}

#[cfg(not(target_os = "macos"))]
fn clones_between(_space_folder: &Path, _root: &Path) -> bool {
    false
}

#[cfg(target_os = "macos")]
fn is_apfs(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `statfs` writes into the zeroed buffer it is given, and `path` is a valid C string
    // for the length of the call.
    let mut stats: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(path.as_ptr(), &mut stats) } != 0 {
        return false;
    }
    let name: Vec<u8> = stats
        .f_fstypename
        .iter()
        .take_while(|byte| **byte != 0)
        .map(|byte| *byte as u8)
        .collect();
    name == b"apfs"
}

/// Clones `source`, a folder, to `target`, which must not exist: one `clonefile` of the whole
/// tree, links copied as links.
#[cfg(target_os = "macos")]
fn clone_tree(source: &Path, target: &Path) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    /// `CLONE_NOFOLLOW` of `<sys/clonefile.h>`: a link is cloned as a link.
    const CLONE_NOFOLLOW: u32 = 0x0001;
    let source_c = std::ffi::CString::new(source.as_os_str().as_bytes())?;
    let target_c = std::ffi::CString::new(target.as_os_str().as_bytes())?;
    // SAFETY: both are valid C strings for the length of the call.
    if unsafe { libc::clonefile(source_c.as_ptr(), target_c.as_ptr(), CLONE_NOFOLLOW) } != 0 {
        return Err(std::io::Error::last_os_error()).context("clonefile failed");
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn clone_tree(_source: &Path, _target: &Path) -> Result<()> {
    bail!("a turn folder is a copy-on-write clone, which only macOS makes here")
}

/// Removes `path` and everything under it, links as links, ignoring what is already gone. What a
/// turn made hard to remove, a folder it closed or made read-only, or a file it locked in the
/// Finder, is made removable ([`make_removable`]) and removed again. A folder in which a volume is
/// mounted stays as it is: std's removal would empty that volume too.
fn remove(path: &Path) {
    let is_folder = std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir());
    if is_folder && holds_a_mount(path, mount_points(MOST_VOLUMES).as_deref()) {
        return;
    }
    let removed = |path: &Path| match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    };
    if removed(path).is_err() {
        make_removable(path);
        let _ = removed(path);
    }
}

/// More volumes than a Mac has mounted at once.
const MOST_VOLUMES: usize = 256;

/// Whether one of `volumes`, the folders volumes are mounted at ([`mount_points`]), is `folder` or
/// in it, such as a disk image a turn attached there. Where they are not known, one may be.
fn holds_a_mount(folder: &Path, volumes: Option<&[PathBuf]>) -> bool {
    let Some(volumes) = volumes else {
        return true;
    };
    // The system names each mount point by its real path.
    std::fs::canonicalize(folder)
        .is_ok_and(|folder| volumes.iter().any(|volume| volume.starts_with(&folder)))
}

/// The folders that volumes are mounted at; `None` when the system does not say, or lists `most`
/// of them, which is all it has room for and may leave some out.
#[cfg(target_os = "macos")]
fn mount_points(most: usize) -> Option<Vec<PathBuf>> {
    use std::os::unix::ffi::OsStrExt;
    let mut mounts: Vec<libc::statfs> = Vec::with_capacity(most);
    let room = (most * std::mem::size_of::<libc::statfs>()) as libc::c_int;
    // SAFETY: `mounts` has `room` bytes, and `getfsstat` says how many entries of it it filled.
    let filled = unsafe { libc::getfsstat(mounts.as_mut_ptr(), room, libc::MNT_NOWAIT) };
    // The system's own volume is always there, so none is no answer either.
    let filled = usize::try_from(filled)
        .ok()
        .filter(|filled| (1..most).contains(filled))?;
    // SAFETY: the call filled that many entries.
    unsafe { mounts.set_len(filled) };
    let at = |mount: &libc::statfs| {
        // SAFETY: the name is a C string inside the entry.
        let name = unsafe { CStr::from_ptr(mount.f_mntonname.as_ptr()) };
        PathBuf::from(std::ffi::OsStr::from_bytes(name.to_bytes()))
    };
    Some(mounts.iter().map(at).collect())
}

#[cfg(not(target_os = "macos"))]
fn mount_points(_most: usize) -> Option<Vec<PathBuf>> {
    Some(Vec::new())
}

/// Lets what a turn made hard to remove under `folder` be removed, and touches nothing outside it,
/// but for one instant that [`let_its_owner_in`] names. Each of its folders gets its owner's read,
/// write and search permission. On macOS each of its folders, and each of its files that no other
/// name shares, also loses the Finder's lock (`uchg`) and the append-only flag, and keeps every
/// other flag.
///
/// It walks by file descriptor, as std's `remove_dir_all` does: each folder is opened from its
/// parent's descriptor without following a link, and is the folder its parent listed (the same
/// device and inode). It never leaves the folder's volume, and it leaves alone a file another name
/// shares (a hard link, perhaps to a file outside), anything that is neither a file nor a folder,
/// and a file it cannot open.
#[cfg(unix)]
fn make_removable(folder: &Path) {
    use std::os::unix::ffi::OsStrExt;
    let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) else {
        return;
    };
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let (Ok(parent), Ok(name)) = (
        CString::new(parent.as_os_str().as_bytes()),
        CString::new(name.as_bytes()),
    ) else {
        return;
    };
    // SAFETY: `parent` is a valid C string for the call.
    let parent = unsafe {
        libc::open(
            parent.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if parent < 0 {
        return;
    }
    // SAFETY: `parent` is an open descriptor that nothing else owns.
    let parent = unsafe { OwnedFd::from_raw_fd(parent) };
    if let Some(entry) = entry_at(&parent, &name) {
        open_up(&parent, &name, &entry, entry.st_dev);
    }
}

#[cfg(not(unix))]
fn make_removable(_path: &Path) {}

/// Makes `name`, in the folder `parent` opens, removable as [`make_removable`] says, when `entry`,
/// what `parent` listed under that name, is on `device`: a folder and everything in it, or on macOS
/// a file of its own.
#[cfg(unix)]
fn open_up(parent: &OwnedFd, name: &CStr, entry: &libc::stat, device: libc::dev_t) {
    if entry.st_dev != device {
        return;
    }
    match entry.st_mode & libc::S_IFMT {
        libc::S_IFDIR => open_up_folder(parent, name, entry, device),
        #[cfg(target_os = "macos")]
        libc::S_IFREG => unlock_file(parent, name, entry),
        _ => {}
    }
}

/// Makes the folder `name` in `parent` removable, then everything in it ([`open_up`]).
#[cfg(unix)]
fn open_up_folder(parent: &OwnedFd, name: &CStr, entry: &libc::stat, device: libc::dev_t) {
    const FOLDER: libc::c_int =
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let owners_too = |mode: libc::mode_t| (mode & 0o7777) | 0o700;
    let folder = open_at(parent, name, FOLDER).or_else(|error| {
        if denied(&error) {
            let_its_owner_in(parent, name, entry);
        }
        open_at(parent, name, FOLDER)
    });
    let Ok(folder) = folder else {
        return;
    };
    let Some(opened) = stat_of(&folder) else {
        return;
    };
    if !same_entry(&opened, entry) {
        return;
    }
    #[cfg(target_os = "macos")]
    unlock(&folder, &opened);
    if opened.st_mode & 0o700 != 0o700 {
        // SAFETY: `folder` is an open descriptor.
        unsafe { libc::fchmod(folder.as_raw_fd(), owners_too(opened.st_mode)) };
    }
    for name in names_in(&folder) {
        if let Some(entry) = entry_at(&folder, &name) {
            open_up(&folder, &name, &entry, device);
        }
    }
}

/// Gives the folder `name` in `parent`, `entry` as `parent` listed it, exactly its owner's read,
/// write and search permission. Its owner may not list it, so no descriptor opens it: the change
/// goes by its name, never through a link, once that name is read again and still holds it. A
/// process the turn left running could still swap a hard link in between that read and the change:
/// the file it names would get that permission, and no set-id, group or other bit.
#[cfg(unix)]
fn let_its_owner_in(parent: &OwnedFd, name: &CStr, entry: &libc::stat) {
    if !entry_at(parent, name).is_some_and(|now| same_entry(&now, entry)) {
        return;
    }
    // SAFETY: `name` is a valid C string for the call.
    unsafe {
        libc::fchmodat(
            parent.as_raw_fd(),
            name.as_ptr(),
            0o700,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
}

/// Opens `name` in the folder `folder` opens, with `flags`.
#[cfg(unix)]
fn open_at(folder: &OwnedFd, name: &CStr, flags: libc::c_int) -> std::io::Result<OwnedFd> {
    // SAFETY: `name` is a valid C string for the call.
    let opened = unsafe { libc::openat(folder.as_raw_fd(), name.as_ptr(), flags) };
    if opened < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `opened` is an open descriptor that nothing else owns.
    Ok(unsafe { OwnedFd::from_raw_fd(opened) })
}

/// What `name` in the folder `folder` opens is, a link read as a link.
#[cfg(unix)]
fn entry_at(folder: &OwnedFd, name: &CStr) -> Option<libc::stat> {
    let mut entry = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `name` is a valid C string for the call, and `entry` is room for what it writes.
    let read = unsafe {
        libc::fstatat(
            folder.as_raw_fd(),
            name.as_ptr(),
            entry.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    // SAFETY: `fstatat` returned 0, so it filled `entry`.
    (read == 0).then(|| unsafe { entry.assume_init() })
}

/// What `opened` opens is.
#[cfg(unix)]
fn stat_of(opened: &OwnedFd) -> Option<libc::stat> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: `stat` is room for what `fstat` writes.
    let read = unsafe { libc::fstat(opened.as_raw_fd(), stat.as_mut_ptr()) };
    // SAFETY: `fstat` returned 0, so it filled `stat`.
    (read == 0).then(|| unsafe { stat.assume_init() })
}

/// Whether what a descriptor opened is what its folder listed: the same device and inode.
#[cfg(unix)]
fn same_entry(opened: &libc::stat, listed: &libc::stat) -> bool {
    opened.st_dev == listed.st_dev && opened.st_ino == listed.st_ino
}

/// The names in the folder `folder` opens, `.` and `..` left out, listed through a descriptor of
/// their own (`fdopendir` on a copy of `folder`'s), which is closed after.
#[cfg(unix)]
fn names_in(folder: &OwnedFd) -> Vec<CString> {
    let Ok(listing) = folder.try_clone() else {
        return Vec::new();
    };
    let listing = listing.into_raw_fd();
    // SAFETY: `listing` is an open descriptor this function owns; the stream owns it from here,
    // unless it fails.
    let stream = unsafe { libc::fdopendir(listing) };
    if stream.is_null() {
        // SAFETY: `fdopendir` failed, so `listing` is still this function's to close.
        drop(unsafe { OwnedFd::from_raw_fd(listing) });
        return Vec::new();
    }
    let mut names = Vec::new();
    loop {
        // SAFETY: `stream` is an open directory stream that only this function reads.
        let listed = unsafe { libc::readdir(stream) };
        if listed.is_null() {
            break;
        }
        // SAFETY: `listed` is the entry `readdir` returned, whose name is a C string that stays
        // valid until the next call on `stream`.
        let name = unsafe { CStr::from_ptr((*listed).d_name.as_ptr()) };
        if !matches!(name.to_bytes(), b"." | b"..") {
            names.push(name.to_owned());
        }
    }
    // SAFETY: `stream` is open, and closing it closes `listing`.
    unsafe { libc::closedir(stream) };
    names
}

/// The Finder's lock (`uchg`) and the append-only flag, which no removal gets past.
#[cfg(target_os = "macos")]
const LOCKS: u32 = libc::UF_IMMUTABLE | libc::UF_APPEND;

/// Clears the locks ([`LOCKS`]) of what `opened` opens, as `stat` read it there, and keeps every
/// other flag: `UF_COMPRESSED` among them, without which a compressed file reads as empty.
#[cfg(target_os = "macos")]
fn unlock(opened: &OwnedFd, stat: &libc::stat) {
    if stat.st_flags & LOCKS != 0 {
        // SAFETY: `opened` is an open descriptor.
        unsafe { libc::fchflags(opened.as_raw_fd(), stat.st_flags & !LOCKS) };
    }
}

/// Unlocks the file `name` in `folder` ([`unlock`]) when it is a file of its own. A file another
/// name shares keeps its flags, which are that file's, perhaps one outside the turn folder.
#[cfg(target_os = "macos")]
fn unlock_file(folder: &OwnedFd, name: &CStr, entry: &libc::stat) {
    if entry.st_nlink != 1 || entry.st_flags & LOCKS == 0 {
        return;
    }
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    let Ok(file) = open_at(folder, name, flags) else {
        return;
    };
    if let Some(opened) = stat_of(&file)
        && same_entry(&opened, entry)
        && opened.st_mode & libc::S_IFMT == libc::S_IFREG
        && opened.st_nlink == 1
    {
        unlock(&file, &opened);
    }
}

/// Removes `folder` and frees its name, which stays taken while anything of the folder is left:
/// the next turn of that name would otherwise find it in its way.
fn remove_and_free(folder: &Path) {
    remove(folder);
    if !std::fs::symlink_metadata(folder)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        tracing::warn!(
            folder = %folder.display(),
            "a turn folder could not be removed; its name stays taken until the runtime starts again"
        );
        return;
    }
    IN_USE.lock().remove(folder);
}

/// An entry of the space's folder that this process cannot read, relative to it: one such entry
/// fails a whole clone, so a turn that cannot have a folder of its own names it.
#[derive(Debug)]
pub(crate) struct Unreadable(pub(crate) String);

impl std::fmt::Display for Unreadable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{} can't be read", self.0)
    }
}

/// Whether `error`, a turn folder's clone's, says the clone was refused for want of permission: an
/// entry of the space's folder that this process cannot read.
pub(crate) fn refused_for_want_of_permission(error: &anyhow::Error) -> bool {
    error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<std::io::Error>())
        .any(denied)
}

/// Whether `error` is a refusal for want of permission.
fn denied(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
}

/// The first entry under `folder` that this process may not read, relative to it: a folder it may
/// not search or list, or a file it may not open. Only a refusal for want of permission counts, so
/// an entry removed while the walk runs is never named. Links are not followed, and `folder` itself
/// does not count.
fn unreadable_in(folder: &Path) -> Option<String> {
    let mut pending = vec![(folder.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        // A folder that lists but cannot be searched opens none of its entries: it is the one
        // to name, not its first file.
        if !prefix.is_empty() && !may_search(&dir) {
            return Some(prefix);
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if denied(&error) && !prefix.is_empty() => return Some(prefix),
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => pending.push((entry.path(), relative)),
                Ok(kind) if kind.is_file() => {
                    if let Err(error) = std::fs::File::open(entry.path())
                        && denied(&error)
                    {
                        return Some(relative);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

/// Whether this process may search `folder`, so open what is in it: `false` only when it may not
/// (`access` with `X_OK`), never for another error, such as a folder removed meanwhile.
#[cfg(unix)]
fn may_search(folder: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(folder) = CString::new(folder.as_os_str().as_bytes()) else {
        return true;
    };
    // SAFETY: `folder` is a valid C string for the call.
    let searched = unsafe { libc::access(folder.as_ptr(), libc::X_OK) };
    searched == 0 || !denied(&std::io::Error::last_os_error())
}

#[cfg(not(unix))]
fn may_search(_folder: &Path) -> bool {
    true
}

/// Removes `folder` and its record in a thread of its own, then frees its name: a large folder
/// takes seconds to remove. The record goes first, so a folder half removed is never read as a
/// turn's change.
fn remove_in_the_background(folder: PathBuf) {
    let work = move || {
        let _ = std::fs::remove_file(record_of(&folder));
        remove_and_free(&folder);
    };
    // A deep tree takes a deep stack: std's removal recurses once per level of folders.
    if let Err(error) = std::thread::Builder::new()
        .name("turn-folder-removal".to_string())
        .stack_size(16 << 20)
        .spawn(work)
    {
        tracing::warn!(%error, "no thread to remove a turn folder");
    }
}

/// The repository a turn folder's own reads use, fixed when the folder is made: its copy of the
/// origin's `.instafy/.git`, else its own `.git` directory.
#[derive(Clone, Debug)]
pub(crate) struct TurnRepo {
    git_dir: PathBuf,
    work_tree: PathBuf,
}

impl TurnRepo {
    /// The repository of `folder`, as the pre-flight picks it (`.instafy/.git`, else `.git`), when
    /// a clone of it is a repository of its own: `None` for a folder with no repository, and for
    /// one whose `.git` is a file, a linked worktree or a submodule, whose clone would still name
    /// the person's real repository.
    pub(crate) fn of(folder: &Path) -> Option<Self> {
        let own = std::fs::symlink_metadata(folder.join(".git")).ok();
        if own.as_ref().is_some_and(|metadata| !metadata.is_dir()) {
            return None;
        }
        let instafy = folder.join(".instafy").join(".git");
        let git_dir = if std::fs::symlink_metadata(&instafy).is_ok_and(|metadata| metadata.is_dir())
        {
            instafy
        } else if own.is_some() {
            folder.join(".git")
        } else {
            return None;
        };
        Some(Self {
            git_dir,
            work_tree: folder.to_path_buf(),
        })
    }

    /// Its git directory, relative to the folder.
    fn relative_git_dir(&self) -> PathBuf {
        self.git_dir
            .strip_prefix(&self.work_tree)
            .map(Path::to_path_buf)
            .unwrap_or_else(|_| PathBuf::from(".git"))
    }

    /// The same repository in `folder`, a clone of this one's folder.
    fn in_folder(&self, folder: &Path) -> Self {
        Self {
            git_dir: folder.join(self.relative_git_dir()),
            work_tree: folder.to_path_buf(),
        }
    }

    /// `git` in this repository, as the runtime runs its own ([`crate::git_env::isolated`]), with
    /// stat checks that a clone keeps: a clone's files have new inodes and change times, but their
    /// sizes and modification times are the space folder's. It reads none of the repository's or
    /// the person's settings that could name a program, so no filter of any name runs, and no
    /// hook or file monitor. The person's own attributes, and settings for line endings, Git LFS,
    /// a partial checkout and a split index, are off by name as well: the origin's git reads none
    /// of them and stores a file's bytes as they are, and with them a file nobody changed could
    /// read as changed, git would stop where a program of theirs is not to be found, or at a new
    /// file outside the folders checked out, or the index it wrote would read as empty, as it does
    /// with `feature.manyFiles` beside `core.splitIndex`.
    ///
    /// The repository is opened for this one command and lasts as long as the command does.
    async fn git(
        &self,
        args: &[&str],
        index: Option<&Path>,
    ) -> Result<crate::git_env::IsolatedCommand> {
        let mut command = crate::git_env::isolated_async(&self.git_dir, &self.work_tree)
            .await?
            .into_command();
        command
            .args([
                "-c",
                "core.checkStat=minimal",
                "-c",
                "core.trustctime=false",
                "-c",
                "core.quotePath=false",
                "-c",
                "core.attributesFile=/dev/null",
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.eol=native",
                "-c",
                "core.safecrlf=false",
                "-c",
                "core.sparseCheckout=false",
                "-c",
                "core.splitIndex=false",
                "-c",
                "filter.lfs.process=",
                "-c",
                "filter.lfs.required=false",
            ])
            .args(args)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", index);
        }
        Ok(command)
    }

    /// Runs `git <args>` in this repository ([`Self::git`]), with `index` as its index when it is
    /// given one; its stdout when it succeeds, within [`GIT_TIMEOUT`].
    async fn output(&self, args: &[&str], index: Option<&Path>, what: &str) -> Result<Vec<u8>> {
        output_of(
            async {
                let mut command = self.git(args, index).await?;
                Ok(command.output().await?)
            },
            what,
        )
        .await
    }

    /// Writes `key = value` into the config of this repository's real git folder: a git that
    /// reads the repository in isolation would write its own temporary folder
    /// ([`crate::git_env::pinned`]).
    async fn set_config(&self, key: &str, value: &str) -> Result<()> {
        let mut command = tokio::process::Command::from(crate::git_env::pinned());
        command
            .arg("--git-dir")
            .arg(&self.git_dir)
            .arg("--work-tree")
            .arg(&self.work_tree)
            .args(["config", key, value])
            .current_dir(&self.work_tree)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        output_of(async { Ok(command.output().await?) }, "config").await?;
        Ok(())
    }
}

/// What the git command `run` runs printed when it succeeded, within [`GIT_TIMEOUT`].
async fn output_of(
    run: impl std::future::Future<Output = Result<std::process::Output>>,
    what: &str,
) -> Result<Vec<u8>> {
    let output = tokio::time::timeout(GIT_TIMEOUT, run)
        .await
        .map_err(|_| anyhow!("git {what} took too long"))?
        .with_context(|| format!("git {what} did not run"))?;
    if !output.status.success() {
        bail!(
            "git {what} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(output.stdout)
}

/// What a folder held at a path, as two walks compare it: its kind, and a file's or a link's size
/// and modification time, which a clone keeps. A folder compares by kind alone, since a clone's
/// folders get times of their own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct WalkEntry {
    kind: EntryKind,
    len: u64,
    mtime_secs: i64,
    mtime_nanos: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum EntryKind {
    File,
    Dir,
    Link,
    Other,
}

impl WalkEntry {
    fn of(metadata: &std::fs::Metadata) -> Self {
        let kind = if metadata.is_dir() {
            EntryKind::Dir
        } else if metadata.file_type().is_symlink() {
            EntryKind::Link
        } else if metadata.is_file() {
            EntryKind::File
        } else {
            EntryKind::Other
        };
        let (mtime_secs, mtime_nanos) = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|time| (time.as_secs() as i64, time.subsec_nanos()))
            .unwrap_or((0, 0));
        Self {
            kind,
            len: if kind == EntryKind::Dir {
                0
            } else {
                metadata.len()
            },
            mtime_secs,
            mtime_nanos,
        }
    }

    /// Whether `other` is what this was: the same kind, and for anything but a folder the same
    /// size and modification time.
    fn same_as(&self, other: &Self) -> bool {
        self.kind == other.kind
            && (self.kind == EntryKind::Dir
                || (self.len == other.len
                    && self.mtime_secs == other.mtime_secs
                    && self.mtime_nanos == other.mtime_nanos))
    }
}

/// Every entry of a folder, by its `/`-separated path relative to the folder, without the
/// runtime's own `.instafy/` and the folder's own `.git/`, which no turn's change goes back
/// through.
pub(crate) type Walk = BTreeMap<String, WalkEntry>;

/// Walks `folder` ([`Walk`]), links not followed.
fn walk(folder: &Path) -> Walk {
    walk_telling(folder).0
}

/// [`walk`] of a turn's folder once its turn ended. A folder that the turn left closed to its owner
/// (`chmod 600 src`) is opened first ([`make_removable`]): git and the walk find nothing in such a
/// folder, so what the turn changed there would go with the turn's folder. One that stays closed
/// all the same, by an access list say, fails the walk, so that nothing is taken as unchanged.
fn walk_opened(folder: &Path) -> Result<Walk> {
    let (walked, refused) = walk_telling(folder);
    if !refused {
        return Ok(walked);
    }
    make_removable(folder);
    let (walked, refused) = walk_telling(folder);
    if refused {
        bail!("a folder in the turn's folder cannot be opened");
    }
    Ok(walked)
}

/// [`walk`], and whether a folder in it could not be listed or searched for want of permission.
fn walk_telling(folder: &Path) -> (Walk, bool) {
    let mut entries = Walk::new();
    let mut refused = false;
    let mut pending: Vec<(PathBuf, String)> = vec![(folder.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        let read = match std::fs::read_dir(&dir) {
            Ok(read) => read,
            Err(error) => {
                refused |= denied(&error);
                continue;
            }
        };
        for entry in read.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if prefix.is_empty() && (name == ".instafy" || name == ".git") {
                continue;
            }
            let metadata = match std::fs::symlink_metadata(entry.path()) {
                Ok(metadata) => metadata,
                Err(error) => {
                    refused |= denied(&error);
                    continue;
                }
            };
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            let walked = WalkEntry::of(&metadata);
            if walked.kind == EntryKind::Dir {
                pending.push((entry.path(), relative.clone()));
            }
            entries.insert(relative, walked);
        }
    }
    (entries, refused)
}

/// The repositories nested in a turn folder.
#[derive(Debug, Default)]
struct Nested {
    /// Those a snapshot reads as any other folder, so what git does not ignore there is saved,
    /// merged and kept as any other file. Their `.git` goes with the rest.
    read: Vec<String>,
    /// Those a snapshot leaves out, since no save takes a file of them: the submodules of the
    /// folder's repository, one whose `.git` is a file (a linked worktree, or a submodule of a
    /// nested repository), and one in a folder no save sends a file of. All that is in them goes
    /// with the rest.
    left_out: Vec<String>,
}

impl Nested {
    /// Those that `walks` of the folder list by their `.git`, beside `left_out`: what its first
    /// snapshot left out, or before that one its submodules.
    fn of(walks: &[&Walk], left_out: Vec<String>) -> Self {
        // Each with whether its `.git` is a folder, in path order: a folder before what is in it.
        let mut folders: BTreeMap<&str, bool> = BTreeMap::new();
        for (path, entry) in walks.iter().flat_map(|walk| walk.iter()) {
            if let Some(folder) = path.strip_suffix("/.git") {
                *folders.entry(folder).or_insert(true) &= entry.kind == EntryKind::Dir;
            }
        }
        let mut nested = Self {
            read: Vec::new(),
            left_out,
        };
        for (folder, git_is_a_folder) in folders {
            if nested.leaves_out(&format!("{folder}/.git")) {
                continue;
            }
            if git_is_a_folder && !left_out_unnamed(&format!("{folder}/file")) {
                nested.read.push(folder.to_string());
            } else {
                nested.left_out.push(folder.to_string());
            }
        }
        nested
    }

    /// Whether `path` is in one that a snapshot leaves out.
    fn leaves_out(&self, path: &str) -> bool {
        self.left_out.iter().any(|folder| {
            path.strip_prefix(folder.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
        })
    }
}

/// The submodules that the index of `repo` lists, or `index` when it is given one, by the names git
/// has for them.
async fn submodules(repo: &TurnRepo, index: Option<&Path>) -> Result<Vec<Vec<u8>>> {
    let listed = repo
        .output(&["ls-files", "-s", "-z"], index, "ls-files")
        .await?;
    Ok(listed
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            let entry = entry.strip_prefix(b"160000 ")?;
            let tab = entry.iter().position(|byte| *byte == b'\t')?;
            Some(entry[tab + 1..].to_vec())
        })
        .collect())
}

/// Takes the submodules out of `index`, a snapshot's own. For each one it lists, a `git add` starts
/// a git of its own inside that repository, to see whether its files changed, and that git reads the
/// repository's settings. To leave out a folder by its name is not enough: on a disk that does not
/// tell letter case apart, the index can have the same folder under another name, one the turn chose.
/// A save takes nothing of such an entry ([`files_of_raw_diff`]).
async fn take_submodules_out(repo: &TurnRepo, scratch: &Path, index: &Path) -> Result<()> {
    let listed = submodules(repo, Some(index)).await?;
    if listed.is_empty() {
        return Ok(());
    }
    let list = scratch.join("submodules");
    tokio::fs::write(&list, listed.join(&0))
        .await
        .context("the list of submodules could not be written")?;
    let list = std::fs::File::open(&list)?;
    output_of(
        async {
            let args = ["update-index", "-z", "--force-remove", "--stdin"];
            let mut command = repo.git(&args, Some(index)).await?;
            Ok(command.stdin(list).output().await?)
        },
        "update-index",
    )
    .await?;
    // Git passes over a name it would not have put there itself, such as one inside a `.git`.
    if !submodules(repo, Some(index)).await?.is_empty() {
        bail!("the index lists a submodule that git does not take out");
    }
    Ok(())
}

/// How a turn folder began, which [`TurnFolder::begin`] writes beside it: its repository, its first
/// tree and its first walk.
#[derive(Debug, Serialize, Deserialize)]
struct Record {
    version: u32,
    /// The repository's folder, relative to the turn folder.
    git_dir: PathBuf,
    first_tree: String,
    /// The nested repositories that the first tree leaves out ([`Nested::left_out`]).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    nested_left_out: Vec<String>,
    walk: Walk,
    /// Once the files a save sends went where they go, the rest of the turn's changes: all that is
    /// left to bring into the space's folder ([`TurnFolder::bring_in_rest`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rest_left: Option<Vec<RestChange>>,
    /// With `rest_left`, the files the space's folder changed too whose turn's versions nothing
    /// kept yet, neither a recovery ref nor a copy beside the file: the next start keeps them first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    keep_left: Option<Vec<String>>,
}

/// Writes `record` beside `folder` through a name of its own, flushed to the disk and then renamed
/// in, so a record is never half written, and one that cannot be leaves the one before it. That
/// name ends as a record's does, so a stray one goes as a record whose folder is gone
/// ([`TurnFolderPlace::leftovers`]).
async fn write_record(folder: &Path, record: &Record) -> Result<()> {
    let bytes = serde_json::to_vec(record)?;
    let target = record_of(folder);
    let staged = target.with_file_name(format!(".{}{RECORD_SUFFIX}", Uuid::new_v4()));
    let written = async {
        write_through(tokio::fs::File::create(&staged).await?, &bytes).await?;
        tokio::fs::rename(&staged, &target).await
    }
    .await;
    if let Err(error) = written {
        let _ = tokio::fs::remove_file(&staged).await;
        return Err(error.into());
    }
    Ok(())
}

/// Writes `bytes` to `file` and flushes them to the disk.
async fn write_through(mut file: tokio::fs::File, bytes: &[u8]) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;
    file.write_all(bytes).await?;
    // tokio says a write is done once one of its threads has the bytes, and only the next write or
    // a flush gives back that thread's error: `sync_all` alone passes a file a full disk cut short.
    file.flush().await?;
    file.sync_all().await
}

/// Writes `record` again beside `folder`, saying that `rest` and the turn's versions at `unkept`
/// are all that is left of the turn ([`Record::rest_left`], [`Record::keep_left`]).
async fn write_left(folder: &Path, record: &mut Record, rest: &[RestChange], unkept: &[String]) {
    record.rest_left = Some(rest.to_vec());
    record.keep_left = (!unkept.is_empty()).then(|| unkept.to_vec());
    if let Err(error) = write_record(folder, record).await {
        tracing::warn!(
            ?error,
            "a turn folder's record could not say what is left of it"
        );
    }
}

/// The entries of `rest` at `failed`, the paths a bring-back could not copy, sorted
/// ([`BroughtBack::failed`]): what is left of it, without a new folder that could not go in whole
/// but that the copies of what is under it made ([`without_folders_the_space_holds`]).
fn left_of(space_folder: &Path, rest: &[RestChange], failed: &[String]) -> Vec<RestChange> {
    let left: Vec<RestChange> = rest
        .iter()
        .filter(|change| failed.binary_search(&change.path).is_ok())
        .cloned()
        .collect();
    without_folders_the_space_holds(space_folder, &left)
}

/// How a turn folder began.
#[derive(Clone, Debug)]
pub(crate) struct Started {
    pub(crate) first_tree: String,
    nested_left_out: Vec<String>,
    walk: Arc<Walk>,
}

struct Inner {
    path: PathBuf,
    repo: TurnRepo,
    /// The space's folder, which it is a clone of.
    space_folder: PathBuf,
    /// Claude Code started in the folder ([`TurnFolder::running`]), so it may hold the turn's
    /// changes.
    ran: AtomicBool,
    done: AtomicBool,
}

impl Drop for Inner {
    fn drop(&mut self) {
        let path = std::mem::take(&mut self.path);
        if self.ran.load(Ordering::SeqCst) && !self.done.load(Ordering::SeqCst) {
            // Its changes never reached the space's folder: it stays, with its record, for the
            // runtime's next start to bring them there (`recover`).
            tracing::warn!(
                folder = %path.display(),
                "a turn folder's changes did not reach the space's folder; it stays until the runtime starts again"
            );
            return;
        }
        remove_in_the_background(path);
    }
}

/// A turn's folder of its own. The last of its clones to go removes it in the background, once
/// its changes reached the space's folder ([`Self::done`]) or when Claude Code never started in it
/// ([`Self::running`]); otherwise it stays.
#[derive(Clone)]
pub(crate) struct TurnFolder(Arc<Inner>);

impl std::fmt::Debug for TurnFolder {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_tuple("TurnFolder")
            .field(&self.0.path)
            .finish()
    }
}

impl TurnFolder {
    /// A clone of `place`'s space folder, as it is now, named for `name` (the turn's agent):
    /// `name`, or `name-2` and so on while another turn of this process holds a name. Its
    /// repositories are told to keep their stat caches valid for it ([`TurnRepo::git`]). A clone
    /// refused for want of permission names the entry it could not read ([`Unreadable`]).
    pub(crate) async fn clone_of(
        place: &TurnFolderPlace,
        repo: &TurnRepo,
        name: &str,
    ) -> Result<Self> {
        let place = place.clone();
        let name = folder_name(name);
        let path = tokio::task::spawn_blocking(move || {
            let path = take_a_name(&place.root, &name);
            // A folder an earlier process left under this name goes first.
            let _ = std::fs::remove_file(record_of(&path));
            remove(&path);
            if let Err(error) = clone_tree(&place.space_folder, &path) {
                remove_and_free(&path);
                let refused = refused_for_want_of_permission(&error);
                return Err(match refused.then(|| unreadable_in(&place.space_folder)) {
                    Some(Some(entry)) => error.context(Unreadable(entry)),
                    _ => error,
                });
            }
            Ok(path)
        })
        .await
        .map_err(|error| anyhow!("the turn folder task failed: {error}"))??;
        let folder = Self(Arc::new(Inner {
            repo: repo.in_folder(&path),
            space_folder: repo.work_tree.clone(),
            path,
            ran: AtomicBool::new(false),
            done: AtomicBool::new(false),
        }));
        folder.keep_stat_caches().await;
        Ok(folder)
    }

    /// Tells the clone's repositories to compare files by size and modification time alone, and
    /// writes their indexes so, as `git status` in the clone would otherwise read every file again.
    /// The runtime's own status of the clone reads these two settings from the clone's config too,
    /// as data.
    async fn keep_stat_caches(&self) {
        let own = self.0.path.join(".git");
        let mut git_dirs = vec![self.0.repo.git_dir.clone()];
        if own != self.0.repo.git_dir && own.is_dir() {
            git_dirs.push(own);
        }
        for git_dir in git_dirs {
            let repo = TurnRepo {
                git_dir,
                work_tree: self.0.path.clone(),
            };
            for (key, value) in [("core.checkStat", "minimal"), ("core.trustctime", "false")] {
                if let Err(error) = repo.set_config(key, value).await {
                    tracing::warn!(?error, "a turn folder's repository kept its stat checks");
                }
            }
            let _ = repo
                .output(&["update-index", "-q", "--refresh"], None, "update-index")
                .await;
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0.path
    }

    /// A turn folder over `folder` itself, for a test, without a clone: `folder` goes with it as a
    /// turn folder does ([`TurnFolder`]).
    #[cfg(test)]
    pub(crate) fn at(folder: &Path) -> Self {
        Self(Arc::new(Inner {
            path: folder.to_path_buf(),
            repo: TurnRepo::of(folder).expect("a repository"),
            space_folder: folder.to_path_buf(),
            ran: AtomicBool::new(false),
            done: AtomicBool::new(false),
        }))
    }

    /// Reads how the folder begins, its first tree and its first walk, and writes them beside it,
    /// so a process that stops mid-turn leaves what its next start needs to bring the turn's
    /// changes into the space's folder.
    pub(crate) async fn begin(&self) -> Result<Started> {
        let path = self.0.path.clone();
        let walked = tokio::task::spawn_blocking(move || walk(&path))
            .await
            .map_err(|error| anyhow!("the walk failed: {error}"))?;
        let submodules = submodules(&self.0.repo, None).await?;
        let submodules = submodules
            .iter()
            .map(|path| String::from_utf8_lossy(path).into_owned())
            .collect();
        let nested = Nested::of(&[&walked], submodules);
        let (first_tree, nested) = snapshot(&self.0.repo, nested).await?;
        let record = Record {
            version: 1,
            git_dir: self.0.repo.relative_git_dir(),
            first_tree: first_tree.clone(),
            nested_left_out: nested.left_out.clone(),
            walk: walked,
            rest_left: None,
            keep_left: None,
        };
        write_record(&self.0.path, &record)
            .await
            .context("the turn folder's record could not be written")?;
        Ok(Started {
            first_tree,
            nested_left_out: nested.left_out,
            walk: Arc::new(record.walk),
        })
    }

    /// Says Claude Code starts in the folder: from now on it stays, with its record, until the
    /// turn's changes reach the space's folder ([`Self::done`]). A turn that ends before this had
    /// nothing of its own in the folder, so the folder goes with its name.
    pub(crate) fn running(&self) {
        self.0.ran.store(true, Ordering::SeqCst);
    }

    /// What the turn changed since it began ([`TurnChanges`]); `None` when the folder cannot be
    /// read.
    pub(super) async fn changes(&self, started: &Started) -> Option<TurnChanges> {
        changes_in(&self.0.repo, started, &self.0.space_folder).await
    }

    /// Says the turn's changes reached the space's folder: its record goes, and the folder is
    /// removed once the last of its clones does.
    pub(crate) fn done(&self) {
        let _ = std::fs::remove_file(record_of(&self.0.path));
        self.0.done.store(true, Ordering::SeqCst);
    }

    /// Brings `rest`, what is left of the turn's changes once the files a save sends went where
    /// they go, into the space's folder ([`bring_back`]). The new folders the space's folder
    /// already holds leave it first ([`without_folders_the_space_holds`]). The record then says
    /// that `rest`, with the turn's versions at `unkept` that nothing kept, is all that is left, so
    /// a space's folder that stays locked, or a process that stops while it waits, leaves the next
    /// start only that to do ([`recover`]). The folder is done once all of `rest` went in and
    /// `unkept` is empty; otherwise it stays, its record listing what is left ([`left_of`]), and
    /// `unkept`. What went in, `None` when nothing did, and how many changes wait in the folder: the
    /// entries of the rest that could not go in, and `unkept`.
    pub(crate) async fn bring_in_rest<G: Send + 'static>(
        &self,
        started: &Started,
        space_folder: &Path,
        rest: &[RestChange],
        unkept: &[String],
        queue: impl std::future::Future<Output = G>,
    ) -> (Option<BroughtBack>, usize) {
        let rest = without_folders_the_space_holds(space_folder, rest);
        if !rest.is_empty() || !unkept.is_empty() {
            write_left(&self.0.path, &mut self.record(started), &rest, unkept).await;
        }
        let Some(brought) = bring_back(&self.0.path, space_folder, &rest, queue).await else {
            return (None, rest.len() + unkept.len());
        };
        if brought.failed.is_empty() && unkept.is_empty() {
            self.done();
        } else {
            let left = left_of(space_folder, &rest, &brought.failed);
            write_left(&self.0.path, &mut self.record(started), &left, unkept).await;
        }
        let waits = brought.failed.len() + unkept.len();
        (Some(brought), waits)
    }

    /// The record of this folder, as it began at `started`.
    fn record(&self, started: &Started) -> Record {
        Record {
            version: 1,
            git_dir: self.0.repo.relative_git_dir(),
            first_tree: started.first_tree.clone(),
            nested_left_out: started.nested_left_out.clone(),
            walk: started.walk.as_ref().clone(),
            rest_left: None,
            keep_left: None,
        }
    }
}

/// What a turn changed in its folder.
#[derive(Debug, Default)]
pub(super) struct TurnChanges {
    /// The files a save sends, in path order: what differs between its first tree and its last, and
    /// what the walks tell of files both hold the same of.
    pub(crate) files: Vec<CodexFileDescriptor>,
    /// What the turn found at each of them, as the space's folder held it ([`BaseEntry`]).
    pub(crate) found: BTreeMap<String, BaseEntry>,
    /// Everything else, by path: what differs between its first walk and its last.
    pub(crate) rest: Vec<RestChange>,
    /// The files it changed that a save would send but for their names, which the origin's
    /// `/apply` refuses ([`name_refused`]), by git's own names, in path order: they go with the
    /// rest ([`RestChange::keep_beside`]), and the save names them.
    pub(crate) refused: Vec<String>,
    /// Whether git could not read how the folder ended. All the turn changed is in `rest` then.
    pub(crate) unread: bool,
}

/// A change of a turn's beyond the files a save sends: a file, a link or a folder that is new,
/// changed or gone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RestChange {
    pub(crate) path: String,
    /// What the turn left there; `None` when it left nothing.
    left: Option<WalkEntry>,
    /// What the turn found there, as the space's folder held it; `None` for nothing.
    found: Option<WalkEntry>,
    /// Whether it is a file a save would send, but for its name, for what one `/apply` takes or
    /// because git could not read how the folder ended, so it never goes onto a recovery ref either:
    /// where the space's folder changed it too, the turn's version is kept beside it
    /// ([`keep_beside`]). A record written before this field was added has none.
    #[serde(default)]
    keep_beside: bool,
}

async fn changes_in(
    repo: &TurnRepo,
    started: &Started,
    space_folder: &Path,
) -> Option<TurnChanges> {
    use crate::claude_code::saves::name_key;
    let folder = repo.work_tree.clone();
    let walked = tokio::task::spawn_blocking(move || walk_opened(&folder))
        .await
        .map_err(|error| anyhow!("the walk failed: {error}"))
        .flatten();
    let last_walk = match walked {
        Ok(walk) => walk,
        Err(error) => {
            tracing::warn!(?error, "a turn folder's changes could not be read");
            return None;
        }
    };
    let read = async {
        let walks = [started.walk.as_ref(), &last_walk];
        let nested = Nested::of(&walks, started.nested_left_out.clone());
        let (last_tree, nested) = snapshot(repo, nested).await?;
        let (mut files, mut refused) = changed_files(repo, &started.first_tree, &last_tree).await?;
        let last = tree_listing(repo, &last_tree).await?;
        // Of a nested repository that the last tree leaves out, the trees can still hold files: those
        // the space's own repository tracks, as last saved, and in the first tree those of one that
        // the turn made, or made unreadable, later. So neither tells what the turn changed there, and
        // its files are the walk's to bring in. What is under a link or a file the turn made of a
        // folder stays as the space holds it: git lists it as removed, and a read of it would go
        // through the link.
        // Git lists a file that the turn told it to ignore as removed too, but the file is there:
        // it is one of the rest now, as any file git ignores, and no save sends it. Where the walk
        // has no file of that name, the disk says so: git's name for one can differ from the walk's
        // in how an accent is written. One the turn renamed by letter case alone is on the disk
        // under its old name too, where the volume ignores case, but git has it under its new name:
        // that is no file git ignores.
        let names: HashSet<String> = last.keys().map(|path| name_key(path)).collect();
        let ignored_now = |path: &str| {
            let walked = || {
                last_walk
                    .get(path)
                    .is_some_and(|entry| entry.kind != EntryKind::Dir)
            };
            let on_the_disk = || {
                !names.contains(&name_key(path))
                    && under_folders(&repo.work_tree, path)
                    && std::fs::symlink_metadata(repo.work_tree.join(path))
                        .is_ok_and(|metadata| !metadata.is_dir())
            };
            !last.contains_key(path) && (walked() || on_the_disk())
        };
        // No save takes a link. One that the turn made, of a file too, changed or removed goes with
        // the rest, as a turn that ran in the space's folder leaves it there.
        let a_link = |path: &str| {
            last_walk
                .get(path)
                .or_else(|| started.walk.get(path))
                .is_some_and(|entry| entry.kind == EntryKind::Link)
        };
        let of_the_rest = |path: &str| nested.leaves_out(path) || ignored_now(path) || a_link(path);
        files.retain(|file| {
            !of_the_rest(&file.workspace_path)
                && under_folders(&repo.work_tree, &file.workspace_path)
        });
        refused.retain(|path| !of_the_rest(path) && under_folders(&repo.work_tree, path));
        let first = tree_listing(repo, &started.first_tree).await?;
        // Whatever either tree holds that a save could send is the trees' to tell; what the walks
        // add is the rest, unpublishable files among it.
        let mut tracked: HashSet<String> = first.keys().cloned().collect();
        tracked.extend(last.keys().cloned());
        tracked.retain(|path| a_save_sends(path) && !of_the_rest(path));
        let tracked: HashSet<&str> = tracked.iter().map(String::as_str).collect();
        let mut rest = rest_of(&started.walk, &last_walk, &tracked);
        let mut paths: Vec<String> = files
            .iter()
            .map(|file| file.workspace_path.clone())
            .collect();
        // Both trees hold the same of a file whose change git's conversions take back, as one of
        // line endings alone, and of one the index says not to look at (`git update-index
        // --assume-unchanged`) or not to be checked out, which the folder may not have held when the
        // turn began. The walks tell of those.
        let listed: HashSet<&str> = paths.iter().map(String::as_str).collect();
        let made = last_walk
            .keys()
            .filter(|path| !started.walk.contains_key(*path));
        let untold: Vec<String> = started
            .walk
            .keys()
            .chain(made)
            .filter(|path| {
                let (found, left) = (started.walk.get(*path), last_walk.get(*path));
                let a_file = |entry: &WalkEntry| entry.kind == EntryKind::File;
                tracked.contains(path.as_str())
                    && !listed.contains(path.as_str())
                    && (found.is_some_and(a_file) || left.is_some_and(a_file))
                    && !found
                        .zip(left)
                        .is_some_and(|(found, left)| left.same_as(found))
                    && under_folders(&repo.work_tree, path)
            })
            .cloned()
            .collect();
        paths.extend(untold.iter().cloned());
        let found = entries_in(repo, &first, &paths, space_folder, &started.walk).await?;
        for path in untold {
            let left = version_at(&repo.work_tree, &path);
            // A new time alone is no change.
            if version_oid(&left) == Some(found.get(&path).map(|entry| entry.oid.clone())) {
                continue;
            }
            let kind = match left {
                Version::Nothing => FileChangeKind::Deleted,
                _ if !found.contains_key(&path) => FileChangeKind::Created,
                _ => FileChangeKind::Changed,
            };
            files.push(changed_file(path, kind));
        }
        files.sort_by(|left, right| left.workspace_path.cmp(&right.workspace_path));
        keep_these_beside(&mut rest, &repo.work_tree, refused.clone()).await;
        Ok::<_, anyhow::Error>(TurnChanges {
            files,
            found,
            rest,
            refused,
            unread: false,
        })
    };
    match read.await {
        Ok(changes) => Some(changes),
        Err(error) => {
            // Git stops at one file it cannot read, such as one in another encoding than its
            // `.gitattributes` names, and would at each later start. No save takes anything then, and
            // all that the walks tell goes into the space's folder.
            tracing::warn!(
                ?error,
                "git could not read a turn folder's changes; all of them go with the rest"
            );
            let mut rest = rest_of(&started.walk, &last_walk, &HashSet::new());
            let files = rest
                .iter()
                .filter(|change| !left_out_unnamed(&change.path))
                .filter(|change| change.left.is_some_and(|left| left.kind == EntryKind::File))
                .map(|change| change.path.clone())
                .collect();
            keep_these_beside(&mut rest, &repo.work_tree, files).await;
            Some(TurnChanges {
                rest,
                unread: true,
                ..TurnChanges::default()
            })
        }
    }
}

/// Says of `rest` which of the turn's versions go beside the space's where the space's folder changed
/// the file too ([`RestChange::keep_beside`]): those of `files`, which a save would send but for
/// their names or git, unless one is Claude Code's own file or holds a Claude key, whose versions
/// nothing keeps (3.8).
async fn keep_these_beside(rest: &mut [RestChange], turn_folder: &Path, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    let kept_off = crate::claude_code::saves::kept_off_all(turn_folder, files.clone()).await;
    let beside: HashSet<&str> = files
        .iter()
        .zip(&kept_off)
        .filter(|(_, kept_off)| kept_off.is_none())
        .map(|(path, _)| path.as_str())
        .collect();
    for change in rest {
        change.keep_beside = beside.contains(change.path.as_str());
    }
}

/// What differs between two walks, beyond `tree_paths`, in path order: new, changed and gone
/// files and links, and new and gone folders.
fn rest_of(first: &Walk, last: &Walk, tree_paths: &HashSet<&str>) -> Vec<RestChange> {
    let mut rest = Vec::new();
    for (path, left) in last {
        if tree_paths.contains(path.as_str()) {
            continue;
        }
        let found = first.get(path).copied();
        if found.is_some_and(|found| found.same_as(left)) {
            continue;
        }
        rest.push(RestChange {
            path: path.clone(),
            left: Some(*left),
            found,
            keep_beside: false,
        });
    }
    for (path, found) in first {
        if !last.contains_key(path) && !tree_paths.contains(path.as_str()) {
            rest.push(RestChange {
                path: path.clone(),
                left: None,
                found: Some(*found),
                keep_beside: false,
            });
        }
    }
    rest.sort_by(|left, right| left.path.cmp(&right.path));
    rest
}

/// The changes at `paths` in `folder` since the turn began, as [`bring_back`] takes them: for
/// files the save leaves to go in as they are, such as Claude Code's own files (3.8).
pub(crate) fn rest_of_files(folder: &Path, paths: &[String], started: &Started) -> Vec<RestChange> {
    paths
        .iter()
        .filter_map(|path| {
            let left = std::fs::symlink_metadata(folder.join(path))
                .ok()
                .map(|metadata| WalkEntry::of(&metadata));
            let found = started.walk.get(path).copied();
            let same = match (left, found) {
                (Some(left), Some(found)) => left.same_as(&found),
                (None, None) => true,
                _ => false,
            };
            (!same).then(|| RestChange {
                path: path.clone(),
                left,
                found,
                keep_beside: false,
            })
        })
        .collect()
}

/// [`rest_of_files`] for the files [`past_room`] took out of a save or a put: where the space's
/// folder changed one too, the turn's version is kept beside it ([`RestChange::keep_beside`]).
pub(crate) fn rest_past_room(
    folder: &Path,
    paths: &[String],
    started: &Started,
) -> Vec<RestChange> {
    let mut rest = rest_of_files(folder, paths, started);
    for change in &mut rest {
        change.keep_beside = true;
    }
    rest
}

/// `rest` without each folder the turn made that `space_folder` already holds as a folder, not as
/// a link nor under one ([`under_folders`]): the save, a put or the copies of what is under it
/// ([`left_of`]) made it there, or the space did. While the space's folder holds it, such an entry
/// does nothing ([`bring_back_locked`]), so a rest that goes in at once goes in the same without
/// it. A rest that waits ([`TurnFolder::bring_in_rest`], [`recover`]) would otherwise clone the
/// whole folder in at a later start, after the space removed it, with files that went in before.
/// What is under the folder stays, and goes in one entry at a time. A rest this leaves empty is
/// done at once, without a wait.
fn without_folders_the_space_holds(space_folder: &Path, rest: &[RestChange]) -> Vec<RestChange> {
    rest.iter()
        .filter(|change| {
            let made = change.found.is_none()
                && change.left.is_some_and(|left| left.kind == EntryKind::Dir);
            !(made
                && under_folders(space_folder, &change.path)
                && std::fs::symlink_metadata(space_folder.join(&change.path))
                    .is_ok_and(|metadata| metadata.is_dir()))
        })
        .cloned()
        .collect()
}

/// Whether nothing above `path` in `space_folder` is a link or a file: each folder above it is a
/// folder there, up to one that is missing, which bringing it in makes, or that cannot be read,
/// where bringing it in fails. What goes in at `path` then stays in the space's folder.
pub(crate) fn under_folders(space_folder: &Path, path: &str) -> bool {
    let Some((parents, _)) = path.rsplit_once('/') else {
        return true;
    };
    let mut above = space_folder.to_path_buf();
    for name in parents.split('/') {
        above.push(name);
        match std::fs::symlink_metadata(&above) {
            Ok(metadata) if metadata.is_dir() => {}
            Ok(_) => return false,
            Err(_) => return true,
        }
    }
    true
}

/// `name` as a folder name: letters, digits, `-` and `_` only, at most 64 of them, `turn` when
/// none is left.
fn folder_name(name: &str) -> String {
    let name: String = name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
        .take(64)
        .collect();
    if name.is_empty() {
        "turn".to_string()
    } else {
        name
    }
}

/// The first of `name`, `name-2`, … `name-9` under `root` that no turn of this process holds, now
/// taken; past those, `name` with a suffix of its own, so names held by folders that stay never
/// stop a turn.
fn take_a_name(root: &Path, name: &str) -> PathBuf {
    let mut in_use = IN_USE.lock();
    for index in 1..=MAX_NAMES {
        let candidate = if index == 1 {
            root.join(name)
        } else {
            root.join(format!("{name}-{index}"))
        };
        if in_use.insert(candidate.clone()) {
            return candidate;
        }
    }
    let candidate = root.join(format!("{name}-{}", Uuid::new_v4().simple()));
    in_use.insert(candidate.clone());
    candidate
}

/// The tree of the folder's files as they are now ([`snapshot_tree`]), and `nested` as it was read.
/// Where git fails with the nested repositories it is to read, for a file it cannot read or more of
/// them than it reads in time, the tree leaves those out too, so the turn can still begin, and what
/// it changed elsewhere can still be saved.
async fn snapshot(repo: &TurnRepo, mut nested: Nested) -> Result<(String, Nested)> {
    match snapshot_tree(repo, &nested).await {
        Err(error) if !nested.read.is_empty() => {
            tracing::warn!(
                ?error,
                "a turn folder's nested repositories could not be read; their files go with the rest"
            );
            nested.left_out.append(&mut nested.read);
            Ok((snapshot_tree(repo, &nested).await?, nested))
        }
        tree => Ok((tree?, nested)),
    }
}

/// The tree of the folder's files as they are now, by `repo`: what `git add -A` stages into an
/// index of its own, a copy of the repository's, so the files the repository ignores stay out,
/// written into the repository's objects. Neither the repository's index nor its HEAD moves.
async fn snapshot_tree(repo: &TurnRepo, nested: &Nested) -> Result<String> {
    let scratch = tempfile::Builder::new()
        .prefix("instafy-turn-snapshot-")
        .tempdir()
        .context("no scratch folder for the snapshot's index")?;
    let index = scratch.path().join("index");
    // The repository's own index, when it has one, so only files that changed are read again.
    let own_index = repo.git_dir.join("index");
    if own_index.is_file() {
        let (from, to) = (own_index, index.clone());
        tokio::task::spawn_blocking(move || copy_index(&from, &to))
            .await?
            .context("the repository's index could not be copied")?;
    } else {
        repo.output(&["read-tree", "--empty"], Some(&index), "read-tree")
            .await?;
    }
    // Git reads the files of a nested repository once its index holds an entry there. What the index
    // holds at the folder itself gives way to it: a file that was there, or what the turn's own
    // `git add` of the folder made of it.
    let entries: Vec<String> = nested
        .read
        .iter()
        .map(|folder| origin_http_server::workspace_git::nested_folder_entry(folder))
        .collect();
    if !entries.is_empty() {
        let mut args = vec!["update-index", "--add", "--replace"];
        for entry in &entries {
            args.extend(["--cacheinfo", entry.as_str()]);
        }
        repo.output(&args, Some(&index), "update-index").await?;
    }
    take_submodules_out(repo, scratch.path(), &index).await?;
    // The runtime's own `.instafy/` (its logs, its staging, the controller's pages) is never a
    // turn's to save (`is_reserved_path`), so it is not read at all. Nor is a nested repository of
    // [`Nested::left_out`].
    //
    // Nor are the folders no save sends a file of ([`a_save_sends`]), such as `node_modules`: git
    // would read each of their files whole and store it, tens of thousands of them, before Claude
    // Code starts and again after it ends, and the walk brings what changed there anyway. The
    // pattern is the publish policy's own rule, letter case included: what it left out beyond that
    // would be in neither part of the turn's changes.
    let excluded: Vec<String> = std::iter::once(".instafy")
        .chain(nested.left_out.iter().map(String::as_str))
        .flat_map(left_out_of_add)
        .chain(
            origin_http_server::publish_policy::unpublished_folders()
                .iter()
                .map(|folder| format!(":(top,glob,exclude)**/{folder}/**")),
        )
        .collect();
    // Git writes what it reads into one pack, uncompressed. An object file for each takes it about
    // twice as long, and the folder's repository goes with the folder.
    let mut args = vec![
        "-c",
        "core.bigFileThreshold=1",
        "-c",
        "core.compression=0",
        "add",
        "-A",
        "--",
        ".",
    ];
    args.extend(excluded.iter().map(String::as_str));
    repo.output(&args, Some(&index), "add").await?;
    let tree = repo
        .output(&["write-tree"], Some(&index), "write-tree")
        .await?;
    let tree = String::from_utf8(tree)?.trim().to_string();
    if tree.is_empty() || !tree.chars().all(|character| character.is_ascii_hexdigit()) {
        bail!("git write-tree gave no tree id");
    }
    Ok(tree)
}

/// The pathspecs that leave `folder` and all that is in it out of a `git add`. Git refuses a path in
/// a folder it ignores, in a submodule or under a link, even one to leave out, and then the turn has
/// no tree. It asks that only of the part of a path before its first wildcard, and a backslash counts
/// as one: so the first character has one, which stands for that character alone.
fn left_out_of_add(folder: &str) -> [String; 2] {
    let mut path = String::from(":(top,glob,exclude)");
    for (at, character) in folder.char_indices() {
        if at == 0 || matches!(character, '*' | '?' | '[' | '\\') {
            path.push('\\');
        }
        path.push(character);
    }
    let inside = format!("{path}/**");
    [path, inside]
}

/// What a tree held at a path, as a turn folder's save reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BaseEntry {
    /// The blob id of the file's bytes as the folder held them ([`entries_in`]), which is what the
    /// origin compares an `expected` id with.
    pub(crate) oid: String,
    /// The blob's id in the repository, from which [`working_bytes`] reads it again.
    tree_oid: String,
    /// Whether it is a link (mode 120000), which a save never sends.
    pub(crate) link: bool,
    /// Whether it has the mark that makes a script runnable (mode 100755).
    pub(crate) runnable: bool,
}

/// What changed between the trees `from` and `to` of `repo`, as the files a save sends: created,
/// changed or deleted, by folder-relative path, in path order, with the paths a save never sends
/// left out (as `status_delta_files_for_checkpoint` leaves them out), and nested repositories
/// (gitlinks), whose files go back with the rest of the turn's changes. With them, the changed
/// paths left out only for their names ([`name_refused`]).
async fn changed_files(
    repo: &TurnRepo,
    from: &str,
    to: &str,
) -> Result<(Vec<CodexFileDescriptor>, Vec<String>)> {
    let listed = repo
        .output(
            &["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to],
            None,
            "diff-tree",
        )
        .await?;
    Ok(files_of_raw_diff(&listed))
}

/// The files of `git diff-tree -z --raw` output, and the paths of it left out only for their names
/// ([`name_refused`]), as git names them, in path order.
fn files_of_raw_diff(listed: &[u8]) -> (Vec<CodexFileDescriptor>, Vec<String>) {
    let mut fields = listed
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty());
    let mut files = Vec::new();
    let mut refused = Vec::new();
    while let (Some(meta), Some(path)) = (fields.next(), fields.next()) {
        let Ok(meta) = std::str::from_utf8(meta) else {
            continue;
        };
        let Ok(path) = std::str::from_utf8(path) else {
            continue;
        };
        // `:<old mode> <new mode> <old oid> <new oid> <status>`
        let parts: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        let [old_mode, new_mode, _, _, status] = parts.as_slice() else {
            continue;
        };
        if *old_mode == "160000" || *new_mode == "160000" {
            continue;
        }
        let kind = match status.chars().next() {
            Some('A') => FileChangeKind::Created,
            Some('D') => FileChangeKind::Deleted,
            _ => FileChangeKind::Changed,
        };
        // Judged by git's own name, before anything trims it or turns a `\` into a `/`: a name that
        // would change on the way is another file's.
        if !a_save_sends(path) {
            if name_refused(path) {
                refused.push(path.to_string());
            }
            continue;
        }
        let Some(sanitized) = super::sanitize_relative_workspace_path(path) else {
            continue;
        };
        let path = sanitized.to_string_lossy().replace('\\', "/");
        files.push(changed_file(path, kind));
    }
    files.sort_by(|left, right| left.workspace_path.cmp(&right.workspace_path));
    refused.sort();
    (files, refused)
}

/// Whether a save may send `path`, a folder-relative path: never one it leaves out unnamed
/// ([`left_out_unnamed`]), nor one whose name the origin's `/apply` refuses ([`name_refused`]).
fn a_save_sends(path: &str) -> bool {
    !left_out_unnamed(path) && origin_http_server::apply::manifest_takes(path)
}

/// Whether a save leaves `path` out without naming it: a reserved or an unpublishable path, as
/// `status_delta_files_for_checkpoint` leaves them out, so build output and secrets stay unnamed.
fn left_out_unnamed(path: &str) -> bool {
    path.is_empty()
        || origin_http_server::paths::is_reserved_path(path)
        || origin_http_server::publish_policy::is_unpublishable(path)
}

/// Whether a save would send `path` but for its name, which the origin's `/apply` refuses (a `:`,
/// a trailing dot or space, a Windows device name) and with it the whole save. Such a file goes
/// into the space's folder with the rest, as it is, and the save names it.
fn name_refused(path: &str) -> bool {
    !left_out_unnamed(path) && !origin_http_server::apply::manifest_takes(path)
}

/// A file a turn changed, as its save and its reply list it.
fn changed_file(path: String, kind: FileChangeKind) -> CodexFileDescriptor {
    let raw = match kind {
        FileChangeKind::Created => serde_json::json!({ "type": "created" }),
        FileChangeKind::Deleted => serde_json::json!({ "type": "deleted" }),
        _ => serde_json::json!({ "type": "changed" }),
    };
    CodexFileDescriptor {
        path: path.clone(),
        workspace_path: path,
        label: None,
        description: None,
        mime_type: None,
        content: None,
        content_base64: None,
        change: Some(FileChangeDescriptor {
            kind,
            lines: Vec::new(),
            raw,
        }),
    }
}

/// Every file and link the tree `tree` of `repo` holds, by path: its mode and its blob's id.
async fn tree_listing(repo: &TurnRepo, tree: &str) -> Result<BTreeMap<String, (String, String)>> {
    let listed = repo
        .output(
            &["ls-tree", "-r", "-z", "--full-tree", tree],
            None,
            "ls-tree",
        )
        .await?;
    let mut listing = BTreeMap::new();
    for line in listed
        .split(|byte| *byte == 0)
        .filter(|line| !line.is_empty())
    {
        let Ok(line) = std::str::from_utf8(line) else {
            continue;
        };
        let Some((meta, path)) = line.split_once('\t') else {
            continue;
        };
        let mut meta = meta.split(' ');
        let (Some(mode), Some("blob"), Some(oid)) = (meta.next(), meta.next(), meta.next()) else {
            continue;
        };
        listing.insert(path.to_string(), (mode.to_string(), oid.to_string()));
    }
    Ok(listing)
}

/// What the turn found at each of `paths`: an entry for a file or a link, none for a path that was
/// neither, nor for a file that only git's index held: one it is told not to look at, or that is not
/// checked out. A file that `space_folder` still holds by its size and time in `walk`, the first one,
/// is the very one the turn found. Of any other, `listing` has what git stored, the first tree's
/// ([`tree_listing`]), and reading that back through git's conversions does not always give the bytes
/// it was: a file with CRLF line endings that git is to store with LF comes back with LF.
async fn entries_in(
    repo: &TurnRepo,
    listing: &BTreeMap<String, (String, String)>,
    paths: &[String],
    space_folder: &Path,
    walk: &Walk,
) -> Result<BTreeMap<String, BaseEntry>> {
    use crate::claude_code::saves::name_key;
    let mut names: Option<HashSet<String>> = None;
    let mut entries = BTreeMap::new();
    for path in paths {
        let stored = listing.get(path);
        // Git's name for a file that was there can differ from the walk's in how an accent is
        // written, or in letter case.
        if stored.is_some() && !walk.contains_key(path) {
            let names =
                names.get_or_insert_with(|| walk.keys().map(|name| name_key(name)).collect());
            if !names.contains(&name_key(path)) {
                continue;
            }
        }
        let link = stored.is_some_and(|(mode, _)| mode == "120000");
        let in_the_space = (!link)
            .then(|| oid_if_untouched(space_folder, path, walk))
            .flatten();
        let oid = match (&in_the_space, stored) {
            (Some(oid), _) => oid.clone(),
            (None, Some((_, tree_oid))) if link => tree_oid.clone(),
            (None, Some((_, tree_oid))) => {
                let bytes = working_bytes(repo, tree_oid, path).await?;
                origin_http_server::workspace_git::blob_oid(&bytes)
            }
            (None, None) => continue,
        };
        let tree_oid = stored.map_or_else(|| oid.clone(), |(_, tree_oid)| tree_oid.clone());
        entries.insert(
            path.clone(),
            BaseEntry {
                oid,
                tree_oid,
                link,
                runnable: stored.is_some_and(|(mode, _)| mode == "100755"),
            },
        );
    }
    Ok(entries)
}

/// The blob id of the file at `path` in `space_folder`, if it is still the one that `walk` found
/// there when the turn began, by its size and modification time.
fn oid_if_untouched(space_folder: &Path, path: &str, walk: &Walk) -> Option<String> {
    let found = walk.get(path)?;
    let oid = version_oid(&version_at(space_folder, path))??;
    // Looked at after the read: a write in between gave the file a new time.
    let now = WalkEntry::of(&std::fs::symlink_metadata(space_folder.join(path)).ok()?);
    now.same_as(found).then_some(oid)
}

/// The bytes of the blob `oid` as the folder held them at `path`: with the line endings and the
/// encoding its attributes ask for, which `git add` took from them, else as stored. No filter
/// program runs for either.
async fn working_bytes(repo: &TurnRepo, oid: &str, path: &str) -> Result<Vec<u8>> {
    let path_arg = format!("--path={path}");
    match repo
        .output(
            &["cat-file", "--filters", &path_arg, oid],
            None,
            "cat-file --filters",
        )
        .await
    {
        Ok(bytes) => Ok(bytes),
        Err(_) => {
            repo.output(&["cat-file", "blob", oid], None, "cat-file")
                .await
        }
    }
}

/// What a turn folder's save sends, and what it keeps aside.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct MergePlan {
    /// Files to write, with the bytes the space's folder gets.
    pub(crate) writes: Vec<(String, Vec<u8>)>,
    /// Files to remove.
    pub(crate) deletes: Vec<String>,
    /// What the space's folder must hold at each path written or removed: the blob id the plan
    /// read there, or `None` for nothing (the origin's `expected`).
    pub(crate) expected: BTreeMap<String, Option<String>>,
    /// The paths among them whose content is a merge of the turn's change and the space's.
    pub(crate) merged: Vec<String>,
    /// The paths the turn changed that the space's folder changed too, where the two could not
    /// be merged: the space keeps its version, and the turn's is kept aside.
    pub(crate) kept: Vec<String>,
}

/// One version of a path: a file's bytes, nothing, or something no save sends (a link, a folder,
/// a file that cannot be read).
#[derive(Debug, PartialEq, Eq)]
enum Version {
    File(Vec<u8>),
    Nothing,
    Other,
}

fn version_at(folder: &Path, path: &str) -> Version {
    // A read under a link would be of what the link points to.
    if !under_folders(folder, path) {
        return Version::Other;
    }
    let absolute = folder.join(path);
    match std::fs::symlink_metadata(&absolute) {
        Ok(metadata) if metadata.is_file() => match std::fs::read(&absolute) {
            Ok(bytes) => Version::File(bytes),
            Err(_) => Version::Other,
        },
        Ok(_) => Version::Other,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Version::Nothing,
        Err(_) => Version::Other,
    }
}

/// The blob id a version has, as the origin reads one; `None` for nothing.
fn version_oid(version: &Version) -> Option<Option<String>> {
    match version {
        Version::File(bytes) => Some(Some(origin_http_server::workspace_git::blob_oid(bytes))),
        Version::Nothing => Some(None),
        Version::Other => None,
    }
}

/// Plans a turn folder's save (11.23): for each of `files` the turn changed, its version in the
/// turn's folder, what the turn found there (`found`), and what `space_folder` holds now.
/// - The space still holds what the turn found: the turn's version goes, with that as expected.
/// - The space already holds the turn's version: nothing goes.
/// - The space changed it too, and all three are text: they merge three ways (`git merge-file`).
///   A clean merge goes, with the space's version now as expected.
/// - Anything else (lines both changed, a binary file, one side removed it, a link, a merge that
///   could not run) is kept.
pub(super) async fn plan_merge(
    turn_folder: &TurnFolder,
    space_folder: &Path,
    files: &[CodexFileDescriptor],
    found: &BTreeMap<String, BaseEntry>,
    agent: &str,
) -> Result<MergePlan> {
    let repo = &turn_folder.0.repo;
    let mut plan = MergePlan::default();
    for file in files {
        if file.is_read_reference() {
            continue;
        }
        let path = file.workspace_path.clone();
        let theirs = version_at(turn_folder.path(), &path);
        let current = version_at(space_folder, &path);
        let base = found.get(&path);
        if base.is_some_and(|entry| entry.link)
            || matches!(theirs, Version::Other)
            || matches!(current, Version::Other)
        {
            plan.kept.push(path);
            continue;
        }
        let found_oid = base.map(|entry| entry.oid.clone());
        let current_oid = version_oid(&current).flatten();
        if current_oid == found_oid {
            match theirs {
                Version::File(bytes) => plan.writes.push((path.clone(), bytes)),
                Version::Nothing if matches!(current, Version::Nothing) => continue,
                Version::Nothing => plan.deletes.push(path.clone()),
                Version::Other => unreachable!("kept above"),
            }
            plan.expected.insert(path, found_oid);
            continue;
        }
        if theirs == current {
            continue;
        }
        let (Version::File(ours), Version::File(other), Some(base)) = (&current, &theirs, base)
        else {
            plan.kept.push(path);
            continue;
        };
        let merged = match working_bytes(repo, &base.tree_oid, &path).await {
            Ok(found_bytes) => merge_three_ways(ours, &found_bytes, other, agent).await,
            Err(error) => Err(error),
        };
        match merged {
            // A Claude key the space's version holds by now stays on this computer (3.8): the
            // space keeps its file, and the turn's version is kept.
            Ok(Some(merged)) if crate::claude_code::saves::holds_claude_token(&merged) => {
                plan.kept.push(path);
            }
            Ok(Some(merged)) => {
                plan.writes.push((path.clone(), merged));
                plan.expected.insert(path.clone(), current_oid);
                plan.merged.push(path);
            }
            Ok(None) => plan.kept.push(path),
            Err(error) => {
                tracing::warn!(?error, %path, "a merge could not run; the space keeps its version");
                plan.kept.push(path);
            }
        }
    }
    Ok(plan)
}

/// Whether `bytes` read as text a line merge can take: no NUL byte, and UTF-8.
fn is_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

/// `ours` (the space's version now) and `theirs` (the turn's), both changed from `found`, merged
/// by `git merge-file`; `None` when lines both changed, or any of them is not text.
async fn merge_three_ways(
    ours: &[u8],
    found: &[u8],
    theirs: &[u8],
    agent: &str,
) -> Result<Option<Vec<u8>>> {
    if !(is_text(ours) && is_text(found) && is_text(theirs)) {
        return Ok(None);
    }
    let scratch = tempfile::Builder::new()
        .prefix("instafy-turn-merge-")
        .tempdir()
        .context("no scratch folder for a merge")?;
    let [ours_path, found_path, theirs_path] =
        ["space", "found", "turn"].map(|name| scratch.path().join(name));
    for (path, bytes) in [
        (&ours_path, ours),
        (&found_path, found),
        (&theirs_path, theirs),
    ] {
        tokio::fs::write(path, bytes)
            .await
            .context("a merge's version could not be written")?;
    }
    let label = format!("@{}", folder_name(agent));
    // The merge reads three files and no repository: git looks for none above the scratch
    // folder, and for no settings of the person's own.
    let mut command = tokio::process::Command::from(crate::git_env::pinned_in(scratch.path()));
    command
        .args(["merge-file", "-p", "-q", "-L", "space", "-L", "found", "-L"])
        .arg(&label)
        .args([&ours_path, &found_path, &theirs_path])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(GIT_TIMEOUT, command.output())
        .await
        .map_err(|_| anyhow!("git merge-file took too long"))?
        .context("git merge-file did not run")?;
    match output.status.code() {
        Some(0) => Ok(Some(output.stdout)),
        Some(code) if (1..=127).contains(&code) => Ok(None),
        _ => bail!(
            "git merge-file failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ),
    }
}

/// What [`bring_back`] did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct BroughtBack {
    /// The paths it brought into the space's folder (written, made or removed).
    pub(crate) put: Vec<String>,
    /// The paths the space's folder changed since the turn began, which it left as they are, and
    /// the paths under a link or a file there, or under a folder the turn made, or made a link or a
    /// file, that stayed out.
    pub(crate) changed_meanwhile: Vec<String>,
    /// The files that stayed out where no recovery ref keeps them ([`RestChange::keep_beside`]),
    /// whose turn's versions it kept beside them instead, each with its copy's path, sorted.
    pub(crate) kept_beside: Vec<(String, String)>,
    /// The paths it meant to bring in but could not copy (a full disk, a folder it may not write
    /// in), and those whose turn's versions it could not keep beside them, sorted: they wait in
    /// the turn's folder.
    pub(crate) failed: Vec<String>,
}

/// Brings `rest`, the turn's changes beyond the files a save sends, from its folder into
/// `space_folder`, under the space's apply lock: each where the space's folder still holds what
/// the turn found there, as a turn that ran there would have left it, and never through a link or
/// a file of the space's folder ([`under_folders`]). A new folder goes in whole; a file or a link
/// is copied in; what the turn removed is removed, a folder once it is empty. A file no recovery
/// ref can keep that stays out keeps the turn's version beside it ([`stays_out`]). What it cannot
/// copy is [`BroughtBack::failed`]. It waits up to [`SPACE_LOCK_WAIT`] in all: behind `queue` first
/// (this process's origin's own writes, `TurnFolders::queue`), then for the lock. `None` when the
/// folder stayed busy or locked, so nothing went in.
pub(crate) async fn bring_back<G: Send + 'static>(
    turn_folder: &Path,
    space_folder: &Path,
    rest: &[RestChange],
    queue: impl std::future::Future<Output = G>,
) -> Option<BroughtBack> {
    if rest.is_empty() {
        return Some(BroughtBack::default());
    }
    let deadline = tokio::time::Instant::now() + SPACE_LOCK_WAIT;
    let Ok(queued) = tokio::time::timeout_at(deadline, queue).await else {
        tracing::warn!("the origin kept the space's folder busy; a turn's other changes wait");
        return None;
    };
    let wait = deadline.saturating_duration_since(tokio::time::Instant::now());
    let (turn_folder, space_folder, rest) = (
        turn_folder.to_path_buf(),
        space_folder.to_path_buf(),
        rest.to_vec(),
    );
    tokio::task::spawn_blocking(move || {
        let _queued = queued;
        let lock = match origin_http_server::acquire_workspace_apply_lock_within(
            &space_folder,
            wait,
        ) {
            Ok(Some(lock)) => lock,
            Ok(None) => {
                tracing::warn!("the space's folder stayed locked; a turn's other changes wait");
                return None;
            }
            Err(error) => {
                tracing::warn!(%error, "the space's folder could not be locked; a turn's other changes wait");
                return None;
            }
        };
        let brought = bring_back_locked(&turn_folder, &space_folder, &rest);
        drop(lock);
        Some(brought)
    })
    .await
    .ok()
    .flatten()
}

fn bring_back_locked(turn_folder: &Path, space_folder: &Path, rest: &[RestChange]) -> BroughtBack {
    let mut brought = BroughtBack::default();
    // Folders the turn made, which went in whole: nothing under them is looked at again. And
    // folders it left, or made a link or a file, that stayed out as changed meanwhile: what is
    // under them, or was, stays out too.
    let mut moved_whole: Vec<String> = Vec::new();
    let mut stayed_out: Vec<String> = Vec::new();
    let under = |path: &str, folders: &[String]| {
        folders.iter().any(|folder| {
            path.starts_with(folder.as_str()) && path[folder.len()..].starts_with('/')
        })
    };
    for change in rest.iter().filter(|change| change.left.is_some()) {
        if under(&change.path, &moved_whole) {
            continue;
        }
        if under(&change.path, &stayed_out) || !under_folders(space_folder, &change.path) {
            stays_out(turn_folder, space_folder, change, &mut brought);
            continue;
        }
        let left = change.left.expect("filtered");
        let source = turn_folder.join(&change.path);
        let target = space_folder.join(&change.path);
        let current = std::fs::symlink_metadata(&target)
            .ok()
            .map(|metadata| WalkEntry::of(&metadata));
        if left.kind == EntryKind::Dir {
            match current {
                Some(entry) if entry.kind == EntryKind::Dir => {}
                None if change.found.is_none() => {
                    // A folder the turn made: it goes in whole.
                    if clone_into(&source, &target).is_ok() {
                        brought.put.push(change.path.clone());
                        moved_whole.push(change.path.clone());
                    } else {
                        brought.failed.push(change.path.clone());
                    }
                }
                _ => {
                    brought.changed_meanwhile.push(change.path.clone());
                    stayed_out.push(change.path.clone());
                }
            }
            continue;
        }
        let unchanged = match (current, change.found) {
            (None, None) => true,
            (Some(current), Some(found)) => current.same_as(&found),
            _ => false,
        };
        // A folder the space's folder still holds, which the turn made a file or a link, cannot
        // take one in its place: it stays, with what is in it.
        let folder_there = current.is_some_and(|current| current.kind == EntryKind::Dir);
        if folder_there {
            stayed_out.push(change.path.clone());
        }
        if !unchanged || left.kind == EntryKind::Other || folder_there {
            stays_out(turn_folder, space_folder, change, &mut brought);
            continue;
        }
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if replace_with_clone(&source, &target).is_ok() {
            brought.put.push(change.path.clone());
        } else {
            brought.failed.push(change.path.clone());
        }
    }
    // What the turn removed, deepest first, so a folder is empty by the time it goes.
    let mut removed: Vec<&RestChange> =
        rest.iter().filter(|change| change.left.is_none()).collect();
    removed.sort_by(|left, right| right.path.cmp(&left.path));
    for change in removed {
        let target = space_folder.join(&change.path);
        let Some(found) = change.found else {
            continue;
        };
        // Under a link or a file the turn made of a folder, it stays with that folder, whether git
        // sees the link or the rest holds it.
        if under(&change.path, &stayed_out)
            || !under_folders(turn_folder, &change.path)
            || !under_folders(space_folder, &change.path)
        {
            brought.changed_meanwhile.push(change.path.clone());
            continue;
        }
        // Gone from the turn's folder too, and not only from the walk. The turn did not remove what
        // is still there under a name in another letter case. One in a folder that could not be read,
        // nor opened ([`walk_opened`]), stays as well, and is named: the turn may have changed it
        // there.
        match std::fs::symlink_metadata(turn_folder.join(&change.path)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => continue,
            Err(_) => {
                brought.changed_meanwhile.push(change.path.clone());
                continue;
            }
        }
        let current = std::fs::symlink_metadata(&target)
            .ok()
            .map(|metadata| WalkEntry::of(&metadata));
        match current {
            None => {}
            Some(current) if current.same_as(&found) => {
                let gone = if current.kind == EntryKind::Dir {
                    std::fs::remove_dir(&target)
                } else {
                    std::fs::remove_file(&target)
                };
                if gone.is_ok() {
                    brought.put.push(change.path.clone());
                } else {
                    brought.changed_meanwhile.push(change.path.clone());
                }
            }
            Some(_) => brought.changed_meanwhile.push(change.path.clone()),
        }
    }
    brought.put.sort();
    brought.changed_meanwhile.sort();
    brought.kept_beside.sort();
    brought.failed.sort();
    brought
}

/// Notes `change`, a change of the turn's that stays out of the space's folder, which changed what
/// the turn found there, or holds a link, a file or another kind of entry above it or in its place
/// ([`BroughtBack::changed_meanwhile`]). A file the turn left that no recovery ref can keep
/// ([`RestChange::keep_beside`]) keeps its version beside the space's instead ([`keep_beside`]):
/// that counts as brought where the space's folder holds those bytes already, and as failed, so
/// the turn's folder waits for the next start, where the version cannot be kept.
fn stays_out(
    turn_folder: &Path,
    space_folder: &Path,
    change: &RestChange,
    brought: &mut BroughtBack,
) {
    let path = change.path.clone();
    let a_file = change.left.is_some_and(|left| left.kind == EntryKind::File);
    if !(change.keep_beside && a_file) {
        brought.changed_meanwhile.push(path);
        return;
    }
    match keep_beside(turn_folder, space_folder, &path) {
        Beside::Same => brought.put.push(path),
        Beside::Kept(copy) => brought.kept_beside.push((path, copy)),
        Beside::Nothing => brought.changed_meanwhile.push(path),
        Beside::Unkept => brought.failed.push(path),
    }
}

/// What became of the turn's version of a file [`keep_beside`] was given.
enum Beside {
    /// The space's folder holds the same bytes already.
    Same,
    /// It is beside the file, at this path of the space's folder.
    Kept(String),
    /// The turn left no regular file there, so there is no version to keep.
    Nothing,
    /// It could not be read or copied, or its copy would go under a link or a file of the space's
    /// folder.
    Unkept,
}

/// Keeps the turn's version of `path`, a file that stays out of the space's folder where no
/// recovery ref can keep it ([`RestChange::keep_beside`]), as a clone beside the space's own, named
/// as every kept copy is ([`kept_copy_name`]). As the other copies beside a file
/// (`keep_turn_folder_versions`): the source is a regular file, and a link there is never
/// followed; nothing is copied where the space's folder holds those bytes, both read without
/// following a link; and the copy's own path has no link or file of the space's folder above it
/// ([`under_folders`]), a missing folder there made first. It goes in through a name of its own,
/// and under its name only where nothing holds that name ([`copy_beside`]).
fn keep_beside(turn_folder: &Path, space_folder: &Path, path: &str) -> Beside {
    if !under_folders(turn_folder, path) {
        return Beside::Nothing;
    }
    let source = turn_folder.join(path);
    match std::fs::symlink_metadata(&source) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Beside::Nothing,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Beside::Nothing,
        Err(_) => return Beside::Unkept,
    }
    if under_folders(space_folder, path)
        && same_bytes(&source, &space_folder.join(path)).unwrap_or(false)
    {
        return Beside::Same;
    }
    // Beside the file even in a space whose origin keeps history: only the versions of files a
    // save or a put sent go onto its `conflict` recovery ref (`keep_turn_folder_versions`), and
    // no `/apply` takes this one, by its name or past what one takes.
    let copy = kept_copy_name(space_folder, path);
    let target = space_folder.join(&copy);
    if !under_folders(space_folder, &copy) {
        return Beside::Unkept;
    }
    let made = match target.parent() {
        Some(parent) => std::fs::create_dir_all(parent).map_err(anyhow::Error::from),
        None => Ok(()),
    }
    .and_then(|()| copy_beside(&source, &target));
    match made {
        Ok(()) => Beside::Kept(copy),
        Err(error) => {
            tracing::warn!(
                ?error,
                "a turn's version could not be kept beside the space's"
            );
            Beside::Unkept
        }
    }
}

/// Whether `source` and `target` are regular files with the same bytes, each opened without
/// following a link, as `file_bytes` reads one, and compared a part at a time.
fn same_bytes(source: &Path, target: &Path) -> std::io::Result<bool> {
    use std::io::Read as _;
    let open = |path: &Path| -> std::io::Result<Option<std::fs::File>> {
        if !std::fs::symlink_metadata(path)?.is_file() {
            return Ok(None);
        }
        let file = crate::claude_code::saves::open_without_following(path)?;
        Ok(file.metadata()?.is_file().then_some(file))
    };
    let (Some(mut ours), Some(mut theirs)) = (open(source)?, open(target)?) else {
        return Ok(false);
    };
    if ours.metadata()?.len() != theirs.metadata()?.len() {
        return Ok(false);
    }
    const PART: u64 = 256 * 1024;
    let (mut our_part, mut their_part) = (Vec::new(), Vec::new());
    loop {
        our_part.clear();
        their_part.clear();
        (&mut ours).take(PART).read_to_end(&mut our_part)?;
        (&mut theirs).take(PART).read_to_end(&mut their_part)?;
        if our_part != their_part {
            return Ok(false);
        }
        if our_part.is_empty() {
            return Ok(true);
        }
    }
}

/// `source`, a regular file, copied to `target`, which nothing may hold, not even a link: first
/// to a name of its own beside `target` ([`copy_new`]), then linked in as `target`, which fails
/// wherever anything holds that name. So no link is followed there, and the space's folder never
/// holds half of it. The name of its own goes either way.
fn copy_beside(source: &Path, target: &Path) -> Result<()> {
    let staged = staged_beside(target);
    let made = copy_new(source, &staged).and_then(|()| {
        // A clone of a link is the link: only a regular file goes in.
        if !std::fs::symlink_metadata(&staged)?.is_file() {
            bail!("{} is not a regular file", source.display());
        }
        Ok(std::fs::hard_link(&staged, target)?)
    });
    remove(&staged);
    made
}

/// `source`, a regular file, copied to `target`, which must not exist: a clone where one can be
/// made, which follows no link at `source` ([`clone_tree`]), else its bytes, read through a handle
/// that follows no link, into a file made new.
fn copy_new(source: &Path, target: &Path) -> Result<()> {
    if clone_tree(source, target).is_ok() {
        return Ok(());
    }
    let mut from = crate::claude_code::saves::open_without_following(source)?;
    if !from.metadata()?.is_file() {
        bail!("{} is not a regular file", source.display());
    }
    let mut to = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    std::io::copy(&mut from, &mut to)?;
    Ok(())
}

/// `source` cloned to `target`, which must not exist: a whole folder, a file or a link.
fn clone_into(source: &Path, target: &Path) -> Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    clone_tree(source, target).or_else(|_| copy_plainly(source, target))
}

/// `source` copied to `target` without a clone, where a clone cannot be made (another volume, a
/// file system without clones): a file, a link, or a folder with everything under it. What is
/// neither (a socket, a pipe) is left out, as nothing of a turn's lives in one.
fn copy_plainly(source: &Path, target: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(source)?;
    if metadata.file_type().is_symlink() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(std::fs::read_link(source)?, target)?;
        return Ok(());
    }
    if metadata.is_file() {
        std::fs::copy(source, target)?;
        return Ok(());
    }
    if metadata.is_dir() {
        std::fs::create_dir(target)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            copy_plainly(&entry.path(), &target.join(entry.file_name()))?;
        }
        return Ok(());
    }
    Ok(())
}

/// A name of its own beside `target`, short enough to fit beside any name, for a file or a link on
/// its way there. It reads as a secret's, which no save and no put sends, so a copy that a process
/// left there when it stopped is never published. A folder never goes in this way: what is in it
/// would have names of its own.
fn staged_beside(target: &Path) -> PathBuf {
    target.with_file_name(format!(".env.instafy-turn-{}", Uuid::new_v4()))
}

/// `target` replaced by a clone of `source`, a file or a link, through a name of its own beside
/// it ([`staged_beside`]), so the space's folder never holds half of it. That name goes when the
/// copy or the rename fails.
fn replace_with_clone(source: &Path, target: &Path) -> Result<()> {
    let staged = staged_beside(target);
    if let Err(error) = clone_into(source, &staged) {
        remove(&staged);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&staged, target) {
        remove(&staged);
        return Err(error.into());
    }
    Ok(())
}

/// The name a turn's version of `path` gets beside it when the space's history cannot keep it
/// (a folder whose origin has no repository): `notes (Claude Code's version).md`, then ` 2` and so
/// on while the space's folder holds anything of that name, a link that leads nowhere too. A long
/// name is cut before its extension, so that the copy's fits the 255 bytes a name may take. A name
/// that would read as a secret's where the file's own does not, as
/// `.env (Claude Code's version).example` would, has the words first,
/// `Claude Code's version of .env.example`, since no put takes a secret.
pub(crate) fn kept_copy_name(space_folder: &Path, path: &str) -> String {
    use origin_http_server::publish_policy::is_secret_path;
    let (dir, name) = match path.rsplit_once('/') {
        Some((dir, name)) => (format!("{dir}/"), name),
        None => (String::new(), path),
    };
    let (stem, extension) = match name.rsplit_once('.') {
        // A longer part after the last dot is no extension: it is cut as the rest of the name is.
        Some((stem, extension)) if !stem.is_empty() && extension.len() <= 100 => {
            (stem, format!(".{extension}"))
        }
        _ => (name, String::new()),
    };
    let named = |suffix: &str| {
        let end = format!(" ({suffix}){extension}");
        let stem = &stem[..stem.floor_char_boundary(255 - end.len())];
        let candidate = format!("{dir}{stem}{end}");
        if is_secret_path(&candidate) && !is_secret_path(path) {
            format!("{dir}{suffix} of {name}")
        } else {
            candidate
        }
    };
    for index in 1..100 {
        let candidate = if index == 1 {
            named("Claude Code's version")
        } else {
            named(&format!("Claude Code's version {index}"))
        };
        if std::fs::symlink_metadata(space_folder.join(&candidate)).is_err() {
            return candidate;
        }
    }
    named(&format!("Claude Code's version {}", Uuid::new_v4()))
}

/// What an earlier process left in `leftover`: when its record says how the turn began, its
/// changes go into the space's folder unsaved, the files a save sends through `put` (each with
/// what the turn found there), the turn's versions of the files the space changed meanwhile kept
/// through `keep`, which gives back the paths it could not keep, and the rest as [`bring_back`]
/// brings it, after `queue`. Claude Code's own files and files that hold a Claude key go with the
/// rest, never through `put` or `keep`, as a live turn's do (3.8), and so do files past what one
/// `/apply` of `limits` takes ([`past_room`]), whose versions go beside the files the space's
/// folder changed too ([`rest_past_room`]). When the record says only the rest is left
/// ([`TurnFolder::bring_in_rest`]), nothing is put again: the versions it says nothing kept yet
/// are kept first, then only that rest goes in. The folder is removed once all of it went in and
/// every version was kept, and with no record it is removed as it is; otherwise it stays, its
/// record saying what is left. Before the record lists the rest, the new folders the space's
/// folder already holds leave it ([`without_folders_the_space_holds`]).
pub(crate) async fn recover<P, PF, K, KF, G>(
    leftover: Leftover,
    space_folder: &Path,
    limits: ApplyLimits,
    put: P,
    keep: K,
    queue: impl std::future::Future<Output = G>,
) where
    P: FnOnce(Vec<(String, Option<Vec<u8>>)>, BTreeMap<String, Option<String>>) -> PF,
    PF: std::future::Future<Output = Option<Vec<String>>>,
    K: FnOnce(PathBuf, Vec<String>) -> KF,
    KF: std::future::Future<Output = Vec<String>>,
    G: Send + 'static,
{
    let Leftover { folder, record } = leftover;
    let read = tokio::fs::read(&record).await.ok().and_then(|bytes| {
        serde_json::from_slice::<Record>(&bytes)
            .ok()
            .filter(|record| record.version == 1)
    });
    let Some(mut record) = read.filter(|_| folder.is_dir()) else {
        remove_in_the_background(folder);
        return;
    };
    let (rest, unkept) = match record.rest_left.take() {
        Some(rest) => match record.keep_left.take() {
            Some(paths) if !paths.is_empty() => (rest, keep(folder.clone(), paths).await),
            _ => (rest, Vec::new()),
        },
        None => {
            let repo = TurnRepo {
                git_dir: folder.join(&record.git_dir),
                work_tree: folder.clone(),
            };
            let started = Started {
                first_tree: record.first_tree.clone(),
                nested_left_out: record.nested_left_out.clone(),
                walk: Arc::new(record.walk.clone()),
            };
            let Some(mut changes) = changes_in(&repo, &started, space_folder).await else {
                tracing::warn!(
                    folder = %folder.display(),
                    "a turn folder a stopped process left could not be read; it stays"
                );
                return;
            };
            let paths = changes
                .files
                .iter()
                .map(|file| file.workspace_path.clone())
                .collect();
            let mut kept_off = crate::claude_code::saves::kept_off_all(&folder, paths)
                .await
                .into_iter();
            let mut kept_off_paths = Vec::new();
            changes
                .files
                .retain(|file| match kept_off.next().flatten() {
                    Some(_) => {
                        kept_off_paths.push(file.workspace_path.clone());
                        false
                    }
                    None => true,
                });
            let past = past_room(&folder, &mut changes.files, &started, limits);
            changes
                .rest
                .extend(rest_of_files(&folder, &kept_off_paths, &started));
            changes
                .rest
                .extend(rest_past_room(&folder, &past, &started));
            let (files, expected) = unsaved_changes(&folder, &changes.files, &changes.found);
            let mut unkept = Vec::new();
            if !files.is_empty() {
                match put(files, expected).await {
                    None => {
                        tracing::warn!(
                            folder = %folder.display(),
                            "a turn folder a stopped process left could not be put into the space's folder; it stays"
                        );
                        return;
                    }
                    Some(changed) if !changed.is_empty() => {
                        unkept = keep(folder.clone(), changed).await;
                    }
                    Some(_) => {}
                }
            }
            (
                without_folders_the_space_holds(space_folder, &changes.rest),
                unkept,
            )
        }
    };
    // What is left, before the wait: a version kept now is not kept again after it.
    if !rest.is_empty() || !unkept.is_empty() {
        write_left(&folder, &mut record, &rest, &unkept).await;
    }
    let Some(brought) = bring_back(&folder, space_folder, &rest, queue).await else {
        tracing::warn!(
            folder = %folder.display(),
            "the rest of a turn folder a stopped process left could not go into the space's folder; it stays"
        );
        return;
    };
    if !brought.kept_beside.is_empty() {
        tracing::info!(
            folder = %folder.display(),
            kept = brought.kept_beside.len(),
            "a turn folder a stopped process left kept its versions of files the space changed too beside them"
        );
    }
    if !brought.failed.is_empty() || !unkept.is_empty() {
        write_left(
            &folder,
            &mut record,
            &left_of(space_folder, &rest, &brought.failed),
            &unkept,
        )
        .await;
        tracing::warn!(
            folder = %folder.display(),
            failed = brought.failed.len(),
            unkept = unkept.len(),
            "what a stopped process left in a turn folder could not all go into the space's folder or be kept; it stays for the next start"
        );
        return;
    }
    tracing::info!(
        folder = %folder.display(),
        "a turn folder a stopped process left was brought into the space's folder"
    );
    remove_in_the_background(folder);
}

/// What one `/apply` takes (11.23): `entries` files and removals, `path_bytes` bytes of their
/// paths, an archive of `archive_bytes`, and the folders above them, one more among them, held
/// open to roll back, `folders` at most.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ApplyLimits {
    entries: usize,
    path_bytes: usize,
    archive_bytes: u64,
    folders: usize,
}

impl ApplyLimits {
    /// The limits of the origin in this process, which a save and a put go through.
    pub(crate) fn of(origin: &origin_http_server::server::TurnFolders) -> Self {
        use origin_http_server::apply;
        Self {
            entries: apply::MAX_APPLY_ENTRY_COUNT,
            path_bytes: apply::MAX_APPLY_TOTAL_PATH_BYTES,
            archive_bytes: origin.max_archive_bytes(),
            folders: apply::apply_rollback_dir_capability_limit(),
        }
    }
}

/// Takes out of `files`, in path order, each that one `/apply` of `limits` could not take beside
/// those before it, and gives back their paths: they go in with the rest, unsaved (11.23). Each
/// counts as `/apply` counts it: an entry, the bytes of its normalized path, and the folders above
/// it, which `/apply` counts for a removal too, as they exist while the space's folder holds the
/// file. A file the turn left in `folder` also costs the most its archive can take, by its size,
/// read before any of its bytes: its two headers, the central one with zip64's offset, its name in
/// each, and its bytes as deflate grows them, by an eighth and 128 bytes at most, whether zlib-rs
/// or miniz_oxide writes them. That is never less than its size, so the files' total stays within
/// the four times `archive_bytes` an archive may expand to. A file zip could only take with zip64
/// never fits. A file the turn made that does not fit may be one it moved: what it removed under the
/// same file name then goes with it, if that was of the same size and modification time, which a
/// move keeps, when the turn began (`started`). So a move is saved whole or not at all, and any
/// other removal is saved.
pub(super) fn past_room(
    folder: &Path,
    files: &mut Vec<CodexFileDescriptor>,
    started: &Started,
    limits: ApplyLimits,
) -> Vec<String> {
    use origin_http_server::apply::{normalize_relative_path, planned_install_parent_keys};
    fn name_of(path: &str) -> &str {
        path.rsplit_once('/').map_or(path, |(_, name)| name)
    }
    // The archive's end record, and zip64's two before it, should it need them.
    let mut archive: u64 = 22 + 56 + 20;
    let (mut entries, mut path_bytes) = (0, 0);
    let mut folders = HashSet::new();
    let mut taken = Vec::new();
    let mut made: Vec<(String, WalkEntry)> = Vec::new();
    files.retain(|file| {
        let path = file.workspace_path.as_str();
        let name = normalize_relative_path(path).map_or(path.len(), |name| name.len());
        let left = std::fs::symlink_metadata(folder.join(path)).ok();
        let bytes = left
            .as_ref()
            .filter(|metadata| metadata.is_file())
            .map_or(0, |metadata| {
                let size = metadata.len();
                size.saturating_add(size / 8)
                    .saturating_add(30 + 46 + 12 + 128 + 2 * path.len() as u64)
            });
        let above = planned_install_parent_keys(&[path]).ok();
        let fits = entries < limits.entries
            && path_bytes + name <= limits.path_bytes
            && bytes < u64::from(u32::MAX)
            && archive + bytes <= limits.archive_bytes
            && above.as_ref().is_some_and(|above| {
                folders.len() + above.difference(&folders).count() < limits.folders
            });
        if fits {
            entries += 1;
            path_bytes += name;
            archive += bytes;
            folders.extend(above.into_iter().flatten());
        } else {
            if matches!(&file.change, Some(change) if change.kind == FileChangeKind::Created)
                && let Some(left) = left.as_ref()
            {
                made.push((name_of(path).to_string(), WalkEntry::of(left)));
            }
            taken.push(path.to_string());
        }
        fits
    });
    // No save takes a file the turn moved from its old place without its new one.
    files.retain(|file| {
        let path = file.workspace_path.as_str();
        let moved = matches!(&file.change, Some(change) if change.kind == FileChangeKind::Deleted)
            && started.walk.get(path).is_some_and(|found| {
                made.iter()
                    .any(|(name, left)| name == name_of(path) && left.same_as(found))
            });
        if moved {
            taken.push(path.to_string());
        }
        !moved
    });
    taken.sort();
    taken
}

/// The turn's `files` as they are in `folder`, each with what the space's folder must still hold
/// for it to go in unsaved: its bytes, or `None` for a file the turn removed, and the blob id the
/// turn found there. Links, folders and unreadable files are left out.
#[allow(clippy::type_complexity)]
pub(super) fn unsaved_changes(
    folder: &Path,
    files: &[CodexFileDescriptor],
    found: &BTreeMap<String, BaseEntry>,
) -> (
    Vec<(String, Option<Vec<u8>>)>,
    BTreeMap<String, Option<String>>,
) {
    let mut changes = Vec::new();
    let mut expected = BTreeMap::new();
    for file in files {
        let path = file.workspace_path.clone();
        if found.get(&path).is_some_and(|entry| entry.link) {
            continue;
        }
        let bytes = match std::fs::symlink_metadata(folder.join(&path)) {
            Ok(metadata) if metadata.is_file() => match std::fs::read(folder.join(&path)) {
                Ok(bytes) => Some(bytes),
                Err(_) => continue,
            },
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => continue,
        };
        expected.insert(
            path.clone(),
            found.get(&path).map(|entry| entry.oid.clone()),
        );
        changes.push((path, bytes));
    }
    (changes, expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_in(folder: &Path, args: &[&str]) -> String {
        let output = crate::git_env::git_command()
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .current_dir(folder)
            .output()
            .expect("git");
        assert!(output.status.success(), "git {args:?}: {output:?}");
        String::from_utf8(output.stdout).expect("utf8")
    }

    /// A repository at `folder` with `files` committed.
    fn repository(folder: &Path, files: &[(&str, &str)]) {
        git_in(folder, &["init", "-q", "-b", "main"]);
        for (path, content) in files {
            let absolute = folder.join(path);
            std::fs::create_dir_all(absolute.parent().expect("parent")).expect("dir");
            std::fs::write(absolute, content).expect("write");
        }
        git_in(folder, &["add", "-A"]);
        git_in(folder, &["commit", "-q", "-m", "first"]);
    }

    /// A turn folder over `folder` itself, as a test's own, where Claude Code ran: no clone, and
    /// nothing removed until it is done.
    fn turn_folder_at(folder: &Path) -> TurnFolder {
        turn_folder_of(folder, folder)
    }

    /// [`turn_folder_at`] of a turn in the space of `space_folder`.
    fn turn_folder_of(space_folder: &Path, folder: &Path) -> TurnFolder {
        TurnFolder(Arc::new(Inner {
            path: folder.to_path_buf(),
            repo: TurnRepo::of(folder).expect("a repository"),
            space_folder: space_folder.to_path_buf(),
            ran: AtomicBool::new(true),
            done: AtomicBool::new(false),
        }))
    }

    /// How a turn's folder began that held what `folder` holds now, as [`past_room`] reads it.
    fn started_with(folder: &Path) -> Started {
        Started {
            first_tree: String::new(),
            nested_left_out: Vec::new(),
            walk: Arc::new(walk(folder)),
        }
    }

    fn paths(files: &[CodexFileDescriptor]) -> Vec<(String, String)> {
        files
            .iter()
            .map(|file| {
                (
                    file.workspace_path.clone(),
                    file.change
                        .as_ref()
                        .map(|change| change.raw["type"].as_str().unwrap_or("").to_string())
                        .unwrap_or_default(),
                )
            })
            .collect()
    }

    /// The tree plain git writes of the files `folder` holds now, into an index of its own.
    fn tree_by_plain_git(folder: &Path, scratch: &Path) -> String {
        use crate::git_env::test_support::{fixture_git, printed};
        let index = scratch.join("plain-index");
        let _ = std::fs::remove_file(&index);
        let git = |args: &[&str]| {
            printed(
                fixture_git(folder)
                    .env("GIT_INDEX_FILE", &index)
                    .args(["-c", "core.hooksPath=/dev/null"])
                    .args(["-c", "core.fsmonitor=false"])
                    .args(args),
            )
        };
        git(&["add", "-A", "--", "."]);
        git(&["write-tree"])
    }

    /// A turn folder's own reads run no program its repository's settings name. A clone carries
    /// the repository's config, which a turn can write: a filter of any name defined there, named
    /// by the repository's own attributes file, does not run when the folder's stat checks are
    /// set, when it begins or when its changes are read. The trees are the ones plain git writes
    /// of the same folder with nothing planted, and the repository is still told to compare files
    /// by size and time. The snapshot's `git add`, run as before, ran the planted filter.
    #[tokio::test]
    async fn a_turn_folders_reads_run_no_program_its_repository_names() {
        use crate::git_env::test_support::{
            PLANTED_ATTRIBUTES, Planted, own_repository, rewrite_for_a_second_look, write,
        };
        let temp = tempfile::tempdir().expect("temp");
        let planted = Planted::new(&temp.path().join("planted"));
        let build = |name: &str| {
            let folder = temp.path().join(name);
            own_repository(&folder, &[("a.txt", "alpha\n"), ("src/b.txt", "beta\n")]);
            folder
        };
        let (space, twin) = (build("space"), build("twin"));
        planted.define_in(&space.join(".git"));
        write(&space.join(".git/info/attributes"), PLANTED_ATTRIBUTES);
        tree_by_plain_git(&space, temp.path());
        assert!(
            planted.ran().contains(&"clean".to_string()),
            "run as before, the snapshot runs the planted filter: {:?}",
            planted.ran()
        );
        planted.forget();

        let mut read = Vec::new();
        for folder in [&space, &twin] {
            let turn = turn_folder_at(folder);
            turn.keep_stat_caches().await;
            for (key, value) in [("core.checkStat", "minimal"), ("core.trustctime", "false")] {
                assert_eq!(git_in(folder, &["config", "--get", key]).trim(), value);
            }
            let started = turn.begin().await.expect("began");
            assert_eq!(started.first_tree, tree_by_plain_git(&twin, temp.path()));

            rewrite_for_a_second_look(&folder.join("a.txt"), "ALPHA\n");
            write(&folder.join("made.txt"), "made\n");
            std::fs::remove_file(folder.join("src/b.txt")).expect("removed");
            let changes = turn.changes(&started).await.expect("changes");
            assert!(!changes.unread);
            let nested = Nested::of(&[&walk(folder)], Vec::new());
            let (last_tree, _) = snapshot(&turn.0.repo, nested).await.expect("a tree");
            read.push((last_tree, paths(&changes.files)));
        }
        assert_eq!(planted.ran(), Vec::<String>::new());
        assert_eq!(read[0], read[1]);
        assert_eq!(read[1].0, tree_by_plain_git(&twin, temp.path()));
        assert_eq!(
            read[0].1,
            [
                ("a.txt".to_string(), "changed".to_string()),
                ("made.txt".to_string(), "created".to_string()),
                ("src/b.txt".to_string(), "deleted".to_string()),
            ]
        );
    }

    /// The fixture of a nested repository bites: with a copy of the folder's index, plain git's add
    /// looks inside the submodule and runs the filter planted there.
    fn plain_add_runs_what_is_planted(
        space: &Path,
        planted: &crate::git_env::test_support::Planted,
    ) {
        use crate::git_env::test_support::{fixture_git, printed};
        let scratch = tempfile::tempdir().expect("scratch");
        let index = scratch.path().join("index-as-before");
        std::fs::copy(space.join(".git/index"), &index).expect("the index");
        printed(
            fixture_git(space)
                .env("GIT_INDEX_FILE", &index)
                .args(["-c", "core.hooksPath=/dev/null"])
                .args(["-c", "core.fsmonitor=false"])
                .args(["add", "-A", "--", "."]),
        );
        let ran = planted.ran();
        assert!(
            ran.contains(&"clean".to_string()),
            "plain git's add looks inside the submodule: {ran:?}"
        );
        planted.forget();
    }

    /// A nested repository that the folder's index lists as a submodule is never one `git add`
    /// looks inside, where it would start a git of its own that reads the nested repository's
    /// settings: one listed when the turn began is left out of the snapshot, and one the turn's
    /// own `git add` listed is read as a folder. Neither runs the filter the nested repository's
    /// settings name.
    #[tokio::test]
    async fn a_snapshot_starts_no_git_in_a_submodule() {
        use crate::git_env::test_support::{
            PLANTED_ATTRIBUTES, Planted, git, own_repository, rewrite_for_a_second_look, write,
        };
        let temp = tempfile::tempdir().expect("temp");
        let planted = Planted::new(&temp.path().join("planted"));
        let space = temp.path().join("space");
        own_repository(&space, &[("a.txt", "alpha\n")]);
        let nested_repository = |path: &str| {
            let nested = space.join(path);
            own_repository(&nested, &[("in.txt", "inner\n")]);
            planted.define_in(&nested.join(".git"));
            write(&nested.join(".git/info/attributes"), PLANTED_ATTRIBUTES);
            git(&space, &["add", "--", path]);
            rewrite_for_a_second_look(&nested.join("in.txt"), "INNER\n");
        };
        nested_repository("vendor/before");
        git(&space, &["commit", "-q", "-m", "lists a submodule"]);
        plain_add_runs_what_is_planted(&space, &planted);

        let turn = turn_folder_at(&space);
        let started = turn.begin().await.expect("began");
        assert_eq!(started.nested_left_out, ["vendor/before"]);
        nested_repository("vendor/during");
        let changes = turn.changes(&started).await.expect("changes");
        assert!(!changes.unread);
        assert_eq!(planted.ran(), Vec::<String>::new());
    }

    /// Nor does a snapshot look inside a submodule that the index names otherwise than the walk of
    /// the folder does. On a disk that does not tell letter case apart, that is one the turn staged in
    /// other letters, or one whose git folder it named `.GIT`. On any disk it is one inside the
    /// folder's own `.git`, which only an index the turn wrote itself can list: git takes no such
    /// name out, so the snapshot stops, and the turn's changes go with the rest.
    #[tokio::test]
    async fn a_snapshot_starts_no_git_in_a_submodule_of_another_name() {
        use crate::git_env::test_support::{
            PLANTED_ATTRIBUTES, Planted, git, own_repository, rewrite_for_a_second_look, write,
        };
        let temp = tempfile::tempdir().expect("temp");
        let planted = Planted::new(&temp.path().join("planted"));
        // The disk finds a file by another letter case.
        let any_case = temp.path().join("PLANTED").exists();
        for (what, folder, git_folder, staged, listed, reads) in [
            ("letters", "kit/lib", ".git", "Kit/lib", "Kit/lib", true),
            ("capitals", "kit/lib", ".GIT", "kit/lib", "kit/lib", true),
            ("inside", ".git/lib", ".git", "-git/lib", ".git/lib", false),
        ] {
            if reads && !any_case {
                continue;
            }
            let space = temp.path().join(what);
            own_repository(&space, &[("a.txt", "alpha\n")]);
            let turn = turn_folder_at(&space);
            let started = turn.begin().await.expect("began");

            let nested = space.join(folder);
            own_repository(&nested, &[("in.txt", "inner\n")]);
            planted.define_in(&nested.join(".git"));
            write(&nested.join(".git/info/attributes"), PLANTED_ATTRIBUTES);
            let entry = format!("160000,{},{staged}", git(&nested, &["rev-parse", "HEAD"]));
            git(&space, &["update-index", "--add", "--cacheinfo", &entry]);
            rename_in_the_index(&space, staged, listed);
            rewrite_for_a_second_look(&nested.join("in.txt"), "INNER\n");
            std::fs::rename(nested.join(".git"), nested.join(git_folder)).expect("renamed");
            plain_add_runs_what_is_planted(&space, &planted);

            write(&space.join("made.txt"), "made\n");
            let changes = turn.changes(&started).await.expect("changes");
            assert_eq!(planted.ran(), Vec::<String>::new(), "{what}");
            assert_eq!(changes.unread, !reads, "{what}");
            let made = |path: &str| path == "made.txt";
            assert!(
                changes.files.iter().any(|file| made(&file.workspace_path))
                    || changes.rest.iter().any(|change| made(&change.path)),
                "{what}"
            );
        }
    }

    /// Writes `listed` over the name `staged`, as long, in the index of `space`.
    fn rename_in_the_index(space: &Path, staged: &str, listed: &str) {
        assert_eq!(staged.len(), listed.len());
        let index = space.join(".git/index");
        let mut bytes = std::fs::read(&index).expect("the index");
        let at = bytes
            .windows(staged.len())
            .position(|name| name == staged.as_bytes())
            .expect("the name in the index");
        bytes[at..at + staged.len()].copy_from_slice(listed.as_bytes());
        std::fs::write(&index, bytes).expect("the index");
    }

    #[test]
    fn a_folder_name_keeps_only_safe_characters() {
        assert_eq!(folder_name("4e9f3c4a-6a47-4a0e"), "4e9f3c4a-6a47-4a0e");
        assert_eq!(folder_name("../../etc"), "etc");
        assert_eq!(folder_name("@alpha_1"), "alpha_1");
        assert_eq!(folder_name("/"), "turn");
        assert_eq!(folder_name(&"a".repeat(80)).len(), 64);
    }

    #[test]
    fn a_second_turn_of_an_agent_takes_the_next_name() {
        let root = tempfile::tempdir().expect("root");
        let first = take_a_name(root.path(), "agent");
        let second = take_a_name(root.path(), "agent");
        assert_eq!(first, root.path().join("agent"));
        assert_eq!(second, root.path().join("agent-2"));
        IN_USE.lock().remove(&first);
        assert_eq!(take_a_name(root.path(), "agent"), first);
        IN_USE.lock().remove(&first);
        IN_USE.lock().remove(&second);
    }

    #[test]
    fn the_repository_is_the_origins_else_the_folders_own_and_never_a_git_file() {
        let folder = tempfile::tempdir().expect("folder");
        assert!(TurnRepo::of(folder.path()).is_none(), "no repository");
        std::fs::create_dir_all(folder.path().join(".git")).expect(".git");
        assert_eq!(
            TurnRepo::of(folder.path()).expect("own").git_dir,
            folder.path().join(".git")
        );
        std::fs::create_dir_all(folder.path().join(".instafy/.git")).expect("origin's");
        assert_eq!(
            TurnRepo::of(folder.path()).expect("origin's").git_dir,
            folder.path().join(".instafy/.git")
        );
        std::fs::remove_dir_all(folder.path().join(".git")).expect("gone");
        std::fs::write(folder.path().join(".git"), "gitdir: /elsewhere\n").expect("a git file");
        assert!(TurnRepo::of(folder.path()).is_none(), "a .git file");
    }

    /// What a turn changed: the files a save sends are what differs between the folder's trees
    /// as it began and ended (edits, new and removed files, a commit the turn made itself), and
    /// everything else (ignored files, the `.git` of a nested repository) is what differs between
    /// two walks. A `git init` the turn ran changes neither, and the runtime's own files are in
    /// neither.
    #[tokio::test]
    async fn a_turn_changed_what_differs_between_its_first_and_last_tree_and_walk() {
        let folder = tempfile::tempdir().expect("folder");
        let root = folder.path();
        repository(
            root,
            &[
                ("README.md", "one\n"),
                ("gone.md", "bye\n"),
                ("same.md", "same\n"),
                (".gitignore", "node_modules/\n.env\n"),
            ],
        );
        std::fs::write(root.join(".env"), "A=1\n").expect("ignored");
        // An edit the person had not saved when the turn began is where the turn starts.
        std::fs::write(root.join("draft.md"), "draft\n").expect("draft");
        std::fs::create_dir_all(root.join(".instafy/agent")).expect("runtime's");
        std::fs::write(root.join(".instafy/agent/log"), "runtime\n").expect("runtime's");
        // The origin's own repository, a clone of the folder's, as Desktop keeps it.
        let origin = root.join(".instafy/.git");
        git_in(
            root,
            &["clone", "-q", "--bare", ".", origin.to_str().expect("utf8")],
        );
        git_in(
            root,
            &[
                "--git-dir",
                origin.to_str().unwrap(),
                "config",
                "core.bare",
                "false",
            ],
        );
        git_in(
            root,
            &[
                "--git-dir",
                origin.to_str().unwrap(),
                "--work-tree",
                ".",
                "reset",
                "-q",
            ],
        );
        let turn = turn_folder_at(root);
        assert_eq!(turn.0.repo.git_dir, origin);
        let started = turn.begin().await.expect("began");
        assert!(record_of(root).exists(), "the record is beside the folder");

        std::fs::write(root.join("README.md"), "one\ntwo\n").expect("edit");
        std::fs::remove_file(root.join("gone.md")).expect("remove");
        std::fs::write(root.join("same.md"), "changed\n").expect("edit");
        std::fs::write(root.join("same.md"), "same\n").expect("taken back");
        std::fs::write(root.join(".env"), "A=2\n").expect("ignored edit");
        std::fs::create_dir_all(root.join("node_modules/x")).expect("ignored");
        std::fs::write(root.join("node_modules/x/index.js"), "x\n").expect("ignored");
        std::fs::create_dir_all(root.join("app")).expect("nested");
        git_in(&root.join("app"), &["init", "-q"]);
        std::fs::write(root.join("app/page.js"), "page\n").expect("nested file");
        std::fs::write(root.join(".instafy/agent/log"), "runtime, later\n").expect("log");
        // The turn's own commit, in its copy of the origin's repository, and a `git init` at the
        // top, which the turn's reads never follow.
        std::fs::write(root.join("committed.md"), "by the turn\n").expect("new");
        git_in(
            root,
            &[
                "--git-dir",
                origin.to_str().unwrap(),
                "--work-tree",
                ".",
                "add",
                "committed.md",
            ],
        );
        git_in(
            root,
            &[
                "--git-dir",
                origin.to_str().unwrap(),
                "--work-tree",
                ".",
                "commit",
                "-q",
                "-m",
                "the turn's own commit",
            ],
        );
        let changes = turn.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            vec![
                ("README.md".to_string(), "changed".to_string()),
                ("app/page.js".to_string(), "created".to_string()),
                ("committed.md".to_string(), "created".to_string()),
                ("gone.md".to_string(), "deleted".to_string()),
            ]
        );
        assert_eq!(
            changes
                .found
                .get("README.md")
                .map(|entry| entry.oid.clone()),
            Some(origin_http_server::workspace_git::blob_oid(b"one\n"))
        );
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        assert!(rest.contains(&".env"), "{rest:?}");
        assert!(rest.contains(&"node_modules/x/index.js"), "{rest:?}");
        assert!(rest.contains(&"app/.git"), "{rest:?}");
        assert!(
            !rest.iter().any(|path| path.starts_with(".instafy")),
            "{rest:?}"
        );
        assert!(
            !["README.md", "app/page.js", "same.md"]
                .iter()
                .any(|path| rest.contains(path)),
            "{rest:?}"
        );
        turn.done();
        assert!(
            !record_of(root).exists(),
            "the record goes once the changes are in"
        );
    }

    /// A save merges: a path the space still holds as the turn found it takes the turn's
    /// version, one it already holds as the turn left it sends nothing, a text file both changed
    /// merges three ways, and lines both changed, or a file one side removed, are kept aside.
    #[tokio::test]
    async fn a_turn_folders_save_merges_into_the_space() {
        let turn_dir = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let shared = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
        let files = [
            ("plain.md", "plain\n"),
            ("same.md", "same\n"),
            ("both.md", shared),
            ("clash.md", "first\n"),
            ("removed.md", "here\n"),
            ("binary.bin", "a\n"),
        ];
        repository(turn_dir.path(), &files);
        for (path, content) in files {
            std::fs::write(space.path().join(path), content).expect("space");
        }
        let turn = turn_folder_at(turn_dir.path());
        let started = turn.begin().await.expect("began");

        // The turn's changes.
        let at = |path: &str| turn_dir.path().join(path);
        std::fs::write(at("plain.md"), "plain, by the turn\n").expect("turn");
        std::fs::write(at("same.md"), "same, by both\n").expect("turn");
        std::fs::write(at("both.md"), shared.replace("two\n", "TWO, by the turn\n")).expect("turn");
        std::fs::write(at("clash.md"), "the turn's\n").expect("turn");
        std::fs::write(at("removed.md"), "edited by the turn\n").expect("turn");
        std::fs::write(at("binary.bin"), b"\0turn").expect("turn");
        std::fs::write(at("new.md"), "new\n").expect("turn");
        // Meanwhile, in the space (another turn's save, the person's own edit).
        std::fs::write(space.path().join("same.md"), "same, by both\n").expect("space");
        std::fs::write(
            space.path().join("both.md"),
            shared.replace("six\n", "SIX, by the space\n"),
        )
        .expect("space");
        std::fs::write(space.path().join("clash.md"), "the space's\n").expect("space");
        std::fs::remove_file(space.path().join("removed.md")).expect("space");
        std::fs::write(space.path().join("binary.bin"), b"\0space").expect("space");

        let changes = turn.changes(&started).await.expect("changes");
        let plan = plan_merge(&turn, space.path(), &changes.files, &changes.found, "alpha")
            .await
            .expect("plan");

        let blob = origin_http_server::workspace_git::blob_oid;
        let written: BTreeMap<String, String> = plan
            .writes
            .iter()
            .map(|(path, bytes)| (path.clone(), String::from_utf8_lossy(bytes).into_owned()))
            .collect();
        assert_eq!(
            written,
            BTreeMap::from([
                (
                    "both.md".to_string(),
                    shared
                        .replace("two\n", "TWO, by the turn\n")
                        .replace("six\n", "SIX, by the space\n")
                ),
                ("new.md".to_string(), "new\n".to_string()),
                ("plain.md".to_string(), "plain, by the turn\n".to_string()),
            ])
        );
        assert!(plan.deletes.is_empty());
        assert_eq!(plan.merged, ["both.md"]);
        assert_eq!(plan.kept, ["binary.bin", "clash.md", "removed.md"]);
        assert_eq!(
            plan.expected,
            BTreeMap::from([
                (
                    "both.md".to_string(),
                    Some(blob(
                        shared.replace("six\n", "SIX, by the space\n").as_bytes()
                    ))
                ),
                ("new.md".to_string(), None),
                ("plain.md".to_string(), Some(blob(b"plain\n"))),
            ])
        );
        turn.done();
    }

    /// A turn that removes a file the space still holds as the turn found it removes it there,
    /// and one the space removed too sends nothing.
    #[tokio::test]
    async fn a_removal_goes_while_the_space_holds_what_the_turn_found() {
        let turn_dir = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn_dir.path(), &[("a.md", "a\n"), ("b.md", "b\n")]);
        for (path, content) in [("a.md", "a\n"), ("b.md", "b\n")] {
            std::fs::write(space.path().join(path), content).expect("space");
        }
        let turn = turn_folder_at(turn_dir.path());
        let started = turn.begin().await.expect("began");
        std::fs::remove_file(turn_dir.path().join("a.md")).expect("turn");
        std::fs::remove_file(turn_dir.path().join("b.md")).expect("turn");
        std::fs::remove_file(space.path().join("b.md")).expect("space");
        let changes = turn.changes(&started).await.expect("changes");
        let plan = plan_merge(&turn, space.path(), &changes.files, &changes.found, "beta")
            .await
            .expect("plan");
        assert_eq!(plan.deletes, ["a.md"]);
        assert!(plan.writes.is_empty() && plan.kept.is_empty(), "{plan:?}");
        assert_eq!(
            plan.expected,
            BTreeMap::from([(
                "a.md".to_string(),
                Some(origin_http_server::workspace_git::blob_oid(b"a\n"))
            )])
        );
        turn.done();
    }

    /// What a save never sends goes into the space's folder as it is, where the space still holds
    /// what the turn found: an edit of an ignored file, a new folder whole, a removal; a file the
    /// space changed meanwhile stays as the space has it.
    #[tokio::test]
    async fn the_rest_of_a_turns_changes_goes_where_the_space_holds_what_the_turn_found() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        for root in [turn.path(), space.path()] {
            std::fs::create_dir_all(root.join("cache")).expect("dir");
            std::fs::write(root.join(".env"), "A=1\n").expect("env");
            std::fs::write(root.join("cache/old"), "old\n").expect("old");
            std::fs::write(root.join("local.txt"), "mine\n").expect("local");
        }
        // The two folders as a clone keeps them: the same times.
        for path in [".env", "cache/old", "local.txt"] {
            let time = std::fs::metadata(space.path().join(path))
                .expect("time")
                .modified()
                .expect("modified");
            let file = std::fs::File::options()
                .write(true)
                .open(turn.path().join(path))
                .expect("open");
            file.set_modified(time).expect("set");
        }
        let first = walk(turn.path());
        std::fs::write(turn.path().join(".env"), "A=2\n").expect("turn");
        std::fs::create_dir_all(turn.path().join("node_modules/lodash")).expect("turn");
        std::fs::write(turn.path().join("node_modules/lodash/index.js"), "x\n").expect("turn");
        std::fs::remove_file(turn.path().join("cache/old")).expect("turn");
        std::fs::write(turn.path().join("local.txt"), "the turn's\n").expect("turn");
        std::fs::write(space.path().join("local.txt"), "the person's\n").expect("space");
        let last = walk(turn.path());
        let rest = rest_of(&first, &last, &HashSet::new());
        let brought = bring_back(turn.path(), space.path(), &rest, async {})
            .await
            .expect("the space's folder took it");
        assert_eq!(
            std::fs::read_to_string(space.path().join(".env"))
                .ok()
                .as_deref(),
            Some("A=2\n")
        );
        assert_eq!(
            std::fs::read_to_string(space.path().join("node_modules/lodash/index.js"))
                .ok()
                .as_deref(),
            Some("x\n")
        );
        assert!(!space.path().join("cache/old").exists());
        assert_eq!(
            std::fs::read_to_string(space.path().join("local.txt"))
                .ok()
                .as_deref(),
            Some("the person's\n")
        );
        assert_eq!(brought.changed_meanwhile, ["local.txt"]);
        assert!(brought.failed.is_empty(), "{brought:?}");
        assert!(brought.put.contains(&".env".to_string()), "{brought:?}");
        assert!(
            brought.put.contains(&"node_modules".to_string()),
            "{brought:?}"
        );
        assert!(
            brought.put.contains(&"cache/old".to_string()),
            "{brought:?}"
        );
    }

    /// A folder the turn made leaves the rest while the space's folder holds it as a folder, where
    /// it would do nothing. What is under it stays. So do a folder the space's folder does not
    /// hold, one it holds as a link or only through a link above it, and a folder the turn removed.
    #[test]
    fn a_folder_the_space_folder_holds_leaves_the_rest() {
        let space = tempfile::tempdir().expect("space");
        for folder in ["scripts", "old", "elsewhere/sub"] {
            std::fs::create_dir_all(space.path().join(folder)).expect("a folder");
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink("elsewhere", space.path().join("bin")).expect("a link");
        let entry = |kind| WalkEntry {
            kind,
            len: 0,
            mtime_secs: 0,
            mtime_nanos: 0,
        };
        let (dir, file) = (entry(EntryKind::Dir), entry(EntryKind::File));
        let change = |path: &str, left, found| RestChange {
            path: path.to_string(),
            left,
            found,
            keep_beside: false,
        };
        let rest = [
            change("bin", Some(dir), None),
            change("bin/sub", Some(dir), None),
            change("node_modules", Some(dir), None),
            change("old", None, Some(dir)),
            change("scripts", Some(dir), None),
            change("scripts/.venv", Some(dir), None),
            change("scripts/build.log", Some(file), None),
        ];
        let kept: Vec<String> = without_folders_the_space_holds(space.path(), &rest)
            .into_iter()
            .map(|change| change.path)
            .collect();
        assert_eq!(
            kept,
            [
                "bin",
                "bin/sub",
                "node_modules",
                "old",
                "scripts/.venv",
                "scripts/build.log"
            ]
        );
    }

    /// `paths` in `target` take the modification times they have in `source`, as a clone keeps
    /// them.
    fn same_times(source: &Path, target: &Path, paths: &[&str]) {
        for path in paths {
            let time = std::fs::metadata(source.join(path))
                .and_then(|metadata| metadata.modified())
                .expect("a time");
            std::fs::File::options()
                .write(true)
                .open(target.join(path))
                .and_then(|file| file.set_modified(time))
                .expect("set");
        }
    }

    /// The links at `paths` in `target` take the modification times they have in `source`, as a clone
    /// keeps them.
    #[cfg(unix)]
    fn same_link_times(source: &Path, target: &Path, paths: &[&str]) {
        use std::os::unix::ffi::OsStrExt as _;
        use std::os::unix::fs::MetadataExt as _;
        for path in paths {
            let metadata = std::fs::symlink_metadata(source.join(path)).expect("a link");
            let time = libc::timespec {
                tv_sec: metadata.mtime(),
                tv_nsec: metadata.mtime_nsec(),
            };
            let target = CString::new(target.join(path).as_os_str().as_bytes()).expect("a path");
            let set = unsafe {
                libc::utimensat(
                    libc::AT_FDCWD,
                    target.as_ptr(),
                    [time, time].as_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            assert_eq!(set, 0, "{path}");
        }
    }

    /// Locks `space`'s folder as a holder past the wait does: a folder where the lock file goes
    /// fails every attempt at once.
    fn lock_out(space: &Path) -> PathBuf {
        let lock = space.join(".instafy/origin-apply.lock");
        std::fs::create_dir_all(&lock).expect("locked");
        lock
    }

    /// A put as `TurnFolders::put_unsaved` makes one: each file goes into `space` only while it
    /// holds what the turn found there, and each path it is given is logged in `given`.
    #[allow(clippy::type_complexity)]
    fn put_into(
        space: PathBuf,
        given: Arc<parking_lot::Mutex<Vec<String>>>,
    ) -> impl FnOnce(
        Vec<(String, Option<Vec<u8>>)>,
        BTreeMap<String, Option<String>>,
    ) -> std::future::Ready<Option<Vec<String>>> {
        move |files, expected| {
            let mut changed = Vec::new();
            for (path, bytes) in files {
                given.lock().push(path.clone());
                let target = space.join(&path);
                let current = std::fs::read(&target)
                    .ok()
                    .map(|bytes| origin_http_server::workspace_git::blob_oid(&bytes));
                if current != expected.get(&path).cloned().flatten() {
                    changed.push(path);
                    continue;
                }
                match bytes {
                    Some(bytes) => {
                        std::fs::create_dir_all(target.parent().expect("parent")).expect("dir");
                        std::fs::write(&target, bytes).expect("put");
                    }
                    None => std::fs::remove_file(&target).expect("removed"),
                }
            }
            std::future::ready(Some(changed))
        }
    }

    /// Limits no test's changes come near.
    const ROOMY: ApplyLimits = ApplyLimits {
        entries: usize::MAX,
        path_bytes: usize::MAX,
        archive_bytes: u64::MAX,
        folders: usize::MAX,
    };

    /// The size of the archive of `files` as the origin writes a put's, and of what it expands to.
    fn archive_of(files: &[(String, Option<Vec<u8>>)]) -> (u64, u64) {
        use std::io::Write as _;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::FileOptions::<()>::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut expanded = 0;
        for (path, bytes) in files {
            if let Some(bytes) = bytes {
                zip.start_file(path.as_str(), options).expect("an entry");
                zip.write_all(bytes).expect("written");
                expanded += bytes.len() as u64;
            }
        }
        let archive = zip.finish().expect("an archive").into_inner().len() as u64;
        (archive, expanded)
    }

    /// `len` bytes deflate cannot shrink.
    fn noise(len: usize) -> Vec<u8> {
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        (0..len)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state as u8
            })
            .collect()
    }

    /// One `/apply` of `limits`, as the origin checks it: it refuses all it is given when one name
    /// is a name `/apply` refuses, or the files and removals pass a limit, their archive written
    /// as the origin writes a put's. Otherwise it puts them as [`put_into`] does.
    #[allow(clippy::type_complexity)]
    fn apply_within(
        limits: ApplyLimits,
        space: PathBuf,
        given: Arc<parking_lot::Mutex<Vec<String>>>,
    ) -> impl FnOnce(
        Vec<(String, Option<Vec<u8>>)>,
        BTreeMap<String, Option<String>>,
    ) -> std::future::Ready<Option<Vec<String>>> {
        move |files, expected| {
            use origin_http_server::apply::{manifest_takes, planned_install_parent_keys};
            let paths: Vec<&str> = files.iter().map(|(path, _)| path.as_str()).collect();
            let (archive, expanded) = archive_of(&files);
            let takes = paths.iter().all(|path| manifest_takes(path))
                && paths.len() <= limits.entries
                && paths.iter().map(|path| path.len()).sum::<usize>() <= limits.path_bytes
                && archive <= limits.archive_bytes
                && expanded <= limits.archive_bytes.saturating_mul(4)
                && planned_install_parent_keys(&paths)
                    .is_ok_and(|folders| folders.len() < limits.folders);
            if !takes {
                return std::future::ready(None);
            }
            put_into(space, given)(files, expected)
        }
    }

    fn read(path: PathBuf) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    /// The paths of what is left of a turn's rest, as the record beside `folder` lists them.
    fn rest_left_in(folder: &Path) -> Vec<String> {
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(record_of(folder)).expect("a record"))
                .expect("json");
        record["rest_left"]
            .as_array()
            .map(|rest| {
                rest.iter()
                    .filter_map(|change| change["path"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The paths whose turn's versions nothing kept yet, as the record beside `folder` lists them.
    fn keep_left_in(folder: &Path) -> Vec<String> {
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(record_of(folder)).expect("a record"))
                .expect("json");
        serde_json::from_value(record["keep_left"].clone()).unwrap_or_default()
    }

    /// A keep that keeps every version it is given, as a recovery ref does: none is left.
    async fn keep_all(_: PathBuf, _: Vec<String>) -> Vec<String> {
        Vec::new()
    }

    /// Waits for `folder` and its record to be removed in the background.
    fn gone(folder: &Path) -> bool {
        for _ in 0..100 {
            if !folder.exists() && !record_of(folder).exists() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    /// A live turn's rest waits in its folder while the space's folder stays busy: an origin
    /// whose writes go on past the wait, and then a lock held past what is left of it. Each time
    /// the folder is not done, its record names what is left, from before the wait begins, and what
    /// waits is counted, a version nothing kept too. Once the space's folder is free, the rest goes
    /// in and the folder is done.
    #[tokio::test]
    async fn a_turns_rest_waits_in_its_folder_while_the_space_folder_is_locked() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[("README.md", "one\n")]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join(".env"), "A=1\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        // git is done: from here the clock moves only when nothing else can.
        tokio::time::pause();
        // The wait begins behind the origin's writes, once the record lists the rest.
        let busy = async {
            assert_eq!(rest_left_in(turn.path()), [".env"]);
            std::future::pending::<()>().await
        };
        let unkept = ["README.md".to_string()];
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &unkept, busy)
            .await;
        assert!(brought.is_none(), "{brought:?}");
        assert_eq!(waits, 2, "the rest, and the version nothing kept");
        assert!(!folder.0.done.load(Ordering::SeqCst), "the folder stays");
        assert_eq!(rest_left_in(turn.path()), [".env"]);

        let held = origin_http_server::acquire_workspace_apply_lock_within(
            space.path(),
            std::time::Duration::ZERO,
        )
        .expect("lockable")
        .expect("free");
        let queue = tokio::time::sleep(SPACE_LOCK_WAIT - std::time::Duration::from_millis(200));
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], queue)
            .await;
        assert!(brought.is_none(), "{brought:?}");
        assert_eq!(waits, 1);
        assert!(!folder.0.done.load(Ordering::SeqCst), "the folder stays");
        assert_eq!(rest_left_in(turn.path()), [".env"]);
        assert!(!space.path().join(".env").exists());

        drop(held);
        tokio::time::resume();
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
            .await;
        assert_eq!(brought.expect("brought in").put, [".env"]);
        assert_eq!(waits, 0);
        assert_eq!(read(space.path().join(".env")).as_deref(), Some("A=1\n"));
        assert!(folder.0.done.load(Ordering::SeqCst));
        assert!(!record_of(turn.path()).exists());
    }

    /// A rest that leaves only folders the space's folder already holds is done at once: no wait
    /// behind the origin's writes or for the lock, nothing to bring in, and the folder is done
    /// with no record left beside it.
    #[tokio::test]
    async fn a_rest_the_drop_leaves_empty_is_done_at_once() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[("README.md", "one\n")]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::create_dir_all(turn.path().join("dist")).expect("turn");
        std::fs::create_dir_all(space.path().join("dist")).expect("space");
        let changes = folder.changes(&started).await.expect("changes");
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        assert_eq!(rest, ["dist"]);
        let queue = std::future::poll_fn(|_| -> std::task::Poll<()> {
            panic!("an empty rest waits for nothing")
        });
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], queue)
            .await;
        assert_eq!(brought, Some(BroughtBack::default()));
        assert_eq!(waits, 0);
        assert!(folder.0.done.load(Ordering::SeqCst));
        assert!(!record_of(turn.path()).exists());
    }

    /// A new `.env` in `turn`, as the rest lists it.
    fn a_new_env(turn: &Path) -> [RestChange; 1] {
        std::fs::write(turn.join(".env"), "A=1\n").expect("turn");
        [RestChange {
            path: ".env".to_string(),
            left: Some(WalkEntry::of(
                &std::fs::symlink_metadata(turn.join(".env")).expect("left"),
            )),
            found: None,
            keep_beside: false,
        }]
    }

    /// The wait behind the origin's own writes comes before the lock, and counts toward the same
    /// minute as the lock's: an origin that keeps the space's folder busy leaves the rest waiting
    /// in the turn's folder, and never holds the turn longer than that.
    #[tokio::test(start_paused = true)]
    async fn a_busy_origin_holds_the_rest_no_longer_than_the_lock_wait() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let rest = a_new_env(turn.path());
        let probe = space.path().to_path_buf();
        let busy = async move {
            assert!(
                origin_http_server::acquire_workspace_apply_lock_within(
                    &probe,
                    std::time::Duration::ZERO
                )
                .expect("lockable")
                .is_some(),
                "the lock was taken before the origin's writes were waited for"
            );
            std::future::pending::<()>().await
        };
        let start = tokio::time::Instant::now();
        let waited = tokio::time::timeout(
            SPACE_LOCK_WAIT * 2,
            bring_back(turn.path(), space.path(), &rest, busy),
        )
        .await
        .expect("the wait ends with the lock's");
        assert!(waited.is_none(), "{waited:?}");
        assert!(start.elapsed() <= SPACE_LOCK_WAIT, "{:?}", start.elapsed());
        assert!(!space.path().join(".env").exists());
    }

    /// The lock gets only what is left of the minute once the origin's writes are done: a lock
    /// held past it ends the wait then, not a minute later.
    #[tokio::test(start_paused = true)]
    async fn the_lock_waits_only_for_what_is_left_of_the_minute() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let rest = a_new_env(turn.path());
        let held = origin_http_server::acquire_workspace_apply_lock_within(
            space.path(),
            std::time::Duration::ZERO,
        )
        .expect("lockable")
        .expect("free");
        // The paused clock stands still while the lock is waited for, so this is the wait's own.
        let real = std::time::Instant::now();
        let waited = bring_back(
            turn.path(),
            space.path(),
            &rest,
            tokio::time::sleep(SPACE_LOCK_WAIT - std::time::Duration::from_millis(200)),
        )
        .await;
        assert!(waited.is_none(), "{waited:?}");
        assert!(
            real.elapsed() < std::time::Duration::from_secs(10),
            "{:?}",
            real.elapsed()
        );
        assert!(!space.path().join(".env").exists());
        drop(held);
    }

    /// A stopped turn's rest that the space's folder cannot take is never lost: the folder stays,
    /// its record names what is left once the files a save sends went in, from before the wait
    /// for the lock begins, and the next start brings in only that, without putting those files
    /// again.
    #[tokio::test]
    async fn a_rest_the_space_folder_could_not_take_waits_for_the_next_start() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[("README.md", "one\n")]);
        std::fs::write(space.path().join("README.md"), "one\n").expect("space");
        let folder = turn_folder_at(turn.path());
        folder.begin().await.expect("began");
        std::fs::write(turn.path().join("README.md"), "one\ntwo\n").expect("turn");
        std::fs::write(turn.path().join(".env"), "A=1\n").expect("turn");
        std::fs::create_dir_all(turn.path().join("node_modules/left-pad")).expect("turn");
        std::fs::write(turn.path().join("node_modules/left-pad/index.js"), "x\n").expect("turn");
        // A process that stopped mid-turn leaves the folder and its record.
        drop(folder);
        let leftover = || Leftover {
            folder: turn.path().to_path_buf(),
            record: record_of(turn.path()),
        };
        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let rest_left = [
            ".env",
            "node_modules",
            "node_modules/left-pad",
            "node_modules/left-pad/index.js",
        ];

        let lock = lock_out(space.path());
        let put = put_into(space.path().to_path_buf(), given.clone());
        recover(leftover(), space.path(), ROOMY, put, keep_all, async {
            assert_eq!(rest_left_in(turn.path()), rest_left);
        })
        .await;
        assert_eq!(*given.lock(), ["README.md"]);
        assert_eq!(
            read(space.path().join("README.md")).as_deref(),
            Some("one\ntwo\n")
        );
        assert!(!space.path().join(".env").exists());
        assert!(turn.path().join(".env").exists(), "the folder stays");
        assert_eq!(rest_left_in(turn.path()), rest_left);

        std::fs::remove_dir(&lock).expect("unlocked");
        let put = put_into(space.path().to_path_buf(), given.clone());
        recover(leftover(), space.path(), ROOMY, put, keep_all, async {}).await;
        assert_eq!(*given.lock(), ["README.md"], "the saved files went in once");
        assert_eq!(read(space.path().join(".env")).as_deref(), Some("A=1\n"));
        assert_eq!(
            read(space.path().join("node_modules/left-pad/index.js")).as_deref(),
            Some("x\n")
        );
        assert!(gone(turn.path()));
    }

    /// A rest that waits never brings back a file the save sent: the new folder the save made in
    /// the space's folder leaves the rest before the record lists it, so once the space's folder
    /// removed that folder, the next start brings in only the rest's own entries under it, which
    /// make the folder again.
    #[tokio::test]
    async fn a_rest_that_waits_brings_back_no_file_the_save_sent() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(
            turn.path(),
            &[("README.md", "one\n"), (".gitignore", ".venv/\n*.log\n")],
        );
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::create_dir_all(turn.path().join("scripts/.venv")).expect("turn");
        std::fs::write(turn.path().join("scripts/build.sh"), "make\n").expect("turn");
        std::fs::write(turn.path().join("scripts/build.log"), "built\n").expect("turn");
        std::fs::write(
            turn.path().join("scripts/.venv/pyvenv.cfg"),
            "home = /usr\n",
        )
        .expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            [("scripts/build.sh".to_string(), "created".to_string())]
        );
        // The save sends scripts/build.sh, which makes scripts/ in the space's folder, and the
        // rest waits while the space's folder stays locked.
        std::fs::create_dir_all(space.path().join("scripts")).expect("saved");
        std::fs::write(space.path().join("scripts/build.sh"), "make\n").expect("saved");
        let lock = lock_out(space.path());
        let (waited, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
            .await;
        assert!(waited.is_none(), "{waited:?}");
        assert_eq!(waits, 3, "the count is of the rest the record lists");
        assert_eq!(
            rest_left_in(turn.path()),
            [
                "scripts/.venv",
                "scripts/.venv/pyvenv.cfg",
                "scripts/build.log"
            ]
        );
        // Before the next start, the space's folder removes scripts/, the saved file with it.
        std::fs::remove_dir_all(space.path().join("scripts")).expect("removed");
        std::fs::remove_dir(&lock).expect("unlocked");
        drop(folder);

        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        recover(
            Leftover {
                folder: turn.path().to_path_buf(),
                record: record_of(turn.path()),
            },
            space.path(),
            ROOMY,
            put_into(space.path().to_path_buf(), given.clone()),
            keep_all,
            async {},
        )
        .await;
        assert!(given.lock().is_empty(), "{:?}", given.lock());
        assert!(
            !space.path().join("scripts/build.sh").exists(),
            "the saved file stays removed"
        );
        assert_eq!(
            read(space.path().join("scripts/build.log")).as_deref(),
            Some("built\n")
        );
        assert_eq!(
            read(space.path().join("scripts/.venv/pyvenv.cfg")).as_deref(),
            Some("home = /usr\n")
        );
        assert!(gone(turn.path()));
    }

    /// The links a turn made, one of a file too, changed or removed go in with the rest, as no save
    /// and no put takes one: the space's folder holds them as the turn left them. A new folder with
    /// only a link in it goes in whole, while the new folder the put made leaves the rest before the
    /// record lists it, and a link in it goes in by itself. A live turn's go in as those of a turn a
    /// stopped process left. A file that the turn made of a link is the save's to keep aside, also
    /// where the index says not to look at the link.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_links_a_turn_made_changed_or_removed_go_in_with_the_rest() {
        use std::os::unix::fs::symlink;
        for recovered in [false, true] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            let files = [("AGENTS.md", "one\n"), ("CLAUDE.md", "two\n")];
            let links = ["changed.md", "flagged.md", "gone.md", "own.md"];
            for root in [turn.path(), space.path()] {
                for link in links {
                    symlink("CLAUDE.md", root.join(link)).expect("a link");
                }
                for (path, content) in files {
                    std::fs::write(root.join(path), content).expect("found");
                }
            }
            repository(turn.path(), &files);
            same_times(turn.path(), space.path(), &files.map(|(path, _)| path));
            same_link_times(turn.path(), space.path(), &links);
            let flag = ["update-index", "--assume-unchanged", "flagged.md"];
            git_in(turn.path(), &flag);
            let folder = turn_folder_of(space.path(), turn.path());
            let started = folder.begin().await.expect("began");
            std::fs::create_dir_all(turn.path().join("scripts")).expect("turn");
            std::fs::write(turn.path().join("scripts/run.sh"), "make\n").expect("turn");
            std::fs::create_dir_all(turn.path().join("bin")).expect("turn");
            let left = [
                ("AGENTS.md", "CLAUDE.md"),
                ("bin/run", "../scripts/run.sh"),
                ("changed.md", "AGENTS.md"),
                ("scripts/again", "run.sh"),
            ];
            for path in ["AGENTS.md", "changed.md", "flagged.md", "gone.md", "own.md"] {
                std::fs::remove_file(turn.path().join(path)).expect("turn");
            }
            for (path, target) in left {
                symlink(target, turn.path().join(path)).expect("a link");
            }
            for path in ["flagged.md", "own.md"] {
                std::fs::write(turn.path().join(path), "its own\n").expect("turn");
            }
            let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
            let put = put_into(space.path().to_path_buf(), given.clone());
            let rest = [
                "AGENTS.md",
                "bin",
                "bin/run",
                "changed.md",
                "gone.md",
                "scripts/again",
            ];
            // What the record lists once the put went in, before the wait for the lock.
            let listed = async { assert_eq!(rest_left_in(turn.path()), rest) };
            if recovered {
                drop(folder);
                recover(
                    Leftover {
                        folder: turn.path().to_path_buf(),
                        record: record_of(turn.path()),
                    },
                    space.path(),
                    ROOMY,
                    put,
                    keep_all,
                    listed,
                )
                .await;
                assert!(gone(turn.path()));
            } else {
                // As `put_turn_folder_changes` puts them: the files a save sends, then the rest.
                let changes = folder.changes(&started).await.expect("changes");
                let plan = plan_merge(
                    &folder,
                    space.path(),
                    &changes.files,
                    &changes.found,
                    "alpha",
                )
                .await
                .expect("plan");
                assert_eq!(plan.kept, ["flagged.md", "own.md"]);
                assert_eq!(
                    plan.writes,
                    [("scripts/run.sh".to_string(), b"make\n".to_vec())]
                );
                let (files, expected) =
                    unsaved_changes(turn.path(), &changes.files, &changes.found);
                assert_eq!(put(files, expected).await, Some(Vec::new()));
                let brought = folder
                    .bring_in_rest(&started, space.path(), &changes.rest, &[], listed)
                    .await
                    .0
                    .expect("brought in");
                let whole = rest.into_iter().filter(|path| *path != "bin/run");
                assert_eq!(brought.put, whole.collect::<Vec<_>>());
            }
            assert_eq!(*given.lock(), ["scripts/run.sh"], "no put brings a link");
            for (path, target) in left {
                assert_eq!(
                    std::fs::read_link(space.path().join(path)).ok(),
                    Some(PathBuf::from(target)),
                    "recovered: {recovered}: {path}"
                );
            }
            assert!(std::fs::symlink_metadata(space.path().join("gone.md")).is_err());
            assert_eq!(
                read(space.path().join("bin/run")).as_deref(),
                Some("make\n")
            );
        }
    }

    /// Recovery keeps Claude Code's own files and files that hold a Claude key off the put and any
    /// recovery ref, as a live turn does (3.8): they go in with the rest where the space's folder
    /// still holds what the turn found, and the space keeps what it changed meanwhile.
    #[tokio::test]
    async fn recovery_keeps_claude_codes_files_and_keys_off_the_put_and_the_ref() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let files = [
            ("README.md", "one\n"),
            ("config.ts", "export const key = \"\";\n"),
            (".claude/settings.json", "{}\n"),
            (".mcp.json", "{}\n"),
        ];
        repository(turn.path(), &files);
        for (path, content) in files {
            let target = space.path().join(path);
            std::fs::create_dir_all(target.parent().expect("parent")).expect("dir");
            std::fs::write(target, content).expect("space");
        }
        same_times(turn.path(), space.path(), &files.map(|(path, _)| path));
        let folder = turn_folder_at(turn.path());
        folder.begin().await.expect("began");
        let write = |root: &Path, path: &str, content: &str| {
            std::fs::write(root.join(path), content).expect("write");
        };
        write(turn.path(), "README.md", "one, by the turn\n");
        write(
            turn.path(),
            "config.ts",
            "export const key = \"sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ\";\n",
        );
        write(
            turn.path(),
            ".claude/settings.json",
            "{\"model\": \"turn\"}\n",
        );
        write(turn.path(), ".mcp.json", "{\"mcpServers\": {}}\n");
        // Meanwhile the space changed two of them.
        write(space.path(), "config.ts", "export const key = \"mine\";\n");
        write(
            space.path(),
            ".claude/settings.json",
            "{\"model\": \"mine\"}\n",
        );
        drop(folder);
        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let kept = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let keeper = kept.clone();
        recover(
            Leftover {
                folder: turn.path().to_path_buf(),
                record: record_of(turn.path()),
            },
            space.path(),
            ROOMY,
            put_into(space.path().to_path_buf(), given.clone()),
            move |_, paths| {
                keeper.lock().extend(paths);
                async { Vec::new() }
            },
            async {},
        )
        .await;
        assert_eq!(*given.lock(), ["README.md"]);
        assert!(kept.lock().is_empty(), "{:?}", kept.lock());
        let at = |path: &str| read(space.path().join(path));
        assert_eq!(at("README.md").as_deref(), Some("one, by the turn\n"));
        assert_eq!(at(".mcp.json").as_deref(), Some("{\"mcpServers\": {}}\n"));
        assert_eq!(
            at("config.ts").as_deref(),
            Some("export const key = \"mine\";\n")
        );
        assert_eq!(
            at(".claude/settings.json").as_deref(),
            Some("{\"model\": \"mine\"}\n")
        );
        assert!(gone(turn.path()));
    }

    /// Nothing goes in through a link of the space's folder. Its `node_modules` is a link to a
    /// folder outside it, which the turn replaced with a real folder of new files; and its `lib`
    /// became a link meanwhile, to the folder that held a file the turn removed and where it added
    /// another. No entry under either is written or removed there: each stays out as changed
    /// meanwhile, none failed, and the links stay as the space has them.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_goes_in_under_a_link_of_the_space_folder() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let outside = tempfile::tempdir().expect("outside");
        let packages = outside.path().join("packages");
        std::fs::create_dir_all(packages.join("foo")).expect("outside");
        std::fs::write(packages.join("existing.js"), "theirs\n").expect("outside");
        for root in [turn.path(), space.path()] {
            std::os::unix::fs::symlink(&packages, root.join("node_modules")).expect("a link");
            std::fs::create_dir_all(root.join("lib")).expect("lib");
            std::fs::write(root.join("lib/a.js"), "a\n").expect("lib");
        }
        same_times(space.path(), turn.path(), &["lib/a.js"]);
        let first = walk(turn.path());
        std::fs::remove_file(turn.path().join("node_modules")).expect("unlinked");
        std::fs::create_dir_all(turn.path().join("node_modules/foo")).expect("turn");
        std::fs::write(turn.path().join("node_modules/foo/index.js"), "x\n").expect("turn");
        std::fs::write(turn.path().join("node_modules/bar.js"), "y\n").expect("turn");
        std::fs::remove_file(turn.path().join("lib/a.js")).expect("turn");
        std::fs::write(turn.path().join("lib/new.js"), "n\n").expect("turn");
        let last = walk(turn.path());
        // Meanwhile the space's `lib` moved outside, a link left in its place.
        let moved = outside.path().join("lib");
        std::fs::rename(space.path().join("lib"), &moved).expect("moved");
        std::os::unix::fs::symlink(&moved, space.path().join("lib")).expect("a link");

        let rest = rest_of(&first, &last, &HashSet::new());
        let paths: Vec<&str> = rest.iter().map(|change| change.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "lib/a.js",
                "lib/new.js",
                "node_modules",
                "node_modules/bar.js",
                "node_modules/foo",
                "node_modules/foo/index.js"
            ]
        );
        let brought = bring_back(turn.path(), space.path(), &rest, async {})
            .await
            .expect("the space's folder was free");
        assert_eq!(brought.changed_meanwhile, paths);
        assert!(brought.put.is_empty(), "{brought:?}");
        assert!(brought.failed.is_empty(), "{brought:?}");
        assert!(!packages.join("bar.js").exists());
        assert!(!packages.join("foo/index.js").exists());
        assert_eq!(
            read(packages.join("existing.js")).as_deref(),
            Some("theirs\n")
        );
        assert_eq!(read(moved.join("a.js")).as_deref(), Some("a\n"));
        assert!(!moved.join("new.js").exists());
        for link in ["node_modules", "lib"] {
            assert!(
                std::fs::symlink_metadata(space.path().join(link))
                    .is_ok_and(|metadata| metadata.file_type().is_symlink()),
                "{link}"
            );
        }
    }

    /// A folder of the space's that the turn made a link or a file stays whole, as the space's
    /// folder holds it, whether git ignores the link and the file too or a pattern with a trailing
    /// slash leaves the file to the save: they stay out as changed meanwhile where they are of the
    /// rest, and so does the removal of every file the folder held. None failed, so the turn's folder
    /// is done.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_folder_the_turn_made_a_link_or_a_file_keeps_its_files() {
        let under = ["cache/a.bin", "data/foo", "data/foo/index.js"];
        for (ignored, of_the_rest) in [
            ("cache\ndata\n", vec!["cache", "data"]),
            ("cache/\ndata/\n", vec!["data"]),
        ] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            repository(turn.path(), &[(".gitignore", ignored)]);
            let held = ["cache/a.bin", "data/foo/index.js"];
            for root in [turn.path(), space.path()] {
                std::fs::create_dir_all(root.join("cache")).expect("cache");
                std::fs::create_dir_all(root.join("data/foo")).expect("data");
                for path in held {
                    std::fs::write(root.join(path), "found\n").expect("found");
                }
            }
            same_times(turn.path(), space.path(), &held);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            for path in ["cache", "data"] {
                std::fs::remove_dir_all(turn.path().join(path)).expect("turn");
            }
            std::fs::write(turn.path().join("cache"), "one file\n").expect("turn");
            std::os::unix::fs::symlink(space.path(), turn.path().join("data")).expect("a link");
            let changes = folder.changes(&started).await.expect("changes");
            let (brought, waits) = folder
                .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                .await;
            let brought = brought.expect("the space's folder was free");
            let mut named = [&under[..], &of_the_rest[..]].concat();
            named.sort_unstable();
            assert_eq!(brought.changed_meanwhile, named, "{ignored:?}");
            assert!(brought.put.is_empty(), "{brought:?}");
            assert_eq!(waits, 0, "{brought:?}");
            for path in held {
                assert_eq!(
                    read(space.path().join(path)).as_deref(),
                    Some("found\n"),
                    "{ignored:?}: {path}"
                );
            }
            drop(folder);
            assert!(gone(turn.path()));
        }
    }

    /// A copy the space's folder cannot take waits in the turn's folder: the bring-back lists it
    /// as failed, a new folder's whole clone as much as a file, not as changed meanwhile, and leaves
    /// no staged copy behind; the rest goes in; the folder stays, its record listing only those
    /// entries; a start that still cannot copy them keeps it so; and the next start that can
    /// brings them in without putting anything again, then removes the folder.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_copy_the_space_folder_cannot_take_waits_for_the_next_start() {
        use std::os::unix::fs::PermissionsExt;
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(
            turn.path(),
            &[("README.md", "one\n"), (".gitignore", "cache/\n")],
        );
        for root in [turn.path(), space.path()] {
            std::fs::create_dir_all(root.join("cache")).expect("cache");
        }
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join("cache/new.bin"), "x\n").expect("turn");
        std::fs::create_dir_all(turn.path().join("cache/made")).expect("turn");
        std::fs::write(turn.path().join(".env"), "A=1\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let cache = space.path().join("cache");
        let mode = |mode| {
            std::fs::set_permissions(&cache, std::fs::Permissions::from_mode(mode)).expect("mode")
        };
        mode(0o555);
        if std::fs::write(cache.join("probe"), "").is_ok() {
            // Permissions do not bind here (root): no copy can fail this way.
            mode(0o755);
            folder.done();
            return;
        }
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
            .await;
        mode(0o755);
        let brought = brought.expect("the space's folder was free");
        let waiting = ["cache/made", "cache/new.bin"];
        assert_eq!(brought.failed, waiting);
        assert!(brought.changed_meanwhile.is_empty(), "{brought:?}");
        assert_eq!(brought.put, [".env"]);
        assert_eq!(waits, 2);
        assert!(!folder.0.done.load(Ordering::SeqCst), "the folder stays");
        assert_eq!(rest_left_in(turn.path()), waiting);
        assert_eq!(
            std::fs::read_dir(&cache).expect("cache").count(),
            0,
            "no staged copy is left"
        );
        drop(folder);

        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let start = || {
            recover(
                Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                },
                space.path(),
                ROOMY,
                put_into(space.path().to_path_buf(), given.clone()),
                keep_all,
                async {},
            )
        };
        mode(0o555);
        start().await;
        mode(0o755);
        assert!(turn.path().exists(), "the folder stays");
        assert_eq!(rest_left_in(turn.path()), waiting);
        start().await;
        assert!(given.lock().is_empty(), "{:?}", given.lock());
        assert_eq!(read(cache.join("new.bin")).as_deref(), Some("x\n"));
        assert!(cache.join("made").is_dir());
        assert!(gone(turn.path()));
    }

    /// A new folder that cannot go in whole, for one file in it that cannot be read, goes in one
    /// entry at a time, and the record then lists that file, not the folder, which the space's
    /// folder holds by then: a start after the space removed the folder brings in the file that
    /// waited and none that was removed. It is so whether the turn ended in this process or a
    /// start found it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_new_folder_that_went_in_one_entry_at_a_time_is_not_left_to_go_in_whole() {
        use std::os::unix::fs::PermissionsExt;
        for recovered in [false, true] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            repository(turn.path(), &[(".gitignore", "cache/\n")]);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            let cache = turn.path().join("cache");
            std::fs::create_dir_all(&cache).expect("turn");
            for name in ["a.bin", "locked.bin"] {
                std::fs::write(cache.join(name), "x\n").expect("turn");
            }
            let mode = |mode| {
                let mode = std::fs::Permissions::from_mode(mode);
                std::fs::set_permissions(cache.join("locked.bin"), mode).expect("mode")
            };
            mode(0o000);
            if std::fs::read(cache.join("locked.bin")).is_ok() {
                return; // Permissions do not bind here (root).
            }
            let start = || {
                recover(
                    Leftover {
                        folder: turn.path().to_path_buf(),
                        record: record_of(turn.path()),
                    },
                    space.path(),
                    ROOMY,
                    put_into(space.path().to_path_buf(), Default::default()),
                    keep_all,
                    async {},
                )
            };
            if recovered {
                drop(folder);
                start().await;
            } else {
                let changes = folder.changes(&started).await.expect("changes");
                folder
                    .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                    .await;
                drop(folder);
            }
            let there = || walk(space.path()).into_keys().collect::<Vec<String>>();
            assert_eq!(there(), ["cache", "cache/a.bin"], "recovered: {recovered}");
            assert_eq!(
                rest_left_in(turn.path()),
                ["cache/locked.bin"],
                "recovered: {recovered}"
            );
            std::fs::remove_dir_all(space.path().join("cache")).expect("space");
            mode(0o644);
            start().await;
            assert_eq!(
                there(),
                ["cache", "cache/locked.bin"],
                "recovered: {recovered}"
            );
            assert!(gone(turn.path()), "recovered: {recovered}");
        }
    }

    /// A regression guard for what has always held: a file the turn changed and left unreadable is
    /// never dropped. git cannot read the turn's changes, so a start puts nothing, and the folder
    /// and its record stay for the next start.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_the_turn_left_unreadable_keeps_its_folder() {
        use std::os::unix::fs::PermissionsExt;
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let files = [("README.md", "one\n"), ("config.ts", "one\n")];
        repository(turn.path(), &files);
        for (path, content) in files {
            std::fs::write(space.path().join(path), content).expect("space");
        }
        same_times(turn.path(), space.path(), &files.map(|(path, _)| path));
        let folder = turn_folder_at(turn.path());
        folder.begin().await.expect("began");
        std::fs::write(turn.path().join("README.md"), "two\n").expect("turn");
        std::fs::write(turn.path().join("config.ts"), "two\n").expect("turn");
        let locked = std::fs::Permissions::from_mode(0o000);
        std::fs::set_permissions(turn.path().join("config.ts"), locked).expect("mode");
        if std::fs::read(turn.path().join("config.ts")).is_ok() {
            return; // Permissions do not bind here (root).
        }
        drop(folder);
        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        recover(
            Leftover {
                folder: turn.path().to_path_buf(),
                record: record_of(turn.path()),
            },
            space.path(),
            ROOMY,
            put_into(space.path().to_path_buf(), given.clone()),
            keep_all,
            async {},
        )
        .await;
        assert!(given.lock().is_empty(), "{:?}", given.lock());
        assert!(
            record_of(turn.path()).exists(),
            "the folder and its record stay"
        );
        assert_eq!(
            read(space.path().join("config.ts")).as_deref(),
            Some("one\n")
        );
    }

    /// The turn's versions nothing kept wait in its folder with the rest: the folder is not done,
    /// its record lists them, and each start keeps them first, without putting the turn's files
    /// again. A start that keeps some of them leaves only the others for the next, which is given
    /// nothing a start kept before; once all are kept, the folder goes.
    #[tokio::test]
    async fn the_versions_nothing_kept_wait_and_each_start_keeps_only_those() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(
            turn.path(),
            &[("README.md", "one\n"), ("notes.md", "one\n")],
        );
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join(".env"), "A=1\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let unkept = ["README.md".to_string(), "notes.md".to_string()];
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &unkept, async {})
            .await;
        assert_eq!(brought.expect("brought in").put, [".env"]);
        assert_eq!(waits, 2, "the versions nothing kept");
        assert!(!folder.0.done.load(Ordering::SeqCst), "the folder stays");
        assert!(rest_left_in(turn.path()).is_empty());
        assert_eq!(keep_left_in(turn.path()), unkept);
        drop(folder);

        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let asked = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let start = |left: Vec<String>| {
            let asked = asked.clone();
            recover(
                Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                },
                space.path(),
                ROOMY,
                put_into(space.path().to_path_buf(), given.clone()),
                move |_, paths| {
                    asked.lock().push(paths);
                    async move { left }
                },
                async {},
            )
        };
        // The first start keeps README.md, but notes.md lands nowhere again.
        start(vec!["notes.md".to_string()]).await;
        assert!(turn.path().exists(), "the folder stays");
        assert_eq!(keep_left_in(turn.path()), ["notes.md"]);
        start(Vec::new()).await;
        assert!(given.lock().is_empty(), "{:?}", given.lock());
        assert_eq!(
            *asked.lock(),
            [
                vec!["README.md".to_string(), "notes.md".to_string()],
                vec!["notes.md".to_string()]
            ]
        );
        assert!(gone(turn.path()));
    }

    /// A name the origin's `/apply` refuses (a `:`, a trailing dot or space, a Windows device
    /// name, a `\`) is no file a save sends: it goes with the rest, so one such file neither
    /// refuses the whole save nor is saved under another name. Each such change, a removal
    /// among them, is listed for the save to name; an unpublishable file with such a name is not.
    #[tokio::test]
    async fn a_name_apply_refuses_goes_with_the_rest() {
        let folder = tempfile::tempdir().expect("folder");
        let root = folder.path();
        repository(root, &[("README.md", "one\n"), ("notes:old.md", "old\n")]);
        let turn = turn_folder_at(root);
        let started = turn.begin().await.expect("began");
        std::fs::write(root.join("README.md"), "one\ntwo\n").expect("edit");
        std::fs::write(root.join("ok.md"), "ok\n").expect("new");
        std::fs::remove_file(root.join("notes:old.md")).expect("removed");
        let refused = [
            "run-2026-11-26T09:10:11.json",
            "aux.ts",
            "nul",
            "trailing.",
            "notes ",
            "logs\\out.txt",
        ];
        for name in refused {
            std::fs::write(root.join(name), "x\n").expect("new");
        }
        // A secret and installed packages stay unnamed, whatever their names.
        std::fs::write(root.join(".env:local"), "A=1\n").expect("new");
        std::fs::create_dir_all(root.join("node_modules/x")).expect("new");
        std::fs::write(root.join("node_modules/x/a:b.js"), "x\n").expect("new");
        let changes = turn.changes(&started).await.expect("changes");
        let mut named: Vec<&str> = refused.to_vec();
        named.push("notes:old.md");
        named.sort();
        assert_eq!(changes.refused, named);
        assert!(
            changes
                .rest
                .iter()
                .any(|change| change.path == "notes:old.md" && change.left.is_none()),
            "{:?}",
            changes.rest
        );
        assert_eq!(
            paths(&changes.files),
            vec![
                ("README.md".to_string(), "changed".to_string()),
                ("ok.md".to_string(), "created".to_string()),
            ]
        );
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        for name in refused {
            assert!(rest.contains(&name), "{name:?} in {rest:?}");
        }
        turn.done();
    }

    /// What one `/apply` cannot take goes in with the rest, unsaved, whichever of its limits it
    /// passes. The save, the put of a turn that ends and the put of a start each send only what
    /// fits, in path order, to a fake `/apply` of tiny limits that would refuse them all
    /// otherwise, as it refuses a name `/apply` refuses. What does not fit, removals among it,
    /// goes into the space's folder as the turn left it, and so does that name. The folder is
    /// then done, so the next start finds nothing to do. A removal counts the folder above it, as
    /// `/apply` does while the space's folder holds it. A file zip could only take with zip64
    /// never fits, and nor does one whose real archive is a byte past the limit, the most deflate
    /// grows bytes it cannot shrink.
    #[tokio::test]
    async fn what_one_apply_cannot_take_goes_in_with_the_rest_unsaved() {
        let long = noise(2000);
        let left: [(&str, &[u8]); 4] = [
            ("a/x.md", b"x\n"),
            ("b/long-name.bin", &long),
            ("c.md", b"c\n"),
            ("run:1.json", b"r\n"),
        ];
        let found = [("d/gone.md", "gone\n"), ("old.md", "old\n")];
        let cases: [(ApplyLimits, &[&str]); 4] = [
            // Two entries: the third file and the removals do not fit.
            (
                ApplyLimits {
                    entries: 2,
                    ..ROOMY
                },
                &["a/x.md", "b/long-name.bin"],
            ),
            // 16 bytes of paths: those that would pass them do not fit, shorter ones after them do.
            (
                ApplyLimits {
                    path_bytes: 16,
                    ..ROOMY
                },
                &["a/x.md", "c.md", "old.md"],
            ),
            // Room for the archive of a/x.md alone; removals put nothing in it.
            (
                ApplyLimits {
                    archive_bytes: 500,
                    ..ROOMY
                },
                &["a/x.md", "d/gone.md", "old.md"],
            ),
            // No folder to hold open but the space's own: only what is at the top goes, and the
            // removal under d/, which the space's folder holds, does not.
            (
                ApplyLimits {
                    folders: 1,
                    ..ROOMY
                },
                &["c.md", "old.md"],
            ),
        ];
        for (limits, fits) in cases {
            for way in ["the save", "the put", "a start"] {
                let turn = tempfile::tempdir().expect("turn");
                let space = tempfile::tempdir().expect("space");
                repository(turn.path(), &found);
                for (path, content) in found {
                    let target = space.path().join(path);
                    std::fs::create_dir_all(target.parent().expect("parent")).expect("a folder");
                    std::fs::write(target, content).expect("space");
                }
                same_times(turn.path(), space.path(), &found.map(|(path, _)| path));
                let folder = turn_folder_at(turn.path());
                let started = folder.begin().await.expect("began");
                for (path, bytes) in left {
                    let target = turn.path().join(path);
                    std::fs::create_dir_all(target.parent().expect("parent")).expect("a folder");
                    std::fs::write(target, bytes).expect("written");
                }
                for (path, _) in found {
                    std::fs::remove_file(turn.path().join(path)).expect("removed");
                }
                let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
                let apply = apply_within(limits, space.path().to_path_buf(), given.clone());
                if way == "a start" {
                    drop(folder);
                    let leftover = Leftover {
                        folder: turn.path().to_path_buf(),
                        record: record_of(turn.path()),
                    };
                    recover(leftover, space.path(), limits, apply, keep_all, async {}).await;
                } else {
                    let changes = folder.changes(&started).await.expect("changes");
                    let mut files = changes.files;
                    // What the save's note names.
                    let taken = past_room(turn.path(), &mut files, &started, limits);
                    let all = ["a/x.md", "b/long-name.bin", "c.md", "d/gone.md", "old.md"];
                    let others: Vec<&str> = all.into_iter().filter(|p| !fits.contains(p)).collect();
                    assert_eq!(taken, others, "{way}: {limits:?}");
                    let (sent, expected) = if way == "the save" {
                        let plan = plan_merge(&folder, space.path(), &files, &changes.found, "a")
                            .await
                            .expect("a plan");
                        let writes = plan
                            .writes
                            .into_iter()
                            .map(|(path, bytes)| (path, Some(bytes)));
                        let deletes = plan.deletes.into_iter().map(|path| (path, None));
                        (writes.chain(deletes).collect(), plan.expected)
                    } else {
                        unsaved_changes(turn.path(), &files, &changes.found)
                    };
                    assert!(apply(sent, expected).await.is_some(), "{way}: {limits:?}");
                    let mut rest = changes.rest;
                    rest.extend(rest_past_room(turn.path(), &taken, &started));
                    let (_, waits) = folder
                        .bring_in_rest(&started, space.path(), &rest, &[], async {})
                        .await;
                    assert_eq!(waits, 0, "{way}: {limits:?}");
                    drop(folder);
                }
                assert_eq!(*given.lock(), fits, "{way}: {limits:?}");
                for (path, bytes) in left {
                    let there = std::fs::read(space.path().join(path)).ok();
                    assert_eq!(there.as_deref(), Some(bytes), "{way}: {path}, {limits:?}");
                }
                for (path, _) in found {
                    assert!(
                        !space.path().join(path).exists(),
                        "{way}: {path}, {limits:?}"
                    );
                }
                assert!(gone(turn.path()), "{way}: {limits:?}");
            }
        }
        let huge = tempfile::tempdir().expect("huge");
        std::fs::File::create(huge.path().join("huge.bin"))
            .and_then(|file| file.set_len(1 << 32))
            .expect("a sparse file");
        let mut files = vec![changed_file(
            "huge.bin".to_string(),
            FileChangeKind::Created,
        )];
        let started = started_with(huge.path());
        assert_eq!(
            past_room(huge.path(), &mut files, &started, ROOMY),
            ["huge.bin"]
        );
        assert!(files.is_empty());

        let noisy = tempfile::tempdir().expect("noisy");
        let bytes = noise(1 << 20);
        std::fs::write(noisy.path().join("noise.bin"), &bytes).expect("written");
        let (archive, _) = archive_of(&[("noise.bin".to_string(), Some(bytes))]);
        let mut files = vec![changed_file(
            "noise.bin".to_string(),
            FileChangeKind::Created,
        )];
        let limits = ApplyLimits {
            archive_bytes: archive - 1,
            ..ROOMY
        };
        let started = started_with(noisy.path());
        assert_eq!(
            past_room(noisy.path(), &mut files, &started, limits),
            ["noise.bin"]
        );
    }

    /// A file a save would send but no `/apply` can take, past what one takes or by its name, which
    /// no recovery ref keeps either, keeps the turn's version beside the space's own where the
    /// space's folder changed it while the turn worked: a clone named as every kept copy is, a long
    /// name cut to fit, while the space keeps its edit. Where the space's folder holds the turn's
    /// bytes already, nothing is copied and the file counts as brought. The turn's folder is then
    /// done, whether the turn ended in this process or a start found it.
    #[tokio::test]
    async fn a_file_no_apply_takes_that_the_space_changed_keeps_the_turns_version_beside_it() {
        let limits = ApplyLimits {
            archive_bytes: 500,
            ..ROOMY
        };
        let long = format!("{}.md", "l".repeat(240));
        let long_copy = format!("{} (Claude Code's version).md", "l".repeat(228));
        let found = [
            ("big.md", "found\n"),
            (long.as_str(), "found\n"),
            ("run:1.md", "found\n"),
            ("same.md", "found\n"),
            ("small.md", "found\n"),
        ];
        let kept = [
            ("big.md", "big (Claude Code's version).md"),
            (long.as_str(), long_copy.as_str()),
            ("run:1.md", "run:1 (Claude Code's version).md"),
        ];
        let turns = "the turn's\n".repeat(100);
        for way in ["a turn that ends", "a start"] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            repository(turn.path(), &found);
            for (path, content) in found {
                std::fs::write(space.path().join(path), content).expect("space");
            }
            same_times(turn.path(), space.path(), &found.map(|(path, _)| path));
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            for path in ["big.md", long.as_str(), "run:1.md", "same.md"] {
                std::fs::write(turn.path().join(path), &turns).expect("turn");
            }
            std::fs::write(turn.path().join("small.md"), "small\n").expect("turn");
            // Meanwhile the space's folder: its own edits, and the turn's very bytes in same.md.
            for (path, _) in kept {
                std::fs::write(space.path().join(path), "the space's\n").expect("space");
            }
            std::fs::write(space.path().join("same.md"), &turns).expect("space");
            let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
            let put = put_into(space.path().to_path_buf(), given.clone());
            if way == "a start" {
                drop(folder);
                let leftover = Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                };
                recover(leftover, space.path(), limits, put, keep_all, async {}).await;
            } else {
                // As the put of a turn that ends brings them in; the save's rest is the same.
                let changes = folder.changes(&started).await.expect("changes");
                assert_eq!(changes.refused, ["run:1.md"]);
                let mut files = changes.files;
                let taken = past_room(turn.path(), &mut files, &started, limits);
                assert_eq!(taken, ["big.md", long.as_str(), "same.md"]);
                let (sent, expected) = unsaved_changes(turn.path(), &files, &changes.found);
                assert_eq!(put(sent, expected).await, Some(Vec::new()));
                let mut rest = changes.rest;
                rest.extend(rest_past_room(turn.path(), &taken, &started));
                let (brought, waits) = folder
                    .bring_in_rest(&started, space.path(), &rest, &[], async {})
                    .await;
                let brought = brought.expect("the space's folder was free");
                assert_eq!(
                    brought.kept_beside,
                    kept.map(|(path, copy)| (path.to_string(), copy.to_string()))
                );
                assert_eq!(brought.put, ["same.md"]);
                assert!(brought.changed_meanwhile.is_empty(), "{brought:?}");
                assert!(brought.failed.is_empty(), "{brought:?}");
                assert_eq!(waits, 0);
                drop(folder);
            }
            assert_eq!(*given.lock(), ["small.md"], "{way}");
            let at = |path: &str| read(space.path().join(path));
            assert_eq!(at("small.md").as_deref(), Some("small\n"), "{way}");
            for (path, copy) in kept {
                assert_eq!(at(path).as_deref(), Some("the space's\n"), "{way}");
                assert_eq!(at(copy).as_deref(), Some(turns.as_str()), "{way}");
            }
            assert_eq!(at("same.md").as_deref(), Some(turns.as_str()), "{way}");
            assert!(
                !space
                    .path()
                    .join("same (Claude Code's version).md")
                    .exists(),
                "{way}"
            );
            assert!(gone(turn.path()), "{way}");
        }
    }

    /// The turn's version of a file no `/apply` takes never goes beside it under a link of the
    /// space's folder: a file of a folder the space made a link meanwhile gets no copy, there or
    /// through the link, and waits in the turn's folder, its record listing it as one to keep.
    /// A start that still finds the link keeps it waiting; one that finds a folder there again
    /// keeps the turn's version beside the space's, and the folder is done.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_turns_version_no_apply_takes_never_goes_beside_a_file_under_a_link() {
        let limits = ApplyLimits {
            archive_bytes: 500,
            ..ROOMY
        };
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let outside = tempfile::tempdir().expect("outside");
        repository(turn.path(), &[("lib/deep.md", "found\n")]);
        std::fs::create_dir_all(space.path().join("lib")).expect("lib");
        std::fs::write(space.path().join("lib/deep.md"), "found\n").expect("space");
        same_times(turn.path(), space.path(), &["lib/deep.md"]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        let turns = "the turn's\n".repeat(100);
        std::fs::write(turn.path().join("lib/deep.md"), &turns).expect("turn");
        // Meanwhile the space's `lib` moved outside, a link left in its place.
        let moved = outside.path().join("lib");
        std::fs::rename(space.path().join("lib"), &moved).expect("moved");
        std::os::unix::fs::symlink(&moved, space.path().join("lib")).expect("a link");

        let changes = folder.changes(&started).await.expect("changes");
        let mut files = changes.files;
        let taken = past_room(turn.path(), &mut files, &started, limits);
        assert_eq!(taken, ["lib/deep.md"]);
        let mut rest = changes.rest;
        rest.extend(rest_past_room(turn.path(), &taken, &started));
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &rest, &[], async {})
            .await;
        let brought = brought.expect("the space's folder was free");
        assert_eq!(brought.failed, ["lib/deep.md"]);
        assert!(brought.kept_beside.is_empty(), "{brought:?}");
        assert!(brought.changed_meanwhile.is_empty(), "{brought:?}");
        assert!(brought.put.is_empty(), "{brought:?}");
        assert_eq!(waits, 1);
        assert!(!folder.0.done.load(Ordering::SeqCst), "the folder stays");
        let listed = || -> Vec<RestChange> {
            let record: Record =
                serde_json::from_slice(&std::fs::read(record_of(turn.path())).expect("a record"))
                    .expect("json");
            record.rest_left.expect("the rest left")
        };
        assert_eq!(listed(), rest);
        let outside_names = || -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&moved)
                .expect("outside")
                .map(|entry| {
                    entry
                        .expect("an entry")
                        .file_name()
                        .into_string()
                        .expect("utf8")
                })
                .collect();
            names.sort();
            names
        };
        assert_eq!(outside_names(), ["deep.md"]);
        assert_eq!(read(moved.join("deep.md")).as_deref(), Some("found\n"));
        drop(folder);

        let start = || {
            recover(
                Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                },
                space.path(),
                limits,
                put_into(space.path().to_path_buf(), Default::default()),
                keep_all,
                async {},
            )
        };
        start().await;
        assert_eq!(
            listed(),
            rest,
            "a start that finds the link keeps it waiting"
        );
        assert_eq!(outside_names(), ["deep.md"]);
        // The space's folder holds a folder there again, with an edit of its own.
        std::fs::remove_file(space.path().join("lib")).expect("unlinked");
        std::fs::create_dir_all(space.path().join("lib")).expect("lib");
        std::fs::write(space.path().join("lib/deep.md"), "the space's\n").expect("space");
        start().await;
        assert_eq!(
            read(space.path().join("lib/deep.md")).as_deref(),
            Some("the space's\n")
        );
        assert_eq!(
            read(space.path().join("lib/deep (Claude Code's version).md")).as_deref(),
            Some(turns.as_str())
        );
        assert_eq!(outside_names(), ["deep.md"]);
        assert!(gone(turn.path()));
    }

    /// A write the disk refuses, as a full one does, fails the whole write of a record, so the one
    /// before it stays. A file open for reading only refuses it in the same place: in the thread
    /// that tokio gives the bytes to.
    #[tokio::test]
    async fn a_write_the_disk_refuses_is_not_taken_for_done() {
        let folder = tempfile::tempdir().expect("folder");
        let path = folder.path().join("a-file");
        std::fs::write(&path, "").expect("a file");
        let read_only = tokio::fs::File::open(&path).await.expect("open");
        assert!(write_through(read_only, b"{}").await.is_err());
    }

    /// Where no clone can be made, a folder is copied with everything under it, links as links.
    #[test]
    fn a_folder_is_copied_plainly_where_no_clone_can_be_made() {
        let root = tempfile::tempdir().expect("root");
        let source = root.path().join("source");
        std::fs::create_dir_all(source.join("lodash/lib")).expect("dirs");
        std::fs::write(source.join("lodash/index.js"), "x\n").expect("file");
        std::fs::write(source.join("lodash/lib/a.js"), "a\n").expect("file");
        #[cfg(unix)]
        std::os::unix::fs::symlink("index.js", source.join("lodash/main.js")).expect("link");
        let target = root.path().join("target");
        copy_plainly(&source, &target).expect("copied");
        assert_eq!(
            std::fs::read_to_string(target.join("lodash/index.js"))
                .ok()
                .as_deref(),
            Some("x\n")
        );
        assert_eq!(
            std::fs::read_to_string(target.join("lodash/lib/a.js"))
                .ok()
                .as_deref(),
            Some("a\n")
        );
        #[cfg(unix)]
        assert_eq!(
            std::fs::read_link(target.join("lodash/main.js")).ok(),
            Some(PathBuf::from("index.js"))
        );
    }

    #[test]
    fn a_kept_copy_takes_a_name_the_folder_does_not_hold() {
        let space = tempfile::tempdir().expect("space");
        assert_eq!(
            kept_copy_name(space.path(), "docs/notes.md"),
            "docs/notes (Claude Code's version).md"
        );
        std::fs::create_dir_all(space.path().join("docs")).expect("docs");
        std::fs::write(
            space.path().join("docs/notes (Claude Code's version).md"),
            "x",
        )
        .expect("x");
        assert_eq!(
            kept_copy_name(space.path(), "docs/notes.md"),
            "docs/notes (Claude Code's version 2).md"
        );
        assert_eq!(
            kept_copy_name(space.path(), "Makefile"),
            "Makefile (Claude Code's version)"
        );
        assert_eq!(
            kept_copy_name(space.path(), ".env"),
            ".env (Claude Code's version)"
        );
        assert_eq!(
            kept_copy_name(space.path(), "config/.env.example"),
            "config/Claude Code's version of .env.example"
        );
        // A link that leads nowhere holds its name too.
        #[cfg(unix)]
        {
            let link = space.path().join("docs/plan (Claude Code's version).md");
            std::os::unix::fs::symlink("nowhere", link).expect("a link");
            assert_eq!(
                kept_copy_name(space.path(), "docs/plan.md"),
                "docs/plan (Claude Code's version 2).md"
            );
        }
    }

    /// A kept copy's name takes 255 bytes at most, as a file's name may: a long one is cut before
    /// the words, never inside a character, and keeps its extension unless that is the long part.
    #[test]
    fn a_kept_copy_of_a_long_name_fits_what_a_name_may_take() {
        let space = tempfile::tempdir().expect("space");
        let named = |path: String| kept_copy_name(space.path(), &path);
        assert_eq!(
            named(format!("docs/a{}.md", "é".repeat(125))),
            format!("docs/a{} (Claude Code's version).md", "é".repeat(113))
        );
        let copy = named(format!("a.{}", "b".repeat(253)));
        assert_eq!(
            copy,
            format!("a.{} (Claude Code's version)", "b".repeat(229))
        );
        assert_eq!(copy.len(), 255);
    }

    /// A file the turn left that became a link, or whose folder did, before its version goes beside
    /// the space's is not followed: nothing goes in, and no byte of what the link points to.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_swapped_in_where_a_turns_version_was_is_never_followed() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("id"), "a key\n").expect("outside");
        std::fs::write(outside.path().join("big.md"), "private\n").expect("outside");
        let paths = ["big.md", "lib/big.md"];
        repository(turn.path(), &paths.map(|path| (path, "found\n")));
        std::fs::create_dir(space.path().join("lib")).expect("space");
        for path in paths {
            std::fs::write(space.path().join(path), "found\n").expect("space");
        }
        same_times(turn.path(), space.path(), &paths);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        for path in paths {
            std::fs::write(turn.path().join(path), "the turn's\n").expect("turn");
            std::fs::write(space.path().join(path), "the space's\n").expect("space");
        }
        let rest = rest_past_room(turn.path(), &paths.map(str::to_string), &started);
        assert_eq!(rest.len(), 2);
        std::fs::remove_dir_all(turn.path().join("lib")).expect("removed");
        std::os::unix::fs::symlink(outside.path(), turn.path().join("lib")).expect("a link");
        std::fs::remove_file(turn.path().join("big.md")).expect("removed");
        std::os::unix::fs::symlink(outside.path().join("id"), turn.path().join("big.md"))
            .expect("a link");
        let (brought, _) = folder
            .bring_in_rest(&started, space.path(), &rest, &[], async {})
            .await;
        let brought = brought.expect("free");
        assert!(brought.kept_beside.is_empty(), "{brought:?}");
        assert_eq!(brought.changed_meanwhile, paths);
        for copy in [
            "big (Claude Code's version).md",
            "lib/big (Claude Code's version).md",
        ] {
            assert!(
                std::fs::symlink_metadata(space.path().join(copy)).is_err(),
                "{copy}"
            );
        }
    }

    /// A copy beside a file takes no link at its source, and never replaces what holds its name.
    #[cfg(unix)]
    #[test]
    fn a_copy_beside_a_file_takes_no_link_and_replaces_nothing() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("id"), "a key\n").expect("file");
        let link = root.path().join("link.md");
        std::os::unix::fs::symlink("id", &link).expect("a link");
        let target = root.path().join("copy.md");
        assert!(copy_beside(&link, &target).is_err());
        assert!(std::fs::symlink_metadata(&target).is_err());
        std::fs::write(&target, "held\n").expect("held");
        assert!(copy_beside(&root.path().join("id"), &target).is_err());
        assert_eq!(read(target).as_deref(), Some("held\n"));
        assert_eq!(std::fs::read_dir(root.path()).expect("root").count(), 3);
    }

    /// A version no `/apply` takes whose copy cannot be made, or that cannot be read, waits in the
    /// turn folder, and the next start makes the copy.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_turns_version_that_cannot_go_beside_its_file_waits() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path, mode: u32| {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("mode")
        };
        for way in [
            "the space's folder takes no file",
            "the version cannot be read",
        ] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            repository(turn.path(), &[("lib/big.md", "found\n")]);
            std::fs::create_dir(space.path().join("lib")).expect("lib");
            std::fs::write(space.path().join("lib/big.md"), "found\n").expect("space");
            same_times(turn.path(), space.path(), &["lib/big.md"]);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            std::fs::write(turn.path().join("lib/big.md"), "the turn's\n").expect("turn");
            std::fs::write(space.path().join("lib/big.md"), "the space's\n").expect("space");
            let rest = rest_past_room(turn.path(), &["lib/big.md".to_string()], &started);
            let (shut, open, closed) = if way == "the version cannot be read" {
                (turn.path().join("lib"), 0o755, 0o000)
            } else {
                (space.path().join("lib"), 0o755, 0o555)
            };
            mode(&shut, closed);
            let (brought, waits) = folder
                .bring_in_rest(&started, space.path(), &rest, &[], async {})
                .await;
            mode(&shut, open);
            let brought = brought.expect("free");
            assert_eq!(brought.failed, ["lib/big.md"], "{way}: {brought:?}");
            assert_eq!(waits, 1, "{way}");
            assert!(!folder.0.done.load(Ordering::SeqCst), "{way}");
            assert_eq!(rest_left_in(turn.path()), ["lib/big.md"], "{way}");
            drop(folder);
            recover(
                Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                },
                space.path(),
                ROOMY,
                put_into(space.path().to_path_buf(), Default::default()),
                keep_all,
                async {},
            )
            .await;
            assert_eq!(
                read(space.path().join("lib/big (Claude Code's version).md")).as_deref(),
                Some("the turn's\n"),
                "{way}"
            );
            assert!(gone(turn.path()), "{way}");
        }
    }

    /// A folder the turn left closed to its owner is opened before its changes are read: an edit of
    /// a file the repository tracks there is sent, what git ignores there comes in with the rest,
    /// and what the turn left as it was stays. A folder the turn made, closed the same way, goes in
    /// whole.
    #[cfg(unix)]
    #[tokio::test]
    async fn what_the_turn_changed_in_a_folder_it_closed_comes_back() {
        use std::os::unix::fs::PermissionsExt;
        for closed in [0o600, 0o300, 0o000] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            repository(
                turn.path(),
                &[(".gitignore", "certs/\nlogs/\n"), ("src/a.ts", "found\n")],
            );
            for root in [turn.path(), space.path()] {
                std::fs::create_dir(root.join("certs")).expect("dir");
                std::fs::write(root.join("certs/server.key"), "found\n").expect("file");
            }
            same_times(turn.path(), space.path(), &["certs/server.key"]);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            let write =
                |path: &str| std::fs::write(turn.path().join(path), "the turn's\n").expect("turn");
            write("src/a.ts");
            write("certs/new.key");
            std::fs::create_dir_all(turn.path().join("logs/today")).expect("turn");
            write("logs/today/run.log");
            for path in ["src", "certs", "logs/today", "logs"] {
                let mode = std::fs::Permissions::from_mode(closed);
                std::fs::set_permissions(turn.path().join(path), mode).expect("mode");
            }
            let changes = folder.changes(&started).await.expect("changes");
            assert_eq!(
                paths(&changes.files),
                [("src/a.ts".to_string(), "changed".to_string())],
                "{closed:o}"
            );
            let (brought, waits) = folder
                .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                .await;
            let brought = brought.expect("the space's folder was free");
            assert_eq!(waits, 0, "{closed:o}: {brought:?}");
            assert!(
                brought.changed_meanwhile.is_empty(),
                "{closed:o}: {brought:?}"
            );
            assert_eq!(
                ["certs/server.key", "certs/new.key", "logs/today/run.log"]
                    .map(|path| read(space.path().join(path))),
                ["found\n", "the turn's\n", "the turn's\n"]
                    .map(|content| Some(content.to_string())),
                "{closed:o}"
            );
            drop(folder);
            assert!(gone(turn.path()));
        }
    }

    /// A folder that cannot be opened after the turn either, closed by an access list or closed to
    /// everyone and locked in the Finder, is not read as unchanged: the turn's changes are not
    /// read, so the turn's folder and its record stay for the next start.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_folder_that_stays_closed_keeps_the_turns_folder() {
        for close in [
            &[["chmod", "+a", "everyone deny list,search"]][..],
            &[["chmod", "-h", "000"], ["chflags", "-h", "uchg"]],
        ] {
            let turn = tempfile::tempdir().expect("turn");
            repository(turn.path(), &[("src/a.ts", "found\n")]);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            let src = turn.path().join("src");
            std::fs::write(src.join("a.ts"), "the turn's\n").expect("turn");
            let run = |[program, how, what]: [&str; 3]| {
                let ran = Command::new(program).args([how, what]).arg(&src).status();
                assert!(ran.expect(program).success(), "{program} {how} {what}");
            };
            close.iter().copied().for_each(run);
            let changes = folder.changes(&started).await;
            // Opened again first, so the test's folder can go.
            run(["chflags", "-h", "nouchg"]);
            run(["chmod", "-h", "755"]);
            let opened = Command::new("chmod").arg("-N").arg(&src).status();
            assert!(opened.expect("chmod").success());
            assert!(changes.is_none(), "{close:?}: {changes:?}");
            assert!(turn.path().exists(), "{close:?}");
            assert!(record_of(turn.path()).exists(), "{close:?}");
        }
    }

    /// Two files whose names differ by letter case alone, on a volume that tells them apart: the one
    /// the turn told git to ignore goes with the rest, though git still has the other.
    #[tokio::test]
    async fn a_file_git_ignores_now_is_not_taken_for_another_of_its_name_in_another_case() {
        let turn = tempfile::tempdir().expect("turn");
        repository(
            turn.path(),
            &[(".gitignore", "dist/\n"), ("notes.md", "found\n")],
        );
        if std::fs::symlink_metadata(turn.path().join("Notes.md")).is_ok() {
            eprintln!("skipped: this volume ignores letter case");
            return;
        }
        std::fs::write(turn.path().join("Notes.md"), "found\n").expect("file");
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join(".gitignore"), "dist/\n/Notes.md\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            [(".gitignore".to_string(), "changed".to_string())]
        );
        assert!(changes.rest.is_empty(), "{:?}", changes.rest);
        folder.done();
    }

    /// A file git had not recorded yet that the turn renamed by letter case alone, on a volume that
    /// ignores case: git lists its old name as removed and the disk still answers to it, but the
    /// turn did not tell git to ignore it, so a save still sends what the turn wrote there.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_file_renamed_by_letter_case_alone_is_still_saved() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[("a.md", "found\n")]);
        for root in [turn.path(), space.path()] {
            std::fs::write(root.join("Notes.md"), "found\n").expect("file");
        }
        if std::fs::symlink_metadata(turn.path().join("NOTES.md")).is_err() {
            eprintln!("skipped: this volume tells letter case apart");
            return;
        }
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        let renamed = turn.path().join("notes.md");
        std::fs::rename(turn.path().join("Notes.md"), &renamed).expect("turn");
        std::fs::write(&renamed, "the turn's\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let plan = plan_merge(
            &folder,
            space.path(),
            &changes.files,
            &changes.found,
            "Claude Code",
        )
        .await
        .expect("a plan");
        assert_eq!(
            plan.writes,
            [("Notes.md".to_string(), b"the turn's\n".to_vec())]
        );
        folder.done();
    }

    /// A folder the turn renamed by letter case alone, on a volume that ignores case: git sees no
    /// change and the walk reads every file in it as gone and new, but none of them was removed, so
    /// the space's ignored files stay.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_folder_renamed_by_letter_case_alone_keeps_its_ignored_files() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(
            turn.path(),
            &[(".gitignore", "*.env\n"), ("Backend/app.py", "app\n")],
        );
        std::fs::create_dir(space.path().join("Backend")).expect("space");
        for root in [turn.path(), space.path()] {
            std::fs::write(root.join("Backend/app.py"), "app\n").expect("file");
            std::fs::write(root.join("Backend/local.env"), "found\n").expect("file");
        }
        if std::fs::symlink_metadata(turn.path().join("BACKEND")).is_err() {
            eprintln!("skipped: this volume tells letter case apart");
            return;
        }
        same_times(
            turn.path(),
            space.path(),
            &["Backend/app.py", "Backend/local.env"],
        );
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        for (from, to) in [("Backend", "renaming"), ("renaming", "backend")] {
            std::fs::rename(turn.path().join(from), turn.path().join(to)).expect("turn");
        }
        let changes = folder.changes(&started).await.expect("changes");
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
            .await;
        assert_eq!(waits, 0, "{brought:?}");
        assert_eq!(
            read(space.path().join("Backend/local.env")).as_deref(),
            Some("found\n")
        );
        let brought = brought.expect("the space's folder was free");
        assert!(
            brought
                .changed_meanwhile
                .iter()
                .all(|path| path.starts_with("backend/")),
            "{brought:?}"
        );
        drop(folder);
        assert!(gone(turn.path()));
    }

    /// What the walk no longer finds is removed from the space's folder only where the turn's
    /// folder lacks it too: not a file of a folder the turn left without permission to search it,
    /// which no note names, as the turn changed nothing there.
    #[cfg(unix)]
    #[tokio::test]
    async fn what_the_turns_folder_still_holds_is_not_removed_from_the_spaces() {
        use std::os::unix::fs::PermissionsExt;
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[(".gitignore", "certs/\n")]);
        let held = "certs/server.key";
        for root in [turn.path(), space.path()] {
            std::fs::create_dir(root.join("certs")).expect("dir");
            std::fs::write(root.join(held), "found\n").expect("file");
        }
        same_times(turn.path(), space.path(), &[held]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        let mode = |mode: u32| {
            std::fs::set_permissions(
                turn.path().join("certs"),
                std::fs::Permissions::from_mode(mode),
            )
            .expect("mode")
        };
        // What a walk that could not read the folder lists: the file as gone.
        let rest = [RestChange {
            path: held.to_string(),
            left: None,
            found: started.walk.get(held).copied(),
            keep_beside: false,
        }];
        mode(0o600);
        let (brought, _) = folder
            .bring_in_rest(&started, space.path(), &rest, &[], async {})
            .await;
        mode(0o755);
        let brought = brought.expect("the space's folder was free");
        assert_eq!(read(space.path().join(held)).as_deref(), Some("found\n"));
        assert_eq!(brought.changed_meanwhile, [held], "{brought:?}");
        drop(folder);
        assert!(gone(turn.path()));
    }

    /// Files of a folder the turn made a link stay as the space holds them: git lists them as
    /// removed, but a read of them would go through the link, to files outside the space.
    #[cfg(unix)]
    #[tokio::test]
    async fn no_version_is_read_through_a_link_the_turn_made_of_a_folder() {
        let turn = tempfile::tempdir().expect("turn");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("README.md"), "private\n").expect("outside");
        repository(
            turn.path(),
            &[
                ("docs/README.md", "found\n"),
                ("docs/old.md", "found\n"),
                ("a.md", "a\n"),
            ],
        );
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::remove_dir_all(turn.path().join("docs")).expect("turn");
        std::os::unix::fs::symlink(outside.path(), turn.path().join("docs")).expect("a link");
        std::fs::write(turn.path().join("a.md"), "edited\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let sent: Vec<&str> = changes
            .files
            .iter()
            .map(|file| file.workspace_path.as_str())
            .collect();
        assert_eq!(sent, ["a.md"]);
        // The link itself is of the rest, as no save takes one.
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        assert_eq!(rest, ["docs"]);
        assert_eq!(version_at(turn.path(), "docs/README.md"), Version::Other);
        folder.done();
    }

    /// The files of a repository nested in the space, as `npx create-next-app web` makes one, are
    /// saved as any other: an edit, a new file and a removal. Whether the space saved them before,
    /// whether it has a commit, and whether the turn made the repository make no difference, nor does
    /// a turn that commits there and in the space's own repository: that alone sends nothing. What it
    /// ignores and its `.git` come in with the rest, the turn's commit with them.
    #[tokio::test]
    async fn the_files_of_a_nested_repository_are_saved_as_any_other() {
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Web {
            NeverSaved,
            Saved,
            MadeByTheTurn,
        }
        for nested in [Web::NeverSaved, Web::Saved, Web::MadeByTheTurn] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            let web = turn.path().join("web");
            let found = [
                ("web/.gitignore", "node_modules/\nprivate/\n"),
                ("web/page.tsx", "found\n"),
                ("web/old.ts", "old\n"),
                ("web/node_modules/dep/i.js", "found\n"),
                ("web/private/key.ts", "found\n"),
            ];
            if nested == Web::NeverSaved {
                repository(turn.path(), &[("README.md", "found\n")]);
                std::fs::create_dir(&web).expect("a folder");
                git_in(&web, &["init", "-q", "-b", "main"]);
                for (path, content) in found {
                    let file = turn.path().join(path);
                    std::fs::create_dir_all(file.parent().expect("parent")).expect("dir");
                    std::fs::write(file, content).expect("file");
                }
            } else {
                repository(turn.path(), &found);
            }
            if nested == Web::Saved {
                repository(&web, &[]);
            }
            // Inside it, one in a folder no save sends a file of, as a package installed from git
            // can be, and one that it ignores.
            for inner in ["node_modules/dep", "private"] {
                git_in(&web.join(inner), &["init", "-q", "-b", "main"]);
            }
            let copied = Command::new("cp")
                .args(["-Rp", "."])
                .arg(space.path())
                .current_dir(turn.path())
                .status();
            assert!(copied.expect("cp").success());

            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            if nested == Web::MadeByTheTurn {
                git_in(&web, &["init", "-q", "-b", "main"]);
            }
            for repository in [web.as_path(), turn.path()] {
                git_in(repository, &["add", "-A"]);
                let commit = ["commit", "-q", "--allow-empty", "-m", "By the turn"];
                git_in(repository, &commit);
            }
            let committed = folder.changes(&started).await.expect("changes").files;
            assert!(committed.is_empty(), "{nested:?}: {committed:?}");

            std::fs::write(web.join("page.tsx"), "the turn's\n").expect("turn");
            std::fs::write(web.join("new.ts"), "new\n").expect("turn");
            std::fs::remove_file(web.join("old.ts")).expect("turn");
            std::fs::write(web.join("node_modules/dep/i.js"), "installed\n").expect("turn");
            std::fs::write(web.join("private/key.ts"), "the turn's\n").expect("turn");
            let changes = folder.changes(&started).await.expect("changes");
            assert_eq!(
                paths(&changes.files),
                [
                    ("web/new.ts", "created"),
                    ("web/old.ts", "deleted"),
                    ("web/page.tsx", "changed"),
                ]
                .map(|(path, kind)| (path.to_string(), kind.to_string())),
                "{nested:?}"
            );
            let plan = plan_merge(
                &folder,
                space.path(),
                &changes.files,
                &changes.found,
                "Claude Code",
            )
            .await
            .expect("a plan");
            assert_eq!(
                plan.writes,
                [("web/new.ts", "new\n"), ("web/page.tsx", "the turn's\n")]
                    .map(|(path, bytes)| (path.to_string(), bytes.as_bytes().to_vec())),
                "{nested:?}"
            );
            assert_eq!(plan.deletes, ["web/old.ts"], "{nested:?}");
            assert!(plan.kept.is_empty(), "{nested:?}: {:?}", plan.kept);

            let (brought, waits) = folder
                .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                .await;
            let brought = brought.expect("the space's folder was free");
            assert_eq!(waits, 0, "{nested:?}: {brought:?}");
            assert!(
                brought.changed_meanwhile.is_empty(),
                "{nested:?}: {brought:?}"
            );
            let space_web = space.path().join("web");
            assert_eq!(
                ["node_modules/dep/i.js", "private/key.ts", "page.tsx"]
                    .map(|path| read(space_web.join(path))),
                ["installed\n", "the turn's\n", "found\n"].map(|content| Some(content.to_string())),
                "{nested:?}: the save brings the page"
            );
            let commit = git_in(&space_web, &["log", "-1", "--format=%s"]);
            assert_eq!(commit, "By the turn\n", "{nested:?}");
            drop(folder);
            assert!(gone(turn.path()));
        }
    }

    /// A change of the turn's that git does not tell is sent all the same, with the bytes the turn
    /// left: one of line endings alone in a file `.gitattributes` calls text, one that a filter takes
    /// out, and one of a file the index says not to look at, its removal too, or not to be checked out.
    /// Such a file that was not there when the turn began is new, with git's own bytes too, and one
    /// that cannot be read is kept aside. A new time alone is no change. What the turn found is what
    /// the space's folder still holds, whatever git stores of it, so a save takes each of them, and so
    /// does a put. A save takes the files the turn stopped ignoring too, changed or not.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_change_that_git_does_not_tell_is_sent_all_the_same() {
        use std::os::unix::fs::PermissionsExt;
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let found = [
            (".gitattributes", "*.md text\n*.nb filter=strip\n"),
            (".gitignore", "*.local\n"),
            ("apart.txt", "found\n"),
            ("edited.md", "one\r\ntwo\r\n"),
            ("ends.md", "one\r\ntwo\r\n"),
            ("flagged-gone.txt", "found\n"),
            ("flagged-made.txt", "found\n"),
            ("flagged-shut.txt", "found\n"),
            ("flagged.txt", "found\n"),
            ("notes.local", "found\n"),
            ("other.local", "found\n"),
            ("run.nb", "code\noutput 1\n"),
            ("touched.md", "one\r\ntwo\r\n"),
        ];
        git_in(turn.path(), &["init", "-q", "-b", "main"]);
        for (setting, value) in [("clean", "sed -e /output/d"), ("smudge", "cat")] {
            let setting = format!("filter.strip.{setting}");
            git_in(turn.path(), &["config", &setting, value]);
        }
        repository(turn.path(), &found);
        let absent = ["apart.txt", "flagged-made.txt", "flagged-shut.txt"];
        for (flag, flagged) in [
            ("--skip-worktree", "apart.txt"),
            ("--assume-unchanged", "flagged-gone.txt"),
            ("--assume-unchanged", "flagged-made.txt"),
            ("--assume-unchanged", "flagged-shut.txt"),
            ("--assume-unchanged", "flagged.txt"),
        ] {
            git_in(turn.path(), &["update-index", flag, flagged]);
        }
        for (path, content) in found {
            std::fs::write(space.path().join(path), content).expect("space");
        }
        same_times(turn.path(), space.path(), &found.map(|(path, _)| path));
        for path in absent {
            for root in [turn.path(), space.path()] {
                std::fs::remove_file(root.join(path)).expect("not there");
            }
        }
        let folder = turn_folder_of(space.path(), turn.path());
        let started = folder.begin().await.expect("began");

        let left = [
            (".gitignore", "\n"),
            ("apart.txt", "found\n"),
            ("edited.md", "one\r\ntwo\r\nthree\r\n"),
            ("ends.md", "one\ntwo\n"),
            ("flagged-made.txt", "the turn's\n"),
            ("flagged.txt", "the turn's\n"),
            ("notes.local", "the turn's\n"),
            ("other.local", "found\n"),
            ("run.nb", "code\noutput 2\n"),
        ];
        let touched = ("touched.md", "one\r\ntwo\r\n");
        for (path, content) in left.iter().chain(&[touched]) {
            std::fs::write(turn.path().join(path), content).expect("turn");
        }
        std::fs::remove_file(turn.path().join("flagged-gone.txt")).expect("turn");
        let shut = turn.path().join("flagged-shut.txt");
        std::fs::write(&shut, "the turn's\n").expect("turn");
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o000)).expect("mode");
        let mut kept = vec!["flagged-shut.txt"];
        // The root user reads it all the same.
        if std::fs::read(&shut).is_ok() {
            std::fs::remove_file(&shut).expect("turn");
            kept.clear();
        }
        let changes = folder.changes(&started).await.expect("changes");
        let plan = plan_merge(
            &folder,
            space.path(),
            &changes.files,
            &changes.found,
            "alpha",
        )
        .await
        .expect("plan");
        let writes: Vec<(&str, &str)> = plan
            .writes
            .iter()
            .map(|(path, bytes)| (path.as_str(), std::str::from_utf8(bytes).expect("text")))
            .collect();
        assert_eq!(writes, left);
        assert_eq!(plan.deletes, ["flagged-gone.txt"]);
        assert_eq!(plan.kept, kept);
        let sent = left.len() + plan.deletes.len() + kept.len();
        assert_eq!(changes.files.len(), sent, "{:?}", changes.files);
        for path in ["apart.txt", "flagged-made.txt"] {
            let created = (path.to_string(), "created".to_string());
            assert!(paths(&changes.files).contains(&created), "{path}");
        }

        let (files, expected) = unsaved_changes(turn.path(), &changes.files, &changes.found);
        let put = put_into(space.path().to_path_buf(), Arc::default());
        assert_eq!(put(files, expected).await, Some(Vec::new()));
        folder.done();
    }

    /// A file whose name git spells otherwise than the folder, its accents composed, was there when
    /// the turn began all the same: where the space's folder removed it meanwhile, the turn's version
    /// is kept aside, not taken for a new file.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_file_whose_name_git_spells_otherwise_is_not_new() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let on_the_disk = "re\u{301}sume\u{301}.md";
        repository(turn.path(), &[(on_the_disk, "found\n")]);
        let folder = turn_folder_of(space.path(), turn.path());
        let started = folder.begin().await.expect("began");
        assert!(started.walk.contains_key(on_the_disk));
        std::fs::write(turn.path().join(on_the_disk), "the turn's\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let plan = plan_merge(
            &folder,
            space.path(),
            &changes.files,
            &changes.found,
            "alpha",
        )
        .await
        .expect("plan");
        assert_eq!(plan.kept, ["r\u{e9}sum\u{e9}.md"]);
        assert!(plan.writes.is_empty(), "{:?}", plan.writes);
        folder.done();
    }

    /// A file git cannot read at the turn's end, here one in another encoding than its
    /// `.gitattributes` names, keeps no change of the turn's in its folder: no save takes them, and
    /// all of them go into the space's folder with the rest. Where the space changed a file too that a
    /// save would send, the turn's version goes beside it. A start that finds such a folder does the
    /// same.
    #[tokio::test]
    async fn what_git_cannot_read_sends_all_the_turns_changes_with_the_rest() {
        for recovered in [false, true] {
            let turn = tempfile::tempdir().expect("turn");
            let space = tempfile::tempdir().expect("space");
            let found = [
                (".gitattributes", "*.u16 working-tree-encoding=UTF-16\n"),
                ("both.md", "found\n"),
                ("dist/app.js", "found\n"),
                ("gone.md", "found\n"),
                ("one.md", "found\n"),
            ];
            repository(turn.path(), &found);
            std::fs::create_dir(space.path().join("dist")).expect("space");
            for (path, content) in found {
                std::fs::write(space.path().join(path), content).expect("space");
            }
            same_times(turn.path(), space.path(), &found.map(|(path, _)| path));
            let folder = turn_folder_of(space.path(), turn.path());
            let started = folder.begin().await.expect("began");
            for path in ["both.md", "dist/app.js", "new.u16", "one.md"] {
                std::fs::write(turn.path().join(path), "the turn's\n").expect("turn");
            }
            std::fs::remove_file(turn.path().join("gone.md")).expect("turn");
            for path in ["both.md", "dist/app.js"] {
                std::fs::write(space.path().join(path), "the space's\n").expect("space");
            }

            if recovered {
                drop(folder);
                let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
                recover(
                    Leftover {
                        folder: turn.path().to_path_buf(),
                        record: record_of(turn.path()),
                    },
                    space.path(),
                    ROOMY,
                    put_into(space.path().to_path_buf(), given.clone()),
                    keep_all,
                    async {},
                )
                .await;
                assert!(given.lock().is_empty(), "{:?}", given.lock());
            } else {
                let changes = folder.changes(&started).await.expect("changes");
                assert!(changes.unread && changes.files.is_empty(), "{changes:?}");
                let (brought, waits) = folder
                    .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                    .await;
                assert_eq!(waits, 0, "{brought:?}");
                drop(folder);
            }
            assert!(gone(turn.path()), "recovered: {recovered}");
            let versions = [
                ("both (Claude Code's version).md", Some("the turn's\n")),
                ("both.md", Some("the space's\n")),
                ("dist/app (Claude Code's version).js", None),
                ("dist/app.js", Some("the space's\n")),
                ("gone.md", None),
                ("new.u16", Some("the turn's\n")),
                ("one.md", Some("the turn's\n")),
            ];
            for (path, version) in versions {
                let held = read(space.path().join(path));
                assert_eq!(held.as_deref(), version, "{path}, recovered: {recovered}");
            }
        }
    }

    /// A file the turn made that its owner cannot read stops git too, and waits in the turn's folder
    /// alone: what else the turn changed is in the space's folder by then.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_its_owner_cannot_read_waits_alone() {
        use std::os::unix::fs::PermissionsExt;
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[("notes.md", "found\n")]);
        std::fs::write(space.path().join("notes.md"), "found\n").expect("space");
        same_times(turn.path(), space.path(), &["notes.md"]);
        let folder = turn_folder_of(space.path(), turn.path());
        let started = folder.begin().await.expect("began");
        let closed = turn.path().join("closed.md");
        for path in [&closed, &turn.path().join("notes.md")] {
            std::fs::write(path, "the turn's\n").expect("turn");
        }
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).expect("mode");
        // The root user reads it all the same.
        if std::fs::read(&closed).is_err() {
            let changes = folder.changes(&started).await.expect("changes");
            assert!(changes.unread && changes.files.is_empty(), "{changes:?}");
            let (brought, waits) = folder
                .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
                .await;
            assert_eq!(waits, 1, "{brought:?}");
            assert_eq!(rest_left_in(turn.path()), ["closed.md"]);
            let notes = read(space.path().join("notes.md"));
            assert_eq!(notes.as_deref(), Some("the turn's\n"));
        }
        folder.done();
    }

    /// A turn begins in a space that ignores `.instafy/`, or a folder with a repository in it, as the
    /// worktrees that Claude Code makes in `.claude/worktrees` are, though git refuses a path in an
    /// ignored folder. What it changed elsewhere is sent, also next to a worktree whose name reads as
    /// a pattern. What is in a repository or a worktree comes in with the rest, and so does a file the
    /// turn made of one, which the space's folder has no place for until what was in it goes. A start
    /// that finds such a folder, which a process left when it stopped, reads what is sent too.
    #[tokio::test]
    async fn what_a_space_ignores_stops_no_turn() {
        let turn = tempfile::tempdir().expect("turn");
        repository(
            turn.path(),
            &[
                (".gitignore", ".claude/\n.instafy/\ndeep/\n"),
                ("a.md", "found\n"),
                ("ab/a.md", "found\n"),
            ],
        );
        for worktree in [".claude/worktrees/one", "a[bc]", "gone"] {
            git_in(
                turn.path(),
                &["worktree", "add", "-q", "--detach", worktree],
            );
        }
        for folder in ["deep/lib", ".instafy/pages"] {
            std::fs::create_dir_all(turn.path().join(folder)).expect("a folder");
        }
        git_in(&turn.path().join("deep/lib"), &["init", "-q", "-b", "main"]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::remove_dir_all(turn.path().join("gone")).expect("turn");
        let of_the_rest = [
            ".claude/worktrees/one/a.md",
            "a[bc]/a.md",
            "deep/lib/a.md",
            "gone",
        ];
        let sent = ["a.md", "ab/a.md"];
        for path in of_the_rest.iter().chain(&sent) {
            std::fs::write(turn.path().join(path), "the turn's\n").expect("turn");
        }
        let changes = folder.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            sent.map(|path| (path.to_string(), "changed".to_string()))
        );
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .filter(|change| change.left.is_some())
            .map(|change| change.path.as_str())
            .collect();
        assert_eq!(rest, of_the_rest);
        drop(folder);
        let space = tempfile::tempdir().expect("space");
        let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
        recover(
            Leftover {
                folder: turn.path().to_path_buf(),
                record: record_of(turn.path()),
            },
            space.path(),
            ROOMY,
            put_into(space.path().to_path_buf(), given.clone()),
            keep_all,
            async {},
        )
        .await;
        assert_eq!(*given.lock(), sent);
    }

    /// The person's own git settings change nothing in a turn's save, as they change nothing in the
    /// origin's: line endings to convert, or to refuse, Git LFS, which never runs, a filter of their
    /// own with no program to run, a checkout of some folders only, and an index split in two, which
    /// git reads as empty beside its settings for many files. The repository's own config has them
    /// here, which git reads as it reads theirs, but for `core.autocrlf`: that one is in the
    /// person's home config, which the runtime's git goes by for line endings.
    #[tokio::test]
    async fn the_persons_git_settings_change_nothing_in_a_save() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let files = [
            (
                ".gitattributes",
                "*.psd filter=lfs diff=lfs merge=lfs -text\ntext*.md text\n",
            ),
            ("crlf.md", "one\r\ntwo\r\n"),
            ("lf.md", "one\ntwo\n"),
            ("text.md", "one\ntwo\n"),
        ];
        repository(turn.path(), &files);
        for (path, content) in files {
            std::fs::write(space.path().join(path), content).expect("space");
        }
        let person = tempfile::tempdir().expect("the person's");
        let attributes = person.path().join("attributes");
        std::fs::write(&attributes, "*.md filter=own\n").expect("the person's");
        let lfs_ran = person.path().join("lfs-ran");
        let lfs = format!("touch '{}'", lfs_ran.display());
        let checked_out = turn.path().join(".git/info/sparse-checkout");
        std::fs::write(checked_out, "/*\n!/*/\n").expect("the repository's");
        let home_config = person.path().join(".gitconfig");
        std::fs::write(home_config, "[core]\n\tautocrlf = true\n").expect("the person's");
        crate::git_env::test_support::name_home_for(turn.path(), person.path());
        for (setting, value) in [
            ("core.attributesFile", attributes.to_str().expect("a path")),
            ("core.eol", "crlf"),
            ("core.safecrlf", "true"),
            ("core.sparseCheckout", "true"),
            ("core.sparseCheckoutCone", "true"),
            ("core.splitIndex", "true"),
            ("feature.manyFiles", "true"),
            ("filter.own.clean", "no-such-program"),
            ("filter.own.required", "true"),
            ("filter.lfs.clean", "no-such-program clean"),
            ("filter.lfs.smudge", "no-such-program smudge"),
            ("filter.lfs.process", lfs.as_str()),
            ("filter.lfs.required", "true"),
        ] {
            git_in(turn.path(), &["config", setting, value]);
        }
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        let left = [
            ("apart/new.md", "new\n"),
            ("crlf.md", "one\r\ntwo\r\nthree\r\n"),
            ("lf.md", "one\ntwo\nthree\n"),
            ("new.psd", "a picture\n"),
            ("text-new.md", "one\r\ntwo\r\n"),
            ("text.md", "one\ntwo\nthree\n"),
        ];
        std::fs::create_dir(turn.path().join("apart")).expect("turn");
        for (path, content) in left {
            std::fs::write(turn.path().join(path), content).expect("turn");
        }
        let changes = folder.changes(&started).await.expect("changes");
        let plan = plan_merge(
            &folder,
            space.path(),
            &changes.files,
            &changes.found,
            "alpha",
        )
        .await
        .expect("plan");
        let writes: Vec<(&str, &str)> = plan
            .writes
            .iter()
            .map(|(path, bytes)| (path.as_str(), std::str::from_utf8(bytes).expect("text")))
            .collect();
        assert_eq!(writes, left);
        assert!(plan.kept.is_empty(), "{:?}", plan.kept);
        assert!(!lfs_ran.exists(), "Git LFS ran");
        folder.done();
    }

    /// A space whose repository tracks a submodule that holds a repository of its own, as a recursive
    /// clone leaves it: a turn begins there, though git refuses to leave out a path inside a submodule,
    /// and what it changed in either is the walk's to bring in. The files of a nested repository beside
    /// the submodule are sent as any other.
    #[tokio::test]
    async fn a_repository_inside_a_submodule_keeps_no_turn_from_beginning() {
        for checked_out in [true, false] {
            let turn = tempfile::tempdir().expect("turn");
            let submodule = turn.path().join("vendor/lib");
            std::fs::create_dir_all(&submodule).expect("a folder");
            repository(&submodule, &[("lib.txt", "found\n")]);
            // Its `git add -A` takes the folder as a submodule.
            repository(turn.path(), &[("README.md", "found\n")]);
            let inner = submodule.join("deps/inner");
            std::fs::create_dir_all(&inner).expect("a folder");
            repository(&inner, &[("inner.txt", "found\n")]);
            // And as a clone leaves it when the submodule is not checked out, but for what is in it.
            if !checked_out {
                std::fs::remove_dir_all(submodule.join(".git")).expect("no repository");
            }
            let web = turn.path().join("web");
            std::fs::create_dir(&web).expect("a folder");
            git_in(&web, &["init", "-q", "-b", "main"]);
            std::fs::write(web.join("page.tsx"), "found\n").expect("file");
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            for file in [
                "README.md",
                "vendor/lib/lib.txt",
                "vendor/lib/deps/inner/inner.txt",
                "web/page.tsx",
            ] {
                std::fs::write(turn.path().join(file), "the turn's\n").expect("turn");
            }
            let changes = folder.changes(&started).await.expect("changes");
            let sent: Vec<&str> = changes
                .files
                .iter()
                .map(|file| file.workspace_path.as_str())
                .collect();
            assert_eq!(
                sent,
                ["README.md", "web/page.tsx"],
                "checked out: {checked_out}"
            );
            let rest: Vec<&str> = changes
                .rest
                .iter()
                .map(|change| change.path.as_str())
                .collect();
            assert_eq!(
                rest,
                ["vendor/lib/deps/inner/inner.txt", "vendor/lib/lib.txt"],
                "checked out: {checked_out}"
            );
            // A start that finds the folder left by a stopped process puts the same two files.
            drop(folder);
            let space = tempfile::tempdir().expect("space");
            let given = Arc::new(parking_lot::Mutex::new(Vec::new()));
            recover(
                Leftover {
                    folder: turn.path().to_path_buf(),
                    record: record_of(turn.path()),
                },
                space.path(),
                ROOMY,
                put_into(space.path().to_path_buf(), given.clone()),
                keep_all,
                async {},
            )
            .await;
            assert_eq!(
                *given.lock(),
                ["README.md", "web/page.tsx"],
                "checked out: {checked_out}"
            );
        }
    }

    /// An edit of the same size, made in the very second the repository's index was written, is the
    /// turn's all the same: the index that a snapshot reads is a copy that keeps the index's time,
    /// by which git knows to read such a file again. Also of an index that nobody may write.
    #[tokio::test]
    async fn an_edit_in_the_second_the_index_was_written_is_seen() {
        let turn = tempfile::tempdir().expect("turn");
        repository(turn.path(), &[("small.md", "found\n")]);
        // As in a clone: git tells files apart by size and modification time alone.
        for (key, value) in [("core.checkStat", "minimal"), ("core.trustctime", "false")] {
            git_in(turn.path(), &["config", key, value]);
        }
        let in_that_second = |path: &str| {
            let second = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
            std::fs::File::options()
                .write(true)
                .open(turn.path().join(path))
                .and_then(|file| file.set_modified(second))
                .expect("set")
        };
        in_that_second("small.md");
        git_in(turn.path(), &["update-index", "--refresh"]);
        in_that_second(".git/index");
        let index = turn.path().join(".git/index");
        let mut closed = std::fs::metadata(&index).expect("the index").permissions();
        closed.set_readonly(true);
        std::fs::set_permissions(&index, closed).expect("closed");
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join("small.md"), "other\n").expect("turn");
        in_that_second("small.md");
        let changes = folder.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            [("small.md".to_string(), "changed".to_string())]
        );
        folder.done();
    }

    /// A file the turn moves into a repository it makes is sent from both places, one that is in a
    /// repository inside another is sent too, and so is one of a repository the turn made where the
    /// space tracks a file.
    #[tokio::test]
    async fn a_move_into_a_new_nested_repository_is_sent_whole() {
        let turn = tempfile::tempdir().expect("turn");
        repository(
            turn.path(),
            &[("src/app.ts", "found\n"), ("tool", "a file\n")],
        );
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        for made in ["web", "web/deps/inner", "tool"] {
            let made = turn.path().join(made);
            let _ = std::fs::remove_file(&made);
            std::fs::create_dir_all(&made).expect("a folder");
            git_in(&made, &["init", "-q", "-b", "main"]);
        }
        std::fs::rename(
            turn.path().join("src/app.ts"),
            turn.path().join("web/app.ts"),
        )
        .expect("turn");
        for path in ["web/deps/inner/lib.ts", "tool/run.sh"] {
            std::fs::write(turn.path().join(path), "new\n").expect("turn");
        }
        let changes = folder.changes(&started).await.expect("changes");
        assert_eq!(
            paths(&changes.files),
            [
                ("src/app.ts", "deleted"),
                ("tool", "deleted"),
                ("tool/run.sh", "created"),
                ("web/app.ts", "created"),
                ("web/deps/inner/lib.ts", "created"),
            ]
            .map(|(path, kind)| (path.to_string(), kind.to_string()))
        );
        folder.done();
    }

    /// Where git cannot read a nested repository, the turn begins all the same, and what it changed
    /// elsewhere is sent. The files of all of them go with the rest then, to the turn's end, those the
    /// space's own repository tracks too: a file that git can read again by then makes no new file of
    /// the others. So it does where the turn ran `git add web` itself, of a repository with another one
    /// inside.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_nested_repository_git_cannot_read_stops_no_turn() {
        use std::os::unix::fs::PermissionsExt;
        for from_the_start in [true, false] {
            let turn = tempfile::tempdir().expect("turn");
            repository(
                turn.path(),
                &[("a.md", "found\n"), ("lib/saved.ts", "found\n")],
            );
            git_in(&turn.path().join("lib"), &["init", "-q", "-b", "main"]);
            let web = turn.path().join("web");
            std::fs::create_dir(&web).expect("a folder");
            git_in(&web, &["init", "-q", "-b", "main"]);
            git_in(&web, &["commit", "-q", "--allow-empty", "-m", "first"]);
            git_in(&web, &["worktree", "add", "-q", "--detach", "inner"]);
            for file in ["page.tsx", "key.txt", "inner/a.ts"] {
                std::fs::write(web.join(file), "found\n").expect("file");
            }
            let readable = |readable: bool| {
                let mode = std::fs::Permissions::from_mode(if readable { 0o644 } else { 0o000 });
                std::fs::set_permissions(web.join("key.txt"), mode).expect("mode");
            };
            readable(!from_the_start);
            let folder = turn_folder_at(turn.path());
            let started = folder.begin().await.expect("began");
            git_in(turn.path(), &["add", "web"]);
            readable(from_the_start);
            for path in ["a.md", "lib/saved.ts", "web/page.tsx", "web/inner/a.ts"] {
                std::fs::write(turn.path().join(path), "the turn's\n").expect("turn");
            }
            let changes = folder.changes(&started).await.expect("changes");
            assert_eq!(
                paths(&changes.files),
                [("a.md".to_string(), "changed".to_string())],
                "{from_the_start}"
            );
            let rest: Vec<&str> = changes
                .rest
                .iter()
                .map(|change| change.path.as_str())
                .collect();
            assert_eq!(
                rest,
                ["lib/saved.ts", "web/inner/a.ts", "web/page.tsx"],
                "{from_the_start}"
            );
            folder.done();
        }
    }

    /// Git reads no file of a folder that no save sends a file of, however deep it is, and the walk
    /// brings in what the turn changed there, a file the repository tracks among it. A name that only
    /// looks like one of them, and a file of that name, are read and sent as any other. What git does
    /// store goes into one pack.
    #[tokio::test]
    async fn a_snapshot_reads_no_folder_that_no_save_sends() {
        let folder = tempfile::tempdir().expect("folder");
        let root = folder.path();
        repository(
            root,
            &[("src/app.ts", "found\n"), ("build/logo.svg", "found\n")],
        );
        let content = |path: &str| format!("the content of {path}\n");
        let unsent = [
            "dist/app.js",
            "node_modules/left-pad/index.js",
            "sites/shop/node_modules/react/index.js",
        ];
        let sent = ["bin/target", "distribution/notes.md"];
        for path in unsent.iter().chain(&sent) {
            let file = root.join(path);
            std::fs::create_dir_all(file.parent().expect("parent")).expect("dir");
            std::fs::write(file, content(path)).expect("write");
        }
        let stored = |path: &str| {
            let oid = origin_http_server::workspace_git::blob_oid(content(path).as_bytes());
            let asked = crate::git_env::git_command()
                .args(["cat-file", "-e", &oid])
                .current_dir(root)
                .output()
                .expect("git");
            asked.status.success()
        };

        let turn = turn_folder_at(root);
        let started = turn.begin().await.expect("began");
        for path in ["src/app.ts", "build/logo.svg", "distribution/notes.md"] {
            std::fs::write(root.join(path), "the turn's, longer\n").expect("turn");
        }
        for path in ["node_modules/left-pad/index.js", "dist/new.js"] {
            std::fs::write(root.join(path), "the turn's, longer\n").expect("turn");
        }
        let changes = turn.changes(&started).await.expect("changes");
        assert!(sent.iter().all(|path| stored(path)), "read and stored");
        assert!(!unsent.iter().any(|path| stored(path)), "not even read");
        let pack = std::fs::read_dir(root.join(".git/objects/pack")).expect("packs");
        assert!(pack.count() > 0, "an object file for each takes longer");
        assert_eq!(
            paths(&changes.files),
            vec![
                ("distribution/notes.md".to_string(), "changed".to_string()),
                ("src/app.ts".to_string(), "changed".to_string()),
            ]
        );
        let rest: Vec<&str> = changes
            .rest
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        assert_eq!(
            rest,
            [
                "build/logo.svg",
                "dist/new.js",
                "node_modules/left-pad/index.js"
            ]
        );
        turn.done();
    }

    /// A folder that holds a nested repository, which the turn made a link: the turn's other changes
    /// are read all the same, though git refuses to leave out a path under a link.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_made_of_a_nested_repositorys_folder_strands_no_change() {
        let turn = tempfile::tempdir().expect("turn");
        let elsewhere = tempfile::tempdir().expect("elsewhere");
        repository(turn.path(), &[("README.md", "found\n")]);
        let nested = turn.path().join("packages/app");
        std::fs::create_dir_all(&nested).expect("a folder");
        repository(&nested, &[("page.tsx", "found\n")]);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::remove_dir_all(turn.path().join("packages")).expect("turn");
        std::os::unix::fs::symlink(elsewhere.path(), turn.path().join("packages")).expect("a link");
        std::fs::write(turn.path().join("README.md"), "the turn's\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let sent: Vec<&str> = changes
            .files
            .iter()
            .map(|file| file.workspace_path.as_str())
            .collect();
        assert_eq!(sent, ["README.md"]);
        folder.done();
    }

    /// A file that was there when the turn began and that the turn told git to ignore is one of the
    /// rest: git lists it as removed, but no save sends it, and a change the turn made to it too
    /// goes in unsaved.
    #[tokio::test]
    async fn a_file_the_turn_told_git_to_ignore_goes_with_the_rest() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        repository(turn.path(), &[(".gitignore", "dist/\n")]);
        // Git on a Mac writes the last one's accent as one character, the disk as two.
        let ignored = ["edited.local", "untouched.local", "cafe\u{301}.local"];
        for root in [turn.path(), space.path()] {
            for path in ignored {
                std::fs::write(root.join(path), "found\n").expect("file");
            }
        }
        same_times(turn.path(), space.path(), &ignored);
        let folder = turn_folder_at(turn.path());
        let started = folder.begin().await.expect("began");
        std::fs::write(turn.path().join(".gitignore"), "dist/\n*.local\n").expect("turn");
        std::fs::write(turn.path().join("edited.local"), "the turn's\n").expect("turn");
        let changes = folder.changes(&started).await.expect("changes");
        let sent: Vec<&str> = changes
            .files
            .iter()
            .map(|file| file.workspace_path.as_str())
            .collect();
        assert_eq!(sent, [".gitignore"]);
        let (brought, waits) = folder
            .bring_in_rest(&started, space.path(), &changes.rest, &[], async {})
            .await;
        assert_eq!(waits, 0, "{brought:?}");
        assert_eq!(
            ignored.map(|path| read(space.path().join(path))),
            ["the turn's\n", "found\n", "found\n"].map(|content| Some(content.to_string())),
            "{brought:?}"
        );
        drop(folder);
        assert!(gone(turn.path()));
    }

    /// A file the turn moved to a place that does not fit one save waits with its removal from the
    /// old one, so no save takes it away without its new place. Any other removal goes: one of a
    /// file that had the same name and size, or another name alone, and one of a file the turn
    /// edited after it moved it.
    #[test]
    fn a_move_that_does_not_fit_one_save_waits_whole() {
        let turn = tempfile::tempdir().expect("turn");
        let at = |path: &str| turn.path().join(path);
        for folder in ["blog", "data", "shop"] {
            std::fs::create_dir(at(folder)).expect("folder");
        }
        let found = [
            ("blog/index.js", 1),
            ("shop/index.js", 2),
            ("shop/main.js", 2),
        ];
        for (path, seconds) in found {
            std::fs::write(at(path), noise(1 << 16)).expect("file");
            let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds);
            std::fs::File::options()
                .write(true)
                .open(at(path))
                .and_then(|file| file.set_modified(time))
                .expect("set");
        }
        let started = started_with(turn.path());
        std::fs::rename(at("shop/index.js"), at("data/index.js")).expect("turn");
        for path in ["blog/index.js", "shop/main.js"] {
            std::fs::remove_file(at(path)).expect("turn");
        }
        let small = ApplyLimits {
            archive_bytes: 1 << 15,
            ..ROOMY
        };
        // The paths that do not go with the save, the others being still in its files.
        let left_out = |limits| {
            let mut files = found
                .map(|(path, _)| changed_file(path.to_string(), FileChangeKind::Deleted))
                .to_vec();
            files.push(changed_file(
                "data/index.js".to_string(),
                FileChangeKind::Created,
            ));
            let taken = past_room(turn.path(), &mut files, &started, limits);
            assert_eq!(files.len() + taken.len(), found.len() + 1);
            taken
        };
        assert_eq!(left_out(small), ["data/index.js", "shop/index.js"]);
        assert!(left_out(ROOMY).is_empty());
        std::fs::write(at("data/index.js"), noise(1 << 17)).expect("turn");
        assert_eq!(left_out(small), ["data/index.js"]);
    }

    /// A merge never sends a Claude key that the space's version holds by now: the space keeps its
    /// file, and the turn's version is kept.
    #[tokio::test]
    async fn a_merge_sends_no_claude_key_of_the_spaces_version() {
        let turn_dir = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let shared = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
        repository(turn_dir.path(), &[("setup.md", shared)]);
        let turn = turn_folder_at(turn_dir.path());
        let started = turn.begin().await.expect("began");
        std::fs::write(
            turn_dir.path().join("setup.md"),
            shared.replace("two\n", "TWO, by the turn\n"),
        )
        .expect("turn");
        std::fs::write(
            space.path().join("setup.md"),
            shared.replace("six\n", "six\nsk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV\n"),
        )
        .expect("space");
        let changes = turn.changes(&started).await.expect("changes");
        let plan = plan_merge(&turn, space.path(), &changes.files, &changes.found, "alpha")
            .await
            .expect("a plan");
        assert_eq!(plan.kept, ["setup.md"]);
        assert!(plan.writes.is_empty() && plan.merged.is_empty());
        turn.done();
    }

    /// A copy on its way into the space's folder has a name beside its own that no save and no put
    /// sends, so one that a process left there when it stopped is never published.
    #[test]
    fn a_copy_on_its_way_in_has_a_name_nothing_publishes() {
        let staged = staged_beside(Path::new("docs/notes.md"));
        assert_eq!(staged.parent(), Some(Path::new("docs")));
        let staged = staged.to_str().expect("utf8");
        assert!(
            origin_http_server::publish_policy::is_unpublishable(staged),
            "{staged}"
        );
    }

    /// A turn that ends before Claude Code starts in its folder, at a Stop or a refused probe, had
    /// nothing of its own there: the folder and its record go, and its name is free for the next
    /// turn, however many such turns there are.
    #[tokio::test]
    async fn a_turn_folder_where_claude_code_never_started_goes_with_its_name() {
        let root = tempfile::tempdir().expect("root");
        for _ in 0..=MAX_NAMES {
            let path = take_a_name(root.path(), "agent");
            assert_eq!(path, root.path().join("agent"), "the name is free again");
            std::fs::create_dir_all(&path).expect("folder");
            repository(&path, &[("README.md", "one\n")]);
            let folder = TurnFolder::at(&path);
            folder.begin().await.expect("began");
            assert!(record_of(&path).exists());
            drop(folder);
            for _ in 0..250 {
                if !IN_USE.lock().contains(&path) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            assert!(!IN_USE.lock().contains(&path), "its name is free");
            assert!(!path.exists() && !record_of(&path).exists());
        }
    }

    /// Once Claude Code started in a turn folder, one whose changes never reached the space's
    /// folder leaves the folder, its record and its name for the next start (`recover`).
    #[tokio::test]
    async fn a_turn_folder_where_claude_code_started_stays_with_its_record_and_name() {
        let root = tempfile::tempdir().expect("root");
        let path = take_a_name(root.path(), "agent");
        std::fs::create_dir_all(&path).expect("folder");
        repository(&path, &[("README.md", "one\n")]);
        let folder = TurnFolder::at(&path);
        folder.begin().await.expect("began");
        folder.running();
        drop(folder);
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(path.exists() && record_of(&path).exists());
        assert!(IN_USE.lock().remove(&path), "its name stays taken");
    }

    /// Past `-9`, a turn folder's name takes a suffix of its own, so names that folders which stay
    /// hold never stop a turn.
    #[test]
    fn names_past_the_ninth_take_a_suffix_of_their_own() {
        let root = tempfile::tempdir().expect("root");
        let names: Vec<PathBuf> = (0..MAX_NAMES + 2)
            .map(|_| take_a_name(root.path(), "agent"))
            .collect();
        assert_eq!(names[0], root.path().join("agent"));
        assert_eq!(
            names[MAX_NAMES - 1],
            root.path().join(format!("agent-{MAX_NAMES}"))
        );
        for name in &names[MAX_NAMES..] {
            let name = name
                .file_name()
                .and_then(|name| name.to_str())
                .expect("a name");
            let suffix = name.strip_prefix("agent-").expect("the agent's name first");
            assert!(
                suffix.len() == 32 && suffix.chars().all(|c| c.is_ascii_hexdigit()),
                "{name}"
            );
        }
        assert_ne!(names[MAX_NAMES], names[MAX_NAMES + 1]);
        let mut in_use = IN_USE.lock();
        for name in &names {
            assert!(in_use.remove(name));
        }
    }

    /// A turn folder that cannot be removed keeps its name, so no later turn of that name finds it
    /// in the way of its clone, and so does one that cannot even be looked at, whose place the turn
    /// closed. The next start takes it up as a leftover.
    #[cfg(unix)]
    #[test]
    fn a_turn_folder_that_cannot_be_removed_keeps_its_name() {
        use std::os::unix::fs::PermissionsExt;
        for closed in [0o555, 0o000] {
            let root = tempfile::tempdir().expect("root");
            let place = root.path().join("place");
            std::fs::create_dir_all(&place).expect("place");
            let path = take_a_name(&place, "agent");
            std::fs::create_dir_all(path.join("sub")).expect("folder");
            std::fs::write(path.join("sub/file.txt"), "x").expect("file");
            // The place itself refuses the removal, and nothing makes it writable.
            let mode = |mode: u32| {
                std::fs::set_permissions(&place, std::fs::Permissions::from_mode(mode))
                    .expect("place")
            };
            mode(closed);
            let root_user = std::fs::write(place.join("probe"), "").is_ok();
            remove_and_free(&path);
            let taken = IN_USE.lock().remove(&path);
            mode(0o755);
            if root_user {
                return;
            }
            assert!(path.exists(), "{closed:o}: the folder could not be removed");
            assert!(taken, "{closed:o}: its name stayed taken");
        }
    }

    /// A volume mounted in a folder is seen, so the folder is not removed, which would empty it.
    /// Where the system does not name every volume, one may be mounted there, so it stays too.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_volume_mounted_in_a_folder_is_seen() {
        let folder = tempfile::tempdir().expect("folder");
        let volumes = mount_points(MOST_VOLUMES).expect("the volumes");
        assert!(!holds_a_mount(folder.path(), Some(&volumes)));
        // Every Mac mounts its data volume there.
        for holds in ["/System/Volumes", "/System/Volumes/Data"] {
            assert!(holds_a_mount(Path::new(holds), Some(&volumes)), "{holds}");
        }
        assert_eq!(mount_points(1), None, "a list as long as its room");
        assert!(holds_a_mount(folder.path(), None));
    }

    /// A turn folder that the turn made hard to remove, a read-only folder with a file in it and a
    /// folder no one may open, and on macOS a file locked in the Finder, is removed all the same,
    /// and its name is free.
    #[cfg(unix)]
    #[test]
    fn a_turn_folder_the_turn_made_read_only_is_removed() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().expect("root");
        let path = take_a_name(root.path(), "agent");
        std::fs::create_dir_all(path.join("vendor/pkg")).expect("folders");
        std::fs::write(path.join("vendor/pkg/mod.go"), "package pkg\n").expect("file");
        std::fs::create_dir_all(path.join("closed/inner")).expect("folders");
        for (folder, mode) in [("vendor/pkg", 0o555), ("vendor", 0o555), ("closed", 0o000)] {
            std::fs::set_permissions(path.join(folder), std::fs::Permissions::from_mode(mode))
                .expect("mode");
        }
        #[cfg(target_os = "macos")]
        {
            std::fs::write(path.join("locked.txt"), "x").expect("file");
            let locked = Command::new("chflags")
                .arg("uchg")
                .arg(path.join("locked.txt"))
                .status()
                .expect("chflags");
            assert!(locked.success());
        }
        remove_and_free(&path);
        assert!(!path.exists());
        assert!(!IN_USE.lock().contains(&path));
    }

    /// `chflags` with `flags` on `path`, as the Finder or a turn sets them.
    #[cfg(target_os = "macos")]
    fn chflags(flags: &str, path: &Path) {
        let set = Command::new("chflags")
            .arg(flags)
            .arg(path)
            .status()
            .expect("chflags");
        assert!(set.success(), "chflags {flags}");
    }

    /// The flags of `path` itself.
    #[cfg(target_os = "macos")]
    fn flags_of(path: &Path) -> u32 {
        use std::os::macos::fs::MetadataExt;
        std::fs::symlink_metadata(path).expect("flags").st_flags()
    }

    /// A file of the turn folder that is a hard link to a file outside it shares that file's
    /// flags: a lock set on the file outside after the link was made stays, so the folder cannot
    /// be removed, and it keeps its name until the next start.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_lock_shared_with_a_file_outside_the_turn_folder_stays_and_the_folder_keeps_its_name() {
        let root = tempfile::tempdir().expect("root");
        let place = root.path().join("place");
        std::fs::create_dir_all(&place).expect("place");
        let outside = root.path().join("Brochure.pdf");
        std::fs::write(&outside, "the person's own file").expect("file");
        let path = take_a_name(&place, "agent");
        std::fs::create_dir_all(path.join("assets")).expect("folder");
        std::fs::hard_link(&outside, path.join("assets/brochure.pdf")).expect("link");
        // The lock comes after the link: a locked file takes no new link.
        chflags("uchg", &outside);
        remove_and_free(&path);
        let locked = flags_of(&outside) & libc::UF_IMMUTABLE != 0;
        let stayed = path.exists();
        let taken = IN_USE.lock().remove(&path);
        chflags("nouchg", &outside);
        assert!(locked, "the file outside is still locked");
        assert!(stayed, "the folder could not be removed");
        assert!(taken, "its name stayed taken");
    }

    /// Of a file of the turn folder's own, only the Finder's lock and the append-only flag are
    /// cleared: its other flags, such as `hidden`, stay.
    #[cfg(target_os = "macos")]
    #[test]
    fn only_the_locks_of_a_file_of_its_own_are_cleared() {
        let root = tempfile::tempdir().expect("root");
        let folder = root.path().join("agent");
        std::fs::create_dir_all(folder.join("notes")).expect("folders");
        let file = folder.join("notes/todo.md");
        std::fs::write(&file, "- one\n").expect("file");
        chflags("uchg,uappnd,hidden", &file);
        make_removable(&folder);
        let flags = flags_of(&file);
        assert_eq!(flags, libc::UF_HIDDEN, "{flags:#x}");
    }

    /// A name that a folder had when it was listed, and that holds a link to a folder outside by
    /// the time it is opened, leaves the folder outside as it is, whether that one can be opened or
    /// not.
    #[cfg(unix)]
    #[test]
    fn a_link_swapped_in_for_a_listed_folder_is_not_followed() {
        use std::os::unix::fs::PermissionsExt;
        for closed in [0o555, 0o000] {
            let root = tempfile::tempdir().expect("root");
            let outside = root.path().join("outside");
            let folder = root.path().join("agent");
            std::fs::create_dir_all(folder.join("vendor")).expect("folder");
            std::fs::create_dir(&outside).expect("folder");
            std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(closed))
                .expect("mode");
            let parent = OwnedFd::from(std::fs::File::open(&folder).expect("the folder"));
            let listed = entry_at(&parent, c"vendor").expect("listed");
            std::fs::remove_dir(folder.join("vendor")).expect("removed");
            std::os::unix::fs::symlink(&outside, folder.join("vendor")).expect("link");
            open_up_folder(&parent, c"vendor", &listed, listed.st_dev);
            let mode = std::fs::metadata(&outside)
                .expect("outside")
                .permissions()
                .mode()
                & 0o7777;
            std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o755))
                .expect("mode");
            assert_eq!(mode, closed, "{mode:o}");
        }
    }

    /// A folder that no descriptor opens gets its owner's permission by its name only while that
    /// name still holds it: a file outside, whose hard link took the name since it was listed, keeps
    /// its mode.
    #[cfg(unix)]
    #[test]
    fn a_hard_link_swapped_in_for_a_closed_folder_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().expect("root");
        let outside = root.path().join("outside.txt");
        let folder = root.path().join("agent");
        let closed = folder.join("closed");
        std::fs::write(&outside, "x").expect("file");
        std::fs::create_dir_all(&closed).expect("folder");
        for (path, mode) in [(&outside, 0o444), (&closed, 0o000)] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("mode");
        }
        let mode = |path: &Path| {
            let metadata = std::fs::symlink_metadata(path).expect("there");
            metadata.permissions().mode() & 0o7777
        };
        let parent = OwnedFd::from(std::fs::File::open(&folder).expect("the folder"));
        let listed = entry_at(&parent, c"closed").expect("listed");
        let_its_owner_in(&parent, c"closed", &listed);
        assert_eq!(mode(&closed), 0o700, "the folder itself");
        std::fs::remove_dir(&closed).expect("removed");
        std::fs::hard_link(&outside, &closed).expect("hard link");
        let_its_owner_in(&parent, c"closed", &listed);
        assert_eq!(mode(&outside), 0o444, "a file outside");
    }

    /// A link in the turn folder to a folder outside it is never followed: that folder keeps its
    /// mode, as do the files in it.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_folder_outside_the_turn_folder_leaves_it_as_it_is() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().expect("root");
        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).expect("folder");
        std::fs::write(outside.join("keep.txt"), "x").expect("file");
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o555)).expect("mode");
        let folder = root.path().join("agent");
        std::fs::create_dir_all(&folder).expect("folder");
        std::os::unix::fs::symlink(&outside, folder.join("vendor")).expect("link");
        make_removable(&folder);
        let mode = std::fs::metadata(&outside)
            .expect("outside")
            .permissions()
            .mode()
            & 0o7777;
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o755)).expect("mode");
        assert_eq!(mode, 0o555, "{mode:o}");
    }

    /// One entry of the space's folder that this process cannot read fails a whole clone, so a
    /// turn that gets no folder of its own names it: a file it cannot open, or a folder it cannot
    /// list. Links are not followed.
    #[cfg(unix)]
    #[test]
    fn the_entry_a_clone_cannot_read_is_named() {
        use std::os::unix::fs::PermissionsExt;
        let space = tempfile::tempdir().expect("space");
        std::fs::create_dir_all(space.path().join("tests/fixtures")).expect("folders");
        let secret = space.path().join("tests/fixtures/secret.txt");
        std::fs::write(&secret, "x").expect("file");
        std::os::unix::fs::symlink("/nowhere", space.path().join("dangling")).expect("link");
        assert_eq!(unreadable_in(space.path()), None);
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o000)).expect("mode");
        if std::fs::File::open(&secret).is_ok() {
            // The root user opens it all the same.
            return;
        }
        assert_eq!(
            unreadable_in(space.path()).as_deref(),
            Some("tests/fixtures/secret.txt")
        );
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o644)).expect("mode");
        let closed = space.path().join("tests/closed");
        std::fs::create_dir(&closed).expect("folder");
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).expect("mode");
        let named = unreadable_in(space.path());
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).expect("mode");
        assert_eq!(named.as_deref(), Some("tests/closed"));
    }

    /// A folder that lists but cannot be searched, as `chmod -R 644` leaves every folder, is named
    /// itself: the file in it is readable, and the folder is what keeps it closed.
    #[cfg(unix)]
    #[test]
    fn a_folder_that_lists_but_cannot_be_searched_is_named_itself() {
        use std::os::unix::fs::PermissionsExt;
        let space = tempfile::tempdir().expect("space");
        let docs = space.path().join("docs");
        std::fs::create_dir_all(&docs).expect("folder");
        std::fs::write(docs.join("readme.txt"), "x").expect("file");
        std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o644)).expect("mode");
        let named = unreadable_in(space.path());
        // The root user searches it all the same.
        let root_user = std::fs::File::open(docs.join("readme.txt")).is_ok();
        std::fs::set_permissions(&docs, std::fs::Permissions::from_mode(0o755)).expect("mode");
        if root_user {
            return;
        }
        assert_eq!(named.as_deref(), Some("docs"));
    }

    /// On macOS a clone refused for an entry this process cannot read says which, leaves nothing
    /// behind and frees its name; once the entry can be read, the clone is made.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_clone_refused_for_an_unreadable_entry_names_it() {
        use std::os::unix::fs::PermissionsExt;
        let workspace = tempfile::tempdir().expect("workspace");
        let space = workspace.path().join("space");
        std::fs::create_dir_all(&space).expect("space");
        repository(&space, &[("README.md", "one\n")]);
        let Some(place) = TurnFolderPlace::of(workspace.path(), &space, Uuid::new_v4()) else {
            // Not an APFS volume here: nothing to clone on.
            return;
        };
        let repo = TurnRepo::of(&space).expect("a repository");
        let closed = space.join("fixtures/closed");
        std::fs::create_dir_all(&closed).expect("folder");
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).expect("mode");
        let refused = TurnFolder::clone_of(&place, &repo, "agent").await;
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o755)).expect("mode");
        let error = refused.expect_err("the clone is refused");
        assert_eq!(
            error
                .downcast_ref::<Unreadable>()
                .map(|entry| entry.0.as_str()),
            Some("fixtures/closed"),
            "{error:#}"
        );
        assert!(
            format!("{error:#}").starts_with("fixtures/closed can't be read: clonefile failed"),
            "{error:#}"
        );
        let target = place.root.join("agent");
        assert!(!target.exists());
        assert!(!IN_USE.lock().contains(&target));
        let folder = TurnFolder::clone_of(&place, &repo, "agent")
            .await
            .expect("clone");
        assert_eq!(folder.path(), target.as_path());
    }

    /// On macOS a turn folder is a clone of the whole space folder, ignored files and the
    /// repository included, named for its agent, its repository told to keep its stat cache, and
    /// gone once done and dropped; the place refuses a root inside the space's folder. A folder a
    /// process left is taken as a leftover, and `recover` brings its changes into the space's
    /// folder and removes it.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_turn_folder_is_a_clone_of_the_whole_space_folder_and_a_leftover_is_recovered() {
        let workspace = tempfile::tempdir().expect("workspace");
        let space = workspace.path().join("space");
        std::fs::create_dir_all(&space).expect("space");
        repository(&space, &[("README.md", "one\n"), (".gitignore", ".env\n")]);
        std::fs::write(space.join(".env"), "LOCAL=1\n").expect("ignored");
        let project = Uuid::new_v4();
        assert!(TurnFolderPlace::of(&space, &space, project).is_none());
        let Some(place) = TurnFolderPlace::of(workspace.path(), &space, project) else {
            // Not an APFS volume here: nothing to clone on.
            return;
        };
        let repo = TurnRepo::of(&space).expect("a repository");
        let folder = TurnFolder::clone_of(&place, &repo, "agent-1")
            .await
            .expect("clone");
        let path = folder.path().to_path_buf();
        assert_eq!(
            path.file_name().and_then(|name| name.to_str()),
            Some("agent-1")
        );
        assert_eq!(
            std::fs::read_to_string(path.join(".env")).ok().as_deref(),
            Some("LOCAL=1\n")
        );
        assert_eq!(folder.0.space_folder, space);
        assert_eq!(git_in(&path, &["status", "--porcelain"]), "");
        assert_eq!(
            git_in(&path, &["config", "core.checkStat"]).trim(),
            "minimal"
        );

        // A turn that began and was left, as a process that stopped mid-turn leaves it.
        let started = folder.begin().await.expect("began");
        folder.running();
        std::fs::write(path.join("README.md"), "one, by the turn\n").expect("turn");
        std::fs::write(path.join(".env"), "LOCAL=2\n").expect("turn");
        drop(started);
        drop(folder);
        assert!(path.exists(), "a turn whose changes never went in stays");
        IN_USE.lock().remove(&path);
        let leftovers = place.leftovers();
        assert_eq!(leftovers.len(), 1, "{leftovers:?}");
        let put_space = space.clone();
        recover(
            leftovers.into_iter().next().expect("one"),
            &space,
            ROOMY,
            |files, _expected| async move {
                for (path, bytes) in files {
                    if let Some(bytes) = bytes {
                        std::fs::write(put_space.join(path), bytes).expect("put");
                    }
                }
                Some(Vec::new())
            },
            keep_all,
            async {},
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(space.join("README.md"))
                .ok()
                .as_deref(),
            Some("one, by the turn\n")
        );
        assert_eq!(
            std::fs::read_to_string(space.join(".env")).ok().as_deref(),
            Some("LOCAL=2\n")
        );
        for _ in 0..100 {
            if !path.exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!path.exists());
        assert!(!record_of(&path).exists());
    }
}
