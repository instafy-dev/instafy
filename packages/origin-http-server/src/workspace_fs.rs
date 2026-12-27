//! Descriptor-relative workspace filesystem access.
//!
//! User-controlled workspace paths must never be resolved with `root.join(path)`:
//! an otherwise lexical-safe path can contain a symlinked ancestor and escape the
//! workspace. On Unix this module pins the workspace root as a directory
//! descriptor and opens every descendant component with `O_NOFOLLOW`. On
//! Windows it uses capability directory handles and no-follow opens for every
//! component. The deliberately strict contract rejects all symlink traversal,
//! including links whose current target happens to remain inside the workspace.

use std::ffi::{OsStr, OsString};
use std::fs::{File, Metadata, Permissions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::ffi::{OsStrExt, OsStringExt};
#[cfg(windows)]
use std::path::PathBuf;
use std::path::{Component, Path};
use std::sync::Arc;

#[cfg(windows)]
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
#[cfg(windows)]
use cap_std::fs::{Dir as CapabilityDir, OpenOptions, OpenOptionsExt};
#[cfg(unix)]
use rustix::fd::OwnedFd;
#[cfg(unix)]
use rustix::fs::{self, AtFlags, Dir, FileType, Gid, Mode, OFlags, Uid};
use uuid::Uuid;

#[cfg(unix)]
const DIRECTORY_OPEN_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
#[cfg(unix)]
const FILE_OPEN_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
/// An existing regular file, opened to write it in place or to learn whether that is allowed.
#[cfg(unix)]
const WRITE_IN_PLACE_FLAGS: OFlags = OFlags::WRONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOCTTY)
    .union(OFlags::CLOEXEC);
/// The bits of a folder made for a path, before the umask.
#[cfg(unix)]
const DIRECTORY_MODE: Mode = Mode::from_raw_mode(0o755);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceEntryKind {
    File,
    Directory,
}

#[derive(Debug)]
pub struct WorkspaceListEntry {
    pub name: OsString,
    pub kind: WorkspaceEntryKind,
    pub metadata: Option<Metadata>,
    pub has_children: bool,
}

#[derive(Clone, Debug)]
pub struct WorkspaceDir {
    #[cfg(unix)]
    fd: Arc<OwnedFd>,
    #[cfg(windows)]
    dir: Arc<CapabilityDir>,
    // `Command::current_dir` has no handle-relative Windows equivalent. Keep
    // this only for spawning local git; HTTP/apply filesystem access always
    // uses `dir`. Team sharing remains disabled because an unrestricted local
    // process could race ambient paths or access files outside this facade.
    #[cfg(windows)]
    ambient_path: Arc<PathBuf>,
}

#[cfg(unix)]
impl WorkspaceDir {
    /// Open a trusted, already-created root. The final root component itself
    /// must be a real directory rather than a symlink.
    pub fn open(root: &Path) -> io::Result<Self> {
        let fd = fs::open(root, DIRECTORY_OPEN_FLAGS, Mode::empty()).map_err(to_io_error)?;
        Ok(Self { fd: Arc::new(fd) })
    }

    /// Open a descendant directory without following any path component.
    pub fn open_dir(&self, relative: &str) -> io::Result<Self> {
        let components = validated_components(relative, true)?;
        let fd = self.walk_directories(&components, None)?;
        Ok(Self { fd: Arc::new(fd) })
    }

    /// Create and open a descendant directory without following any path
    /// component. Existing symlinks are rejected rather than traversed.
    pub fn create_dir_all(&self, relative: &str) -> io::Result<Self> {
        let components = validated_components(relative, true)?;
        let fd = self.walk_directories(&components, Some(DIRECTORY_MODE))?;
        Ok(Self { fd: Arc::new(fd) })
    }

    pub fn entry_kind(&self, relative: &str) -> io::Result<WorkspaceEntryKind> {
        if relative.trim().is_empty() {
            return Ok(WorkspaceEntryKind::Directory);
        }
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, None)?;
        let stat = fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW).map_err(to_io_error)?;
        match FileType::from_raw_mode(stat.st_mode) {
            FileType::RegularFile => Ok(WorkspaceEntryKind::File),
            FileType::Directory => Ok(WorkspaceEntryKind::Directory),
            FileType::Symlink => Err(symlink_rejected()),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "workspace entry is not a regular file or directory",
            )),
        }
    }

    pub fn open_file(&self, relative: &str) -> io::Result<File> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, None)?;
        let fd = fs::openat(&parent, &leaf, FILE_OPEN_FLAGS, Mode::empty()).map_err(to_io_error)?;
        let file = File::from(fd);
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "workspace entry is not a regular file",
            ));
        }
        Ok(file)
    }

    /// Update a regular file's permissions without following any path component.
    pub fn set_file_permissions(&self, relative: &str, permissions: Permissions) -> io::Result<()> {
        self.open_file(relative)?.set_permissions(permissions)
    }

    /// List regular files and real directories. Symlinks and special files are
    /// intentionally omitted so callers cannot accidentally turn metadata or
    /// `hasChildren` probes into a traversal primitive.
    pub fn list(&self, relative: Option<&str>) -> io::Result<Vec<WorkspaceListEntry>> {
        let directory = match relative.filter(|value| !value.trim().is_empty()) {
            Some(relative) => self.open_dir(relative)?,
            None => self.clone(),
        };
        directory.list_current()
    }

    /// Enumerate direct names through this pinned directory, including symlinks
    /// and special files. Security-sensitive tree validators must observe and
    /// reject those entries rather than silently omitting them as `list` does.
    /// Names alone grant no traversal: use `entry_kind`, `open_dir` and
    /// `open_file` to validate/open each entry without following links.
    /// Exceeding the bound is an error, never a truncated listing.
    pub fn list_names(&self, max_entries: usize) -> io::Result<Vec<OsString>> {
        let mut output = Vec::new();
        let mut directory = Dir::read_from(self.fd.as_ref()).map_err(to_io_error)?;
        for entry in &mut directory {
            let entry = entry.map_err(to_io_error)?;
            let bytes = entry.file_name().to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            check_list_bound(output.len(), max_entries)?;
            output.push(OsString::from_vec(bytes.to_vec()));
        }
        Ok(output)
    }

    /// Atomically replace a workspace file. The payload is copied into a
    /// fresh temporary leaf in the already-open destination parent and then
    /// renamed, so neither an ancestor nor an existing final symlink is ever
    /// followed.
    pub fn replace_file<R: Read>(
        &self,
        relative: &str,
        reader: &mut R,
        executable: bool,
    ) -> io::Result<u64> {
        self.replace_file_with_mode(
            relative,
            reader,
            Mode::from_raw_mode(if executable { 0o755 } else { 0o644 }),
        )
    }

    /// Replace through a temporary file created owner-only before copying any payload.
    /// Callers staging existing private memory can restore its permissions before publishing it.
    pub fn replace_private_file<R: Read>(&self, relative: &str, reader: &mut R) -> io::Result<u64> {
        self.replace_file_with_mode(relative, reader, Mode::from_raw_mode(0o600))
    }

    /// Replace a workspace file as `replace_file` does, with what a write in
    /// place allows and leaves. A regular file already at `relative` refuses
    /// the replacement if this process may not write it, and otherwise passes
    /// on its permission bits and, as far as this process may give them, its
    /// owner and group; where its group cannot be given, the group the new file
    /// gets instead has no more access than everyone else, so nobody can read
    /// the new file who could not read the old one. Its ACLs and extended
    /// attributes are not carried over. Anything else there (nothing, a
    /// symlink, a special file) gives way to a file created with `0o666` less
    /// the umask, and folders the path needs are made with `0o777` less the
    /// umask, as `std::fs::write` and `create_dir_all` make them. A symlink is
    /// replaced, never followed, so its target neither receives the payload
    /// nor lends its permissions. The path gets a new inode, so a hard link
    /// elsewhere keeps the old contents. Only where the folder takes no new
    /// file is a regular file written in place, as before, and then only one
    /// that no other hard link names.
    pub fn replace_file_keeping_mode<R: Read>(
        &self,
        relative: &str,
        reader: &mut R,
    ) -> io::Result<u64> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, Some(Mode::from_raw_mode(0o777)))?;
        let kept = match fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile => {
                // A rename needs only the folder's permission. Opened for writing (not
                // truncated, closed at once), the file says whether a write in place was
                // allowed, and a file that refused one refuses its replacement too.
                match fs::openat(&parent, &leaf, WRITE_IN_PLACE_FLAGS, Mode::empty()) {
                    Err(error)
                        if error == rustix::io::Errno::ACCESS
                            || error == rustix::io::Errno::PERM =>
                    {
                        return Err(to_io_error(error));
                    }
                    _ => {}
                }
                Some(Ownership {
                    uid: Uid::from_raw_unchecked(stat.st_uid),
                    gid: Gid::from_raw_unchecked(stat.st_gid),
                    mode: Mode::from_raw_mode(stat.st_mode & 0o777),
                })
            }
            Ok(_) => None,
            Err(error) if error == rustix::io::Errno::NOENT => None,
            Err(error) => return Err(to_io_error(error)),
        };
        let Some(kept) = kept else {
            return replace_leaf(&parent, &leaf, reader, Mode::from_raw_mode(0o666), None);
        };
        // Created for its owner alone. It gets the old file's bits only once it has the old
        // file's owner and group, so nobody who could not read that file can open this one
        // meanwhile and read the payload through the descriptor.
        let owner_only = Mode::from_raw_mode(kept.mode.as_raw_mode() & 0o700);
        match create_temp(&parent, owner_only) {
            Ok(temp) => publish_temp(&parent, temp, &leaf, reader, Some(kept), None),
            Err(error)
                if error == rustix::io::Errno::ACCESS || error == rustix::io::Errno::PERM =>
            {
                write_in_place(&parent, &leaf, reader, error)
            }
            Err(error) => Err(to_io_error(error)),
        }
    }

    fn replace_file_with_mode<R: Read>(
        &self,
        relative: &str,
        reader: &mut R,
        mode: Mode,
    ) -> io::Result<u64> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, Some(DIRECTORY_MODE))?;
        replace_leaf(&parent, &leaf, reader, mode, Some(mode))
    }

    /// Unlink one leaf without following links or recursively removing a
    /// directory. Scoped file writers must use this instead of `remove`.
    pub fn remove_file(&self, relative: &str) -> io::Result<()> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, None)?;
        fs::unlinkat(&parent, &leaf, AtFlags::empty()).map_err(to_io_error)
    }

    /// Remove one file, symlink, or directory tree without following any
    /// symlink encountered in the tree.
    pub fn remove(&self, relative: &str) -> io::Result<()> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, None)?;
        remove_entry(&parent, &leaf)
    }

    /// Rename two entries inside this same workspace. Ancestor traversal is
    /// descriptor-relative; final symlinks, if present, are moved as links and
    /// never dereferenced.
    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        let from_components = validated_components(from, false)?;
        let to_components = validated_components(to, false)?;
        let (from_parent, from_leaf) = self.open_parent(&from_components, None)?;
        let (to_parent, to_leaf) = self.open_parent(&to_components, Some(DIRECTORY_MODE))?;
        fs::renameat(&from_parent, &from_leaf, &to_parent, &to_leaf).map_err(to_io_error)
    }

    pub(crate) fn duplicate_fd(&self) -> io::Result<OwnedFd> {
        rustix::io::dup(self.fd.as_ref()).map_err(to_io_error)
    }

    /// Open the folder `components` names, one component at a time with no link followed,
    /// making each missing one with the bits `create` gives, less the umask, if any.
    fn walk_directories(
        &self,
        components: &[OsString],
        create: Option<Mode>,
    ) -> io::Result<OwnedFd> {
        let mut current = rustix::io::dup(self.fd.as_ref()).map_err(to_io_error)?;
        for component in components {
            current = match (
                fs::openat(&current, component, DIRECTORY_OPEN_FLAGS, Mode::empty()),
                create,
            ) {
                (Ok(next), _) => next,
                (Err(error), Some(mode)) if error == rustix::io::Errno::NOENT => {
                    match fs::mkdirat(&current, component, mode) {
                        Ok(()) => {}
                        Err(error) if error == rustix::io::Errno::EXIST => {}
                        Err(error) => return Err(to_io_error(error)),
                    }
                    fs::openat(&current, component, DIRECTORY_OPEN_FLAGS, Mode::empty())
                        .map_err(to_io_error)?
                }
                (Err(error), _) => return Err(to_io_error(error)),
            };
        }
        Ok(current)
    }

    fn open_parent(
        &self,
        components: &[OsString],
        create: Option<Mode>,
    ) -> io::Result<(OwnedFd, OsString)> {
        let (leaf, parents) = components
            .split_last()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path is empty"))?;
        let parent = self.walk_directories(parents, create)?;
        Ok((parent, leaf.clone()))
    }

    fn list_current(&self) -> io::Result<Vec<WorkspaceListEntry>> {
        let mut output = Vec::new();
        let mut directory = Dir::read_from(self.fd.as_ref()).map_err(to_io_error)?;
        for entry in &mut directory {
            let entry = entry.map_err(to_io_error)?;
            let bytes = entry.file_name().to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            let name = OsString::from_vec(bytes.to_vec());
            let stat = match fs::statat(self.fd.as_ref(), &name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(stat) => stat,
                Err(error) if error == rustix::io::Errno::NOENT => continue,
                Err(error) => return Err(to_io_error(error)),
            };
            match FileType::from_raw_mode(stat.st_mode) {
                FileType::RegularFile => {
                    let fd =
                        match fs::openat(self.fd.as_ref(), &name, FILE_OPEN_FLAGS, Mode::empty()) {
                            Ok(fd) => fd,
                            Err(error)
                                if error == rustix::io::Errno::NOENT
                                    || error == rustix::io::Errno::LOOP =>
                            {
                                continue;
                            }
                            Err(error) => return Err(to_io_error(error)),
                        };
                    let file = File::from(fd);
                    let metadata = file.metadata()?;
                    if metadata.is_file() {
                        output.push(WorkspaceListEntry {
                            name,
                            kind: WorkspaceEntryKind::File,
                            metadata: Some(metadata),
                            has_children: false,
                        });
                    }
                }
                FileType::Directory => {
                    let fd = match fs::openat(
                        self.fd.as_ref(),
                        &name,
                        DIRECTORY_OPEN_FLAGS,
                        Mode::empty(),
                    ) {
                        Ok(fd) => fd,
                        Err(error)
                            if error == rustix::io::Errno::NOENT
                                || error == rustix::io::Errno::LOOP
                                || error == rustix::io::Errno::NOTDIR =>
                        {
                            continue;
                        }
                        Err(error) => return Err(to_io_error(error)),
                    };
                    let child = Self { fd: Arc::new(fd) };
                    output.push(WorkspaceListEntry {
                        name,
                        kind: WorkspaceEntryKind::Directory,
                        metadata: None,
                        has_children: child.has_visible_children()?,
                    });
                }
                // Never expose or traverse symlinks, devices, sockets, or FIFOs.
                _ => {}
            }
        }
        Ok(output)
    }

    fn has_visible_children(&self) -> io::Result<bool> {
        let mut directory = Dir::read_from(self.fd.as_ref()).map_err(to_io_error)?;
        for entry in &mut directory {
            let entry = entry.map_err(to_io_error)?;
            let bytes = entry.file_name().to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            let stat = match fs::statat(
                self.fd.as_ref(),
                entry.file_name(),
                AtFlags::SYMLINK_NOFOLLOW,
            ) {
                Ok(stat) => stat,
                Err(error) if error == rustix::io::Errno::NOENT => continue,
                Err(error) => return Err(to_io_error(error)),
            };
            if matches!(
                FileType::from_raw_mode(stat.st_mode),
                FileType::RegularFile | FileType::Directory
            ) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

#[cfg(windows)]
impl WorkspaceDir {
    /// Open a trusted, already-created root as a Windows capability directory.
    /// All user-controlled descendants are subsequently resolved one component
    /// at a time with no-follow semantics.
    pub fn open(root: &Path) -> io::Result<Self> {
        let metadata = std::fs::symlink_metadata(root)?;
        if metadata.file_type().is_symlink() {
            return Err(symlink_rejected());
        }
        if !metadata.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "workspace root is not a directory",
            ));
        }
        let dir = CapabilityDir::open_ambient_dir(root, cap_fs_ext::ambient_authority())?;
        Ok(Self {
            dir: Arc::new(dir),
            ambient_path: Arc::new(root.to_path_buf()),
        })
    }

    pub fn open_dir(&self, relative: &str) -> io::Result<Self> {
        let components = validated_components(relative, true)?;
        self.walk_directories(&components, false)
    }

    pub fn create_dir_all(&self, relative: &str) -> io::Result<Self> {
        let components = validated_components(relative, true)?;
        self.walk_directories(&components, true)
    }

    pub fn entry_kind(&self, relative: &str) -> io::Result<WorkspaceEntryKind> {
        if relative.trim().is_empty() {
            return Ok(WorkspaceEntryKind::Directory);
        }
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, false)?;
        let metadata = parent.dir.symlink_metadata(&leaf)?;
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            return Err(symlink_rejected());
        }
        if metadata.is_file() {
            return Ok(WorkspaceEntryKind::File);
        }
        if metadata.is_dir() {
            return Ok(WorkspaceEntryKind::Directory);
        }
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "workspace entry is not a regular file or directory",
        ))
    }

    pub fn open_file(&self, relative: &str) -> io::Result<File> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, false)?;
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        let file = parent.dir.open_with(&leaf, &options)?.into_std();
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "workspace entry is not a regular file",
            ));
        }
        Ok(file)
    }

    /// Update attributes through a no-follow handle with the required Windows rights.
    pub fn set_file_permissions(&self, relative: &str, permissions: Permissions) -> io::Result<()> {
        // File::set_permissions uses SetFileInformationByHandle(FILE_BASIC_INFO),
        // which needs FILE_WRITE_ATTRIBUTES even when the file is already writable.
        const FILE_READ_ATTRIBUTES: u32 = 0x0080;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, false)?;
        let mut options = OpenOptions::new();
        options
            .access_mode(FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)
            .follow(FollowSymlinks::No);
        let file = parent.dir.open_with(&leaf, &options)?.into_std();
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "workspace entry is not a regular file",
            ));
        }
        file.set_permissions(permissions)
    }

    pub fn list(&self, relative: Option<&str>) -> io::Result<Vec<WorkspaceListEntry>> {
        let directory = match relative.filter(|value| !value.trim().is_empty()) {
            Some(relative) => self.open_dir(relative)?,
            None => self.clone(),
        };
        directory.list_current()
    }

    /// Like the Unix implementation, includes unsupported entry names so a
    /// caller can reject them, and never returns a silently truncated listing.
    pub fn list_names(&self, max_entries: usize) -> io::Result<Vec<OsString>> {
        let mut output = Vec::new();
        for entry in self.dir.entries()? {
            let entry = entry?;
            check_list_bound(output.len(), max_entries)?;
            output.push(entry.file_name());
        }
        Ok(output)
    }

    pub fn replace_file<R: Read>(
        &self,
        relative: &str,
        reader: &mut R,
        _executable: bool,
    ) -> io::Result<u64> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, true)?;
        let temp_name = OsString::from(format!(".instafy-write-{}", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        let mut temp_file = parent.dir.open_with(&temp_name, &options)?;

        let result = (|| {
            let copied = io::copy(reader, &mut temp_file)?;
            temp_file.flush()?;
            temp_file.sync_all()?;
            drop(temp_file);
            // `Dir::rename` has `std::fs::rename` replacement semantics. On
            // Windows that uses `MOVEFILE_REPLACE_EXISTING` (with the modern
            // handle-based fallback), so updates keep replacing an existing
            // file atomically instead of degrading to remove-then-rename.
            parent.dir.rename(&temp_name, &parent.dir, &leaf)?;
            Ok(copied)
        })();

        if result.is_err() {
            let _ = parent.dir.remove_file_or_symlink(&temp_name);
        }
        result
    }

    /// Windows inherits the destination directory's ACL, as NamedTempFile did here.
    /// There is no POSIX mode or post-copy permission widening in this path.
    pub fn replace_private_file<R: Read>(&self, relative: &str, reader: &mut R) -> io::Result<u64> {
        self.replace_file(relative, reader, false)
    }

    /// Windows has no POSIX permission bits to keep: the new file inherits
    /// the destination directory's ACL, as `replace_file`'s does, not an
    /// explicit ACL of the file it replaces.
    pub fn replace_file_keeping_mode<R: Read>(
        &self,
        relative: &str,
        reader: &mut R,
    ) -> io::Result<u64> {
        self.replace_file(relative, reader, false)
    }

    pub fn remove(&self, relative: &str) -> io::Result<()> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, false)?;
        remove_entry_windows(&parent.dir, &leaf)
    }

    /// Remove only a file leaf. Never recursively remove a substituted directory.
    pub fn remove_file(&self, relative: &str) -> io::Result<()> {
        let components = validated_components(relative, false)?;
        let (parent, leaf) = self.open_parent(&components, false)?;
        parent.dir.remove_file(&leaf)
    }

    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        let from_components = validated_components(from, false)?;
        let to_components = validated_components(to, false)?;
        let (from_parent, from_leaf) = self.open_parent(&from_components, false)?;
        let (to_parent, to_leaf) = self.open_parent(&to_components, true)?;
        from_parent.dir.rename(&from_leaf, &to_parent.dir, &to_leaf)
    }

    pub(crate) fn ambient_path(&self) -> &Path {
        self.ambient_path.as_path()
    }

    fn walk_directories(&self, components: &[OsString], create: bool) -> io::Result<Self> {
        let mut current = self.dir.try_clone()?;
        let mut ambient_path = self.ambient_path.as_ref().clone();
        for component in components {
            match current.open_dir_nofollow(component) {
                Ok(next) => current = next,
                Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
                    match current.create_dir(component) {
                        Ok(()) => {}
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(error) => return Err(error),
                    }
                    current = current.open_dir_nofollow(component)?;
                }
                Err(error) => return Err(error),
            }
            ambient_path.push(component);
        }
        Ok(Self {
            dir: Arc::new(current),
            ambient_path: Arc::new(ambient_path),
        })
    }

    fn open_parent(&self, components: &[OsString], create: bool) -> io::Result<(Self, OsString)> {
        let (leaf, parents) = components
            .split_last()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path is empty"))?;
        let parent = self.walk_directories(parents, create)?;
        Ok((parent, leaf.clone()))
    }

    fn list_current(&self) -> io::Result<Vec<WorkspaceListEntry>> {
        let mut output = Vec::new();
        for entry in self.dir.entries()? {
            let entry = entry?;
            let name = entry.file_name();
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_file() {
                let mut options = OpenOptions::new();
                options.read(true).follow(FollowSymlinks::No);
                let file = self.dir.open_with(&name, &options)?.into_std();
                let metadata = file.metadata()?;
                if metadata.is_file() {
                    output.push(WorkspaceListEntry {
                        name,
                        kind: WorkspaceEntryKind::File,
                        metadata: Some(metadata),
                        has_children: false,
                    });
                }
            } else if file_type.is_dir() {
                let child = self.dir.open_dir_nofollow(&name)?;
                output.push(WorkspaceListEntry {
                    name,
                    kind: WorkspaceEntryKind::Directory,
                    metadata: None,
                    has_children: has_visible_children_windows(&child)?,
                });
            }
        }
        Ok(output)
    }
}

/// Copy `reader` into a fresh temporary leaf of `parent`, created with
/// `create_mode` less the umask and then given exactly `final_mode`, if any,
/// and rename it over `leaf`, which is replaced and never followed.
#[cfg(unix)]
fn replace_leaf<R: Read>(
    parent: &OwnedFd,
    leaf: &OsStr,
    reader: &mut R,
    create_mode: Mode,
    final_mode: Option<Mode>,
) -> io::Result<u64> {
    let temp = create_temp(parent, create_mode).map_err(to_io_error)?;
    publish_temp(parent, temp, leaf, reader, None, final_mode)
}

/// A fresh temporary leaf of `parent`, created with `mode` less the umask.
#[cfg(unix)]
fn create_temp(parent: &OwnedFd, mode: Mode) -> rustix::io::Result<(OsString, OwnedFd)> {
    let name = OsString::from(format!(".instafy-write-{}", Uuid::new_v4()));
    let fd = fs::openat(
        parent,
        &name,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        mode,
    )?;
    Ok((name, fd))
}

/// The owner, group and permission bits of a regular file that a new one replaces.
#[cfg(unix)]
#[derive(Clone, Copy)]
struct Ownership {
    uid: Uid,
    gid: Gid,
    mode: Mode,
}

/// Copy `reader` into the temporary leaf `temp` of `parent` and rename it over
/// `leaf`, which is replaced and never followed. Before the payload, it takes
/// what it can of the file it replaces (`kept`, see [`take_ownership`]); after
/// it, exactly `final_mode`, if any. The temporary leaf is removed on failure.
#[cfg(unix)]
fn publish_temp<R: Read>(
    parent: &OwnedFd,
    (temp_name, temp_fd): (OsString, OwnedFd),
    leaf: &OsStr,
    reader: &mut R,
    kept: Option<Ownership>,
    final_mode: Option<Mode>,
) -> io::Result<u64> {
    let result = (|| {
        let mut temp_file = File::from(temp_fd);
        if let Some(kept) = kept {
            let mode = take_ownership(&temp_file, kept)?;
            fs::fchmod(&temp_file, mode).map_err(to_io_error)?;
        }
        let copied = io::copy(reader, &mut temp_file)?;
        temp_file.flush()?;
        temp_file.sync_all()?;
        if let Some(mode) = final_mode {
            fs::fchmod(&temp_file, mode).map_err(to_io_error)?;
        }
        drop(temp_file);
        fs::renameat(parent, &temp_name, parent, leaf).map_err(to_io_error)?;
        // Directory fsync is supported on Linux and macOS. A durability
        // failure should be reported even though containment is intact.
        fs::fsync(parent).map_err(to_io_error)?;
        Ok(copied)
    })();

    if result.is_err() {
        let _ = fs::unlinkat(parent, &temp_name, AtFlags::empty());
    }
    result
}

/// Give a new, still empty file the owner and group of the one it replaces, as
/// far as this process may give them, and return the bits it may then have:
/// the old file's, unless the group could not be given. The group it has
/// instead (the folder's, or this process's) then gets no more than everyone
/// else, so nobody can read the new file who could not read the old one.
#[cfg(unix)]
fn take_ownership(file: &File, kept: Ownership) -> io::Result<Mode> {
    if fs::fchown(file, Some(kept.uid), Some(kept.gid)).is_err() {
        // Only root may give a file away; its owner may still give it a group of theirs.
        let _ = fs::fchown(file, None, Some(kept.gid));
    }
    let given = fs::fstat(file).map_err(to_io_error)?;
    Ok(if Gid::from_raw_unchecked(given.st_gid) == kept.gid {
        kept.mode
    } else {
        group_no_wider_than_others(kept.mode)
    })
}

/// `mode` with its group's bits cut to those everyone else has.
#[cfg(unix)]
fn group_no_wider_than_others(mode: Mode) -> Mode {
    let bits = mode.as_raw_mode();
    Mode::from_raw_mode((bits & !0o070) | (bits & ((bits & 0o007) << 3)))
}

/// Write `reader` over the regular file `leaf` of `parent` in place, as a
/// write in place did, where the folder takes no new file (`refusal` is why).
/// The file is opened with no link followed, and one that another hard link
/// also names is refused with `refusal`, so nothing changes under another name.
#[cfg(unix)]
fn write_in_place<R: Read>(
    parent: &OwnedFd,
    leaf: &OsStr,
    reader: &mut R,
    refusal: rustix::io::Errno,
) -> io::Result<u64> {
    let fd = fs::openat(parent, leaf, WRITE_IN_PLACE_FLAGS, Mode::empty()).map_err(to_io_error)?;
    let found = fs::fstat(&fd).map_err(to_io_error)?;
    if FileType::from_raw_mode(found.st_mode) != FileType::RegularFile || found.st_nlink != 1 {
        return Err(to_io_error(refusal));
    }
    fs::ftruncate(&fd, 0).map_err(to_io_error)?;
    let mut file = File::from(fd);
    let copied = io::copy(reader, &mut file)?;
    file.flush()?;
    file.sync_all()?;
    Ok(copied)
}

#[cfg(unix)]
fn remove_entry(parent: &OwnedFd, leaf: &OsStr) -> io::Result<()> {
    let stat = fs::statat(parent, leaf, AtFlags::SYMLINK_NOFOLLOW).map_err(to_io_error)?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::Directory {
        return fs::unlinkat(parent, leaf, AtFlags::empty()).map_err(to_io_error);
    }

    let child =
        fs::openat(parent, leaf, DIRECTORY_OPEN_FLAGS, Mode::empty()).map_err(to_io_error)?;
    let mut entries = Dir::read_from(&child).map_err(to_io_error)?;
    for entry in &mut entries {
        let entry = entry.map_err(to_io_error)?;
        let bytes = entry.file_name().to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        remove_entry(&child, OsStr::from_bytes(bytes))?;
    }
    drop(entries);
    fs::unlinkat(parent, leaf, AtFlags::REMOVEDIR).map_err(to_io_error)
}

#[cfg(windows)]
fn remove_entry_windows(parent: &CapabilityDir, leaf: &OsStr) -> io::Result<()> {
    let metadata = parent.symlink_metadata(leaf)?;
    let file_type = metadata.file_type();
    if file_type.is_symlink() || !metadata.is_dir() {
        return parent.remove_file_or_symlink(leaf);
    }

    let child = parent.open_dir_nofollow(leaf)?;
    let names = child
        .entries()?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<io::Result<Vec<_>>>()?;
    for name in names {
        remove_entry_windows(&child, &name)?;
    }
    parent.remove_dir(leaf)
}

#[cfg(windows)]
fn has_visible_children_windows(directory: &CapabilityDir) -> io::Result<bool> {
    for entry in directory.entries()? {
        let file_type = entry?.file_type()?;
        if !file_type.is_symlink() && (file_type.is_file() || file_type.is_dir()) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn check_list_bound(count: usize, maximum: usize) -> io::Result<()> {
    if count >= maximum {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "workspace directory exceeds entry limit",
        ));
    }
    Ok(())
}

fn validated_components(path: &str, allow_empty: bool) -> io::Result<Vec<OsString>> {
    if path.as_bytes().contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path contains NUL",
        ));
    }
    let mut components = Vec::new();
    for component in Path::new(path).components() {
        match component {
            Component::Normal(component) => components.push(component.to_os_string()),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "path must remain relative to the workspace",
                ));
            }
        }
    }
    if components.is_empty() && !allow_empty {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "path is empty"));
    }
    Ok(components)
}

fn symlink_rejected() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "workspace symlink traversal is not allowed",
    )
}

#[cfg(unix)]
fn to_io_error(error: rustix::io::Errno) -> io::Error {
    io::Error::from_raw_os_error(error.raw_os_error())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::Cursor;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    use tempfile::TempDir;

    use super::{WorkspaceDir, WorkspaceEntryKind};

    #[cfg(unix)]
    #[test]
    fn private_replacement_is_owner_only_before_and_during_payload_copy() {
        use std::io::{self, Read};
        use std::os::unix::fs::PermissionsExt;
        use std::sync::mpsc::{self, Receiver, SyncSender};
        use std::time::Duration;

        struct PausedReader {
            copied: bool,
            ready: SyncSender<bool>,
            proceed: Receiver<()>,
        }
        impl Read for PausedReader {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                if buffer.is_empty() {
                    return Ok(0);
                }
                self.ready.send(self.copied).unwrap();
                self.proceed
                    .recv()
                    .map_err(|_| io::Error::other("test stopped"))?;
                if self.copied {
                    return Ok(0);
                }
                let payload = b"private memory";
                assert!(buffer.len() >= payload.len());
                buffer[..payload.len()].copy_from_slice(payload);
                self.copied = true;
                Ok(payload.len())
            }
        }

        let workspace = TempDir::new().unwrap();
        let root = WorkspaceDir::open(workspace.path()).unwrap();
        let (ready, phases) = mpsc::sync_channel(0);
        let (proceed, gate) = mpsc::sync_channel(0);
        let worker = std::thread::spawn(move || {
            root.replace_private_file(
                "memory.md",
                &mut PausedReader {
                    copied: false,
                    ready,
                    proceed: gate,
                },
            )
        });
        for copied in [false, true] {
            assert_eq!(phases.recv_timeout(Duration::from_secs(5)).unwrap(), copied);
            let temporary = fs::read_dir(workspace.path())
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| {
                    path.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with(".instafy-write-")
                })
                .expect("copy remains in its private temporary leaf");
            let metadata = fs::metadata(temporary).unwrap();
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
            assert_eq!(metadata.len(), if copied { 14 } else { 0 });
            assert!(!workspace.path().join("memory.md").exists());
            proceed.send(()).unwrap();
        }
        worker.join().unwrap().unwrap();
        assert_eq!(
            fs::read(workspace.path().join("memory.md")).unwrap(),
            b"private memory"
        );
        assert_eq!(
            fs::metadata(workspace.path().join("memory.md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_fifo_reads_without_waiting_for_a_writer() {
        let workspace = TempDir::new().unwrap();
        let path = workspace.path().join("memory.fifo");
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .expect("mkfifo is available on Unix")
            .success());
        let root = WorkspaceDir::open(workspace.path()).unwrap();
        assert!(root.open_file("memory.fifo").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_final_and_ancestor_symlinks_for_reads_and_lists() {
        let workspace = TempDir::new().expect("workspace");
        let outside = TempDir::new().expect("outside");
        fs::write(outside.path().join("secret.txt"), b"outside").expect("outside secret");
        symlink(
            outside.path().join("secret.txt"),
            workspace.path().join("file-link"),
        )
        .expect("file symlink");
        symlink(outside.path(), workspace.path().join("dir-link")).expect("dir symlink");

        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        assert!(root.open_file("file-link").is_err());
        assert!(root.open_file("dir-link/secret.txt").is_err());
        assert!(root.list(Some("dir-link")).is_err());
        let names = root
            .list(None)
            .expect("list root")
            .into_iter()
            .map(|entry| entry.name.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(!names.contains(&"file-link".to_string()));
        assert!(!names.contains(&"dir-link".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn atomic_replace_does_not_follow_final_or_parent_symlinks() {
        let workspace = TempDir::new().expect("workspace");
        let outside = TempDir::new().expect("outside");
        let outside_file = outside.path().join("secret.txt");
        fs::write(&outside_file, b"outside").expect("outside secret");
        symlink(&outside_file, workspace.path().join("replace-me")).expect("final symlink");
        symlink(outside.path(), workspace.path().join("dir-link")).expect("dir symlink");

        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        let mut replacement = Cursor::new(b"inside".to_vec());
        root.replace_file("replace-me", &mut replacement, false)
            .expect("replace link itself");
        assert_eq!(
            fs::read(workspace.path().join("replace-me")).unwrap(),
            b"inside"
        );
        assert_eq!(fs::read(&outside_file).unwrap(), b"outside");

        let mut blocked = Cursor::new(b"blocked".to_vec());
        assert!(root
            .replace_file("dir-link/secret.txt", &mut blocked, false)
            .is_err());
        assert_eq!(fs::read(&outside_file).unwrap(), b"outside");
    }

    #[cfg(unix)]
    #[test]
    fn replacing_keeps_a_files_permissions_and_never_writes_through_a_link() {
        use std::os::unix::fs::PermissionsExt;
        use std::path::Path;

        let workspace = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let mode = |path: &Path| fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777;
        // What creating a file gives in this process, its umask applied.
        fs::write(workspace.path().join("created"), b"").unwrap();
        let created = mode(&workspace.path().join("created"));
        let kept = [("private", 0o600), ("script", 0o755), ("shared", 0o666)];
        for (name, bits) in kept {
            fs::write(workspace.path().join(name), b"before").unwrap();
            fs::set_permissions(
                workspace.path().join(name),
                fs::Permissions::from_mode(bits),
            )
            .unwrap();
        }
        fs::hard_link(
            workspace.path().join("private"),
            outside.path().join("private"),
        )
        .unwrap();
        let target = outside.path().join("target");
        fs::write(&target, b"outside").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&target, workspace.path().join("link")).unwrap();
        symlink(outside.path(), workspace.path().join("dir-link")).unwrap();

        let root = WorkspaceDir::open(workspace.path()).unwrap();
        for name in ["private", "script", "shared", "link", "new/nested/file"] {
            root.replace_file_keeping_mode(name, &mut Cursor::new(b"after".to_vec()))
                .unwrap();
            assert_eq!(
                fs::read(workspace.path().join(name)).unwrap(),
                b"after",
                "{name}"
            );
        }
        for (name, bits) in kept {
            assert_eq!(mode(&workspace.path().join(name)), bits, "{name}");
        }
        // A new inode: the hard link elsewhere keeps what it held.
        assert_eq!(fs::read(outside.path().join("private")).unwrap(), b"before");
        // A link gives way to a file of the folder's own, which takes nothing of the target.
        assert!(fs::symlink_metadata(workspace.path().join("link"))
            .unwrap()
            .is_file());
        assert_eq!(mode(&workspace.path().join("link")), created);
        assert_eq!(mode(&workspace.path().join("new/nested/file")), created);
        // The folders the path needed are made as `create_dir_all` makes them, the umask
        // deciding: one that leaves the group write leaves it on them too.
        fs::create_dir_all(workspace.path().join("made/by/std")).unwrap();
        for folder in ["new", "new/nested"] {
            assert_eq!(
                mode(&workspace.path().join(folder)),
                mode(&workspace.path().join("made")),
                "{folder}"
            );
        }
        assert_eq!(fs::read(&target).unwrap(), b"outside");
        assert_eq!(mode(&target), 0o755);
        // Below a link, nothing is written, at any depth.
        for blocked in ["dir-link/new.txt", "dir-link/sub/new.txt"] {
            assert!(
                root.replace_file_keeping_mode(blocked, &mut Cursor::new(b"blocked".to_vec()))
                    .is_err(),
                "{blocked}"
            );
        }
        // A file this process may not write refuses its replacement, as it refused a write in
        // place. A process that may write any file, as root may, replaces it.
        let read_only = workspace.path().join("read-only");
        fs::write(&read_only, b"before").unwrap();
        fs::set_permissions(&read_only, fs::Permissions::from_mode(0o444)).unwrap();
        let writable = fs::OpenOptions::new().write(true).open(&read_only).is_ok();
        let replaced =
            root.replace_file_keeping_mode("read-only", &mut Cursor::new(b"after".to_vec()));
        if writable {
            replaced.unwrap();
        } else {
            assert_eq!(
                replaced.unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied
            );
            assert_eq!(fs::read(&read_only).unwrap(), b"before");
        }
        assert_eq!(mode(&read_only), 0o444);
        let mut names = fs::read_dir(outside.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(names, ["private", "target"]);
        assert!(!fs::read_dir(workspace.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".instafy-write-")));
    }

    /// A file of a group other than the one a new file gets (the folder's, or this process's)
    /// keeps that group, and its owner, so its group's bits go on applying to that group: a
    /// `0640` file of a team's group, rewritten, was left readable by that other group instead. A
    /// process in one group only has no other group to give a file, and keeps it trivially.
    #[cfg(unix)]
    #[test]
    fn replacing_keeps_a_files_owner_and_group() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let workspace = TempDir::new().unwrap();
        let path = workspace.path().join("team-only.txt");
        fs::write(&path, b"before").unwrap();
        let given = fs::metadata(&path).unwrap().gid();
        let other = rustix::process::getgroups()
            .unwrap()
            .into_iter()
            .chain([rustix::process::getegid()])
            .map(|gid| gid.as_raw())
            .find(|gid| *gid != given);
        if let Some(gid) = other {
            std::os::unix::fs::chown(&path, None, Some(gid)).unwrap();
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let before = fs::metadata(&path).unwrap();

        WorkspaceDir::open(workspace.path())
            .unwrap()
            .replace_file_keeping_mode("team-only.txt", &mut Cursor::new(b"after".to_vec()))
            .unwrap();

        let after = fs::metadata(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"after");
        assert_ne!(after.ino(), before.ino());
        assert_eq!((after.uid(), after.gid()), (before.uid(), before.gid()));
        assert_eq!(after.permissions().mode() & 0o777, 0o640);
    }

    /// Where the new file cannot have the old one's group, the group it gets instead (the
    /// folder's, or this process's) gets no more than everyone else does, so nobody can read the
    /// new file who could not read the old one.
    #[cfg(unix)]
    #[test]
    fn a_group_that_cannot_be_kept_gets_no_more_than_everyone_else() {
        use super::group_no_wider_than_others;
        use rustix::fs::Mode;

        for (kept, given) in [
            (0o640, 0o600),
            (0o660, 0o600),
            (0o664, 0o644),
            (0o775, 0o755),
            (0o644, 0o644),
            (0o604, 0o604),
            (0o600, 0o600),
        ] {
            assert_eq!(
                group_no_wider_than_others(Mode::from_raw_mode(kept)),
                Mode::from_raw_mode(given),
                "{kept:o}"
            );
        }
    }

    /// A folder this process may not write takes no new file, so no file in it can be replaced,
    /// while a write in place of a file it may write worked: such a file is written in place,
    /// still with no link followed. One that another hard link also names is refused, so nothing
    /// changes under the other name.
    #[cfg(unix)]
    #[test]
    fn a_file_in_a_folder_that_takes_no_new_file_is_written_in_place() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let workspace = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let locked = workspace.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("file.txt"), b"before").unwrap();
        fs::set_permissions(locked.join("file.txt"), fs::Permissions::from_mode(0o640)).unwrap();
        fs::write(locked.join("shared.txt"), b"before").unwrap();
        fs::hard_link(locked.join("shared.txt"), outside.path().join("shared.txt")).unwrap();
        let inode = fs::metadata(locked.join("file.txt")).unwrap().ino();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
        // Root makes files in any folder, and so replaces these as anywhere else.
        let takes_new_files = fs::File::create(locked.join("probe")).is_ok();

        let root = WorkspaceDir::open(workspace.path()).unwrap();
        let written =
            root.replace_file_keeping_mode("locked/file.txt", &mut Cursor::new(b"after".to_vec()));
        let shared = root
            .replace_file_keeping_mode("locked/shared.txt", &mut Cursor::new(b"after".to_vec()));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();

        written.unwrap();
        assert_eq!(fs::read(locked.join("file.txt")).unwrap(), b"after");
        let found = fs::metadata(locked.join("file.txt")).unwrap();
        assert_eq!(found.permissions().mode() & 0o777, 0o640);
        assert_eq!(
            fs::read(outside.path().join("shared.txt")).unwrap(),
            b"before"
        );
        if takes_new_files {
            shared.unwrap();
        } else {
            assert_eq!(found.ino(), inode);
            assert_eq!(
                shared.unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied
            );
            assert_eq!(fs::read(locked.join("shared.txt")).unwrap(), b"before");
        }
        assert!(!fs::read_dir(&locked).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".instafy-write-")));
    }

    #[cfg(unix)]
    #[test]
    fn recursive_delete_unlinks_links_without_touching_targets() {
        let workspace = TempDir::new().expect("workspace");
        let outside = TempDir::new().expect("outside");
        let outside_file = outside.path().join("secret.txt");
        fs::write(&outside_file, b"outside").expect("outside secret");
        fs::create_dir_all(workspace.path().join("tree/nested")).expect("tree");
        fs::write(workspace.path().join("tree/nested/inside.txt"), b"inside").expect("inside file");
        symlink(outside.path(), workspace.path().join("tree/outbound")).expect("tree symlink");
        symlink(outside.path(), workspace.path().join("parent-link")).expect("parent symlink");

        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        assert!(root.remove("parent-link/secret.txt").is_err());
        root.remove("tree").expect("remove safe tree");
        assert!(!workspace.path().join("tree").exists());
        assert_eq!(fs::read(&outside_file).unwrap(), b"outside");
    }

    #[test]
    fn creates_real_directories_and_reports_regular_kinds() {
        let workspace = TempDir::new().expect("workspace");
        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        root.create_dir_all("a/b").expect("create directories");
        let mut contents = Cursor::new(b"hello".to_vec());
        root.replace_file("a/b/file.txt", &mut contents, false)
            .expect("write file");
        assert_eq!(
            root.entry_kind("a/b").expect("directory kind"),
            WorkspaceEntryKind::Directory
        );
        assert_eq!(
            root.entry_kind("a/b/file.txt").expect("file kind"),
            WorkspaceEntryKind::File
        );
    }

    #[test]
    fn bounded_names_fail_instead_of_truncating_and_can_list_empty_directories() {
        let workspace = TempDir::new().unwrap();
        let root = WorkspaceDir::open(workspace.path()).unwrap();
        assert!(root.list_names(0).unwrap().is_empty());
        fs::write(workspace.path().join("one"), b"1").unwrap();
        fs::create_dir(workspace.path().join("two")).unwrap();
        assert!(root.list_names(1).is_err());
        let mut names = root.list_names(2).unwrap();
        names.sort();
        assert_eq!(names, vec!["one", "two"]);
    }

    #[test]
    fn file_only_delete_refuses_a_substituted_directory() {
        let workspace = TempDir::new().unwrap();
        fs::create_dir(workspace.path().join("target")).unwrap();
        fs::write(workspace.path().join("target/sibling.txt"), b"keep").unwrap();
        let root = WorkspaceDir::open(workspace.path()).unwrap();
        assert!(root.remove_file("target").is_err());
        assert_eq!(
            fs::read(workspace.path().join("target/sibling.txt")).unwrap(),
            b"keep"
        );
        root.remove_file("target/sibling.txt").unwrap();
        assert!(workspace.path().join("target").is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn bounded_names_expose_links_for_validation_without_following_them() {
        let workspace = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        fs::write(outside.path().join("secret"), b"secret").unwrap();
        symlink(outside.path(), workspace.path().join("linked")).unwrap();
        let root = WorkspaceDir::open(workspace.path()).unwrap();
        assert_eq!(root.list_names(1).unwrap(), vec!["linked"]);
        assert!(root.entry_kind("linked").is_err());
        assert!(root.list(None).unwrap().is_empty());
    }

    #[test]
    fn atomic_replace_overwrites_an_existing_regular_file() {
        let workspace = TempDir::new().expect("workspace");
        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        let mut first = Cursor::new(b"first".to_vec());
        root.replace_file("file.txt", &mut first, false)
            .expect("first write");
        let mut second = Cursor::new(b"second".to_vec());
        root.replace_file("file.txt", &mut second, false)
            .expect("replacement write");
        assert_eq!(
            fs::read(workspace.path().join("file.txt")).unwrap(),
            b"second"
        );
    }

    #[cfg(windows)]
    #[test]
    fn file_permissions_update_windows_attributes_without_changing_contents() {
        let workspace = TempDir::new().expect("workspace");
        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        let path = workspace.path().join("memory.txt");
        fs::write(&path, b"private memory").unwrap();
        let original = fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);

        root.set_file_permissions("memory.txt", readonly).unwrap();
        let was_readonly = fs::metadata(&path).unwrap().permissions().readonly();
        // Restoring the attributes must work even when the file is now readonly.
        root.set_file_permissions("memory.txt", original).unwrap();

        assert!(was_readonly);
        assert!(!fs::metadata(&path).unwrap().permissions().readonly());
        assert_eq!(fs::read(&path).unwrap(), b"private memory");
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_junction_ancestors() {
        use std::process::Command;

        let workspace = TempDir::new().expect("workspace");
        let outside = TempDir::new().expect("outside");
        fs::write(outside.path().join("secret.txt"), b"outside").expect("outside secret");
        let junction = workspace.path().join("junction");
        let status = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(outside.path())
            .status()
            .expect("launch mklink");
        assert!(status.success(), "mklink /J failed with {status}");

        let root = WorkspaceDir::open(workspace.path()).expect("open workspace");
        assert!(root.open_dir("junction").is_err());
        assert!(root.open_file("junction/secret.txt").is_err());
        let mut permissions = fs::metadata(outside.path().join("secret.txt"))
            .unwrap()
            .permissions();
        permissions.set_readonly(true);
        assert!(root
            .set_file_permissions("junction/secret.txt", permissions)
            .is_err());
        assert!(!fs::metadata(outside.path().join("secret.txt"))
            .unwrap()
            .permissions()
            .readonly());
        let names = root
            .list(None)
            .expect("list root")
            .into_iter()
            .map(|entry| entry.name.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(!names.contains(&"junction".to_string()));
    }
}
