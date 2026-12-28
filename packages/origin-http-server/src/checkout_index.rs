//! The index of a workspace checkout, `.instafy/.git/index`, and its lock.
//!
//! The agent's and the person's git use that index too, and take its lock,
//! `index.lock`, without any lock of the server's. Git writes no owner into
//! the file, so a lock that is still there after a git died can be anybody's,
//! and the server may never remove one on a guess. So no git the server
//! starts takes that lock at all:
//!
//! - A command that writes the index runs on a copy. The server takes the
//!   lock itself, by making a folder at `index.lock`: any other git is
//!   refused there as by a lock of git's own. Git works on the copy in that
//!   folder. Once it has ended, the index that it put in place of the copy
//!   goes in place of the checkout's, and the folder goes, with the lock that
//!   a killed git left in it.
//! - A command that only reads takes no lock. `status` and `diff` would, to
//!   refresh the index: every git of the server's is told not to
//!   (`server_git_command`).
//!
//! In the folder are three files. The server that made it holds an `flock` on
//! `owner`, which the git child inherits: when another server gets that
//! `flock`, nothing that worked in the folder runs any more, and what was
//! left there can go. `copy` is the copy of the index as it was made. `index`,
//! which git is given, is a second name of that copy until git replaces it:
//! an `index` that is another file than `copy` is one that git wrote.
//!
//! When the checkout moves to another commit (`WorkspaceGit::move_branch`) or
//! goes to another branch (`WorkspaceGit::go_to`), its files change, then its
//! index and then its branch, all under one lock. A fourth file, `move`, names
//! the two commits, and such a branch, until that is done. A git that is killed
//! meanwhile has changed some of the files, and one of them in part. A server
//! that dies meanwhile leaves the branch behind. The next save would take either
//! for edits. So whoever finds that note ends the move, when git had done its
//! part of it, or takes all of it back. Until then nothing that a save read of
//! the files goes on the branch (`WorkspaceGit::ensure_not_moving`).
//!
//! A lock of git's is always a file, and all that the server ever removes at
//! `index.lock` is an empty folder, so it cannot remove a git's lock. Somebody
//! else may remove the folder while git runs, and the command fails then. When
//! all of it is gone git stops by itself, as when its own lock is removed.
//! When only the files are, git takes the index for an empty one and goes on.
//! So an `index` goes in place only while `copy` is beside it, and a branch
//! moves only when its index is in place.

use std::collections::HashSet;
use std::fs::{File, Metadata};
use std::io::{self, Read as _, Write as _};
use std::os::fd::{AsFd as _, BorrowedFd, OwnedFd};
use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
use std::os::unix::process::ExitStatusExt as _;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output};
use std::time::SystemTime;

use rustix::fs::{self as rfs, AtFlags, FileType, FlockOperation, Mode, OFlags};
use rustix::io::Errno;

use crate::git::{gone, is_folder, is_safe_git_rev, written_files};
use crate::publish::{has_saved_version, Publisher};
use crate::tree_merge::changed_paths;
use crate::workspace_fs::WorkspaceDir;
use crate::workspace_git::{zero_oid, WorkspaceGit};

const GIT_DIR: &str = ".instafy/.git";
const INDEX: &str = "index";
const LOCK: &str = "index.lock";
/// In the server's lock, the file whose `flock` says that it is in use.
const OWNER: &str = "owner";
/// What is in that file, for whoever looks. The server never reads it.
const NOTE: &[u8] = b"Instafy's workspace server holds this lock while it updates the index, \
and removes the folder itself.\n";
/// In the server's lock, the copy of the index as it was made. It is empty
/// where there was no index.
const COPY: &str = "copy";
/// In the server's lock, the commits between which the checkout moves, for as
/// long as it may be at neither. The first is all zeros when the branch has
/// none yet. The branch comes third when it goes to another one.
const MOVE: &str = "move";
/// How often a command looks again when the lock that it found went away
/// under it.
const TRIES: usize = 16;
const FOLDER: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
/// To open what may be anything: never through a link, and never waiting for
/// the other end of a pipe.
const UNKNOWN: OFlags = OFlags::NONBLOCK
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const CREATE: OFlags = OFlags::CREATE
    .union(OFlags::EXCL)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
/// What a file system answers that has no `flock`, or gives a file no second
/// name.
const UNSUPPORTED: [Errno; 5] = [
    Errno::NOLCK,
    Errno::NOTSUP,
    Errno::OPNOTSUPP,
    Errno::NOSYS,
    Errno::PERM,
];

/// The command of `args`, after any `-c name=value` before it, when it may
/// write the index. None when another option comes first: such a line runs
/// as it always has.
fn writer_in<'a>(args: &[&'a str]) -> Option<&'a str> {
    let mut rest = args;
    while let ["-c", _, tail @ ..] = rest {
        rest = tail;
    }
    let (command, options) = rest.split_first()?;
    let writes = match *command {
        // Each writes the index in its own process. A command that hands the
        // index to a git it starts, as `pull` and `stash` do, is not here:
        // that git could go on writing the copy once the command is gone.
        "add" | "rm" | "mv" | "reset" | "checkout" | "switch" | "restore" | "read-tree"
        | "update-index" | "commit" | "merge" | "write-tree" => true,
        // After `--` come paths, and a file may be named as an option is.
        "apply" => options
            .iter()
            .take_while(|option| **option != "--")
            .any(|option| ["--index", "--cached"].contains(option)),
        _ => false,
    };
    writes.then_some(*command)
}

/// What one command of the server's holds of a checkout's index from before
/// its git starts until that has ended: nothing, when it does not write the
/// index.
///
/// Dropped and not settled, as when git never started or how it ended is not
/// known, it leaves the lock as a server that died does. The lock goes at once
/// then if nothing runs under it any more, and otherwise when the next command
/// finds it.
#[derive(Default)]
pub(crate) struct IndexRun(Option<Writing>);

struct Writing {
    git_dir: GitDir,
    held: Held,
    /// Whether the command can run once more when it was killed before it
    /// changed the index.
    again: bool,
}

/// A command that may start, or the answer for one that may not start now.
pub(crate) enum Start {
    Run(IndexRun),
    /// Another process holds the lock on the index: what git answers then.
    Busy(Output),
}

impl IndexRun {
    /// For a git that is to run `args` on the own index of the checkout at
    /// `root` ([`crate::git::start_on_index`]). When it writes the index this
    /// takes the checkout's lock.
    pub(crate) fn start(root: &Path, args: &[&str]) -> io::Result<Start> {
        let Some(name) = writer_in(args) else {
            return Ok(Start::Run(Self::default()));
        };
        let git_dir = match GitDir::open(root) {
            Ok(git_dir) => git_dir,
            // Git says itself that there is no repository.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Start::Run(Self::default()));
            }
            Err(error) => return Err(error),
        };
        let held = match Held::take(&git_dir)? {
            Taken::Own(held) => held,
            Taken::Busy | Taken::Gone => return Ok(Start::Busy(busy_output(root))),
            Taken::Unsupported => return Ok(Start::Run(Self::default())),
        };
        let copied = held.copy_index(&git_dir);
        if matches!(copied, Ok(false)) {
            held.give_back(&git_dir);
            return Ok(Start::Run(Self::default()));
        }
        let run = Self(Some(Writing {
            git_dir,
            held,
            // A commit that was killed may have moved the branch already,
            // with nothing new in the index.
            again: name != "commit",
        }));
        // An error drops `run`, and the lock with it.
        copied?;
        Ok(Start::Run(run))
    }

    /// Says that git is about to move the checkout from the commit `from`
    /// (`None`: it has none yet) to `to`. [`Self::end`] moves the branch then,
    /// unless git goes to the branch `onto`, which is at `to`. False when there
    /// is no lock to do that under.
    pub(crate) fn moves(
        &self,
        from: Option<&str>,
        to: &str,
        onto: Option<&str>,
    ) -> io::Result<bool> {
        match &self.0 {
            Some(writing) => writing.held.note(from, to, onto).map(|()| true),
            None => Ok(false),
        }
    }

    /// For a git that writes the index, the copy that it is to write, and
    /// `owner`, which it is to keep open: as long as it or anything that it
    /// started runs, the lock is known to be in use, also when the server is
    /// gone.
    pub(crate) fn copy(&self) -> Option<(PathBuf, BorrowedFd<'_>)> {
        let Writing { git_dir, held, .. } = self.0.as_ref()?;
        Some((git_dir.lock().join(INDEX), held.owner.as_fd()))
    }

    /// [`Self::end`]. True when git should be asked once more: it was killed
    /// before any index of its own was in place.
    pub(crate) fn settle(self, status: ExitStatus) -> io::Result<bool> {
        let again = self.0.as_ref().is_some_and(|writing| writing.again);
        Ok(!self.end(status)? && again && status.signal().is_some())
    }

    /// Call this once git has ended with `status`: what it put in place of the
    /// copy goes in place of the index, as it would have from git's own lock,
    /// whether git succeeded or not, and the lock is given back. True when that
    /// changed the index; of a move of the checkout, when the checkout has
    /// moved ([`Held::finish`]).
    ///
    /// An index of git's that cannot go in is not thrown away: it stays in
    /// the folder, as a server that died leaves it, and goes in when the next
    /// command finds it.
    pub(crate) fn end(mut self, status: ExitStatus) -> io::Result<bool> {
        let Some(Writing { git_dir, held, .. }) = self.0.take() else {
            return Ok(false);
        };
        let killed = status.signal().is_some();
        let installed = if held.in_place(&git_dir)? {
            held.finish(&git_dir, status.code())
        } else {
            Err(Errno::NOENT.into())
        };
        let changed = match installed {
            Ok(changed) => {
                held.give_back(&git_dir);
                changed
            }
            // Somebody removed the lock, and what git wrote with it. Whatever
            // is at its path by now is another process's. A git that failed
            // has said why; one that succeeded does not know that its index
            // is gone.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if status.success() {
                    return Err(io::Error::other(
                        "the lock on the checkout's index was removed while git ran",
                    ));
                }
                false
            }
            Err(error) => return Err(error),
        };
        if killed && !changed {
            tracing::warn!(%status, "git was killed before it changed a checkout's index");
        }
        Ok(changed)
    }
}

impl Drop for IndexRun {
    fn drop(&mut self) {
        if let Some(Writing { git_dir, held, .. }) = self.0.take() {
            drop(held);
            recover(&git_dir);
        }
    }
}

/// What git answers when another process holds the lock on the index, for a
/// command the server does not start because it could not take the lock
/// itself. The callers wait and ask again on these words, as they do when git
/// says them.
fn busy_output(root: &Path) -> Output {
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let lock = root.join(GIT_DIR).join(LOCK);
    let stderr = format!(
        "fatal: Unable to create '{}': File exists.\n\n\
         Another git process seems to be running in this repository.\n",
        lock.display()
    );
    Output {
        status: ExitStatus::from_raw(128 << 8),
        stdout: Vec::new(),
        stderr: stderr.into_bytes(),
    }
}

/// Whether both are of one file.
fn same(one: &rfs::Stat, other: &rfs::Stat) -> bool {
    (one.st_dev, one.st_ino) == (other.st_dev, other.st_ino)
}

/// What is at `name` in `folder`. A link there is not followed.
fn stat_at(folder: &OwnedFd, name: &str) -> io::Result<Option<rfs::Stat>> {
    match rfs::statat(folder, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(found) => Ok(Some(found)),
        Err(Errno::NOENT) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// [`stat_at`], when a file is there.
fn file_at(folder: &OwnedFd, name: &str) -> io::Result<Option<rfs::Stat>> {
    let is_file = |mode| FileType::from_raw_mode(mode) == FileType::RegularFile;
    Ok(stat_at(folder, name)?.filter(|found| is_file(found.st_mode)))
}

/// Opens what is at `name` in `folder`, to read it. A link there is nothing.
fn open_at(folder: &OwnedFd, name: &str) -> io::Result<Option<File>> {
    match rfs::openat(folder, name, OFlags::RDONLY | UNKNOWN, Mode::empty()) {
        Ok(file) => Ok(Some(File::from(file))),
        Err(Errno::NOENT | Errno::LOOP) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// A checkout's repository folder, opened without following a link.
struct GitDir {
    /// Closed in every process that the server starts, as each descriptor
    /// here but that of `owner` in the git that the lock was taken for.
    fd: OwnedFd,
    /// The checkout, by a path that holds in any folder.
    root: PathBuf,
}

impl GitDir {
    fn open(root: &Path) -> io::Result<Self> {
        let dir = WorkspaceDir::open(root)?.open_dir(GIT_DIR)?;
        Ok(Self {
            fd: rustix::io::fcntl_dupfd_cloexec(dir.duplicate_fd()?, 0)?,
            root: std::path::absolute(root)?,
        })
    }

    /// The lock's path as git is to find it.
    fn lock(&self) -> PathBuf {
        self.root.join(GIT_DIR).join(LOCK)
    }
}

/// What came of a try to take the lock on a checkout's index.
enum Taken {
    Own(Held),
    /// Another process holds the lock, or what is at its path is unknown.
    Busy,
    /// What was at its path went meanwhile, or gave way to another's.
    Gone,
    /// The file system has no `flock`, so a lock left behind could never be
    /// told from one in use: the command runs as git runs it, on the index
    /// itself.
    Unsupported,
}

/// The lock on a checkout's index while this process holds it: the folder at
/// `index.lock`, by the `flock` on `owner` in it.
struct Held {
    folder: OwnedFd,
    owner: File,
}

/// A move of the checkout that git had been asked for.
struct Noted {
    /// `None` when the branch had no commit yet.
    from: Option<String>,
    to: String,
    /// The branch that git goes to, from another one.
    onto: Option<String>,
    /// When: every file that git made for it is newer.
    since: SystemTime,
}

impl Held {
    /// Takes the lock, making the folder when there is none. It waits for
    /// nobody.
    fn take(git_dir: &GitDir) -> io::Result<Taken> {
        for _ in 0..TRIES {
            let made = match rfs::mkdirat(&git_dir.fd, LOCK, Mode::from_raw_mode(0o700)) {
                Ok(()) => true,
                Err(Errno::EXIST) => false,
                Err(error) => return Err(error.into()),
            };
            match Self::open(git_dir, made) {
                Ok(Taken::Gone) => {}
                Ok(Taken::Own(held)) => return Ok(Taken::Own(held)),
                refused => {
                    // A folder that this call made in vain goes again, unless
                    // another server has its `owner` in it by now.
                    if made {
                        let _ = rfs::unlinkat(&git_dir.fd, LOCK, AtFlags::REMOVEDIR);
                    }
                    return refused;
                }
            }
        }
        Ok(Taken::Busy)
    }

    /// Takes the lock whose folder is at `index.lock`, which the caller may
    /// have `made` just now, if no process holds it. What a server that is
    /// gone left in the folder is dealt with then.
    fn open(git_dir: &GitDir, made: bool) -> io::Result<Taken> {
        let folder = match rfs::openat(&git_dir.fd, LOCK, FOLDER, Mode::empty()) {
            Ok(folder) => folder,
            Err(Errno::NOENT) => return Ok(Taken::Gone),
            // A git's lock, a link, or something unknown.
            Err(Errno::NOTDIR | Errno::LOOP) => return Ok(Taken::Busy),
            Err(error) => return Err(error.into()),
        };
        // For writing too: on NFS an exclusive `flock` is granted on no other
        // descriptor.
        let private = Mode::from_raw_mode(0o600);
        let open = |how| rfs::openat(&folder, OWNER, OFlags::RDWR | how, private);
        let (owner, new) = match open(CREATE) {
            Err(Errno::EXIST) => (open(UNKNOWN), false),
            owner => (owner, true),
        };
        let owner = match owner {
            Ok(owner) => File::from(owner),
            // The folder went. While it goes, macOS answers EINVAL.
            Err(Errno::NOENT | Errno::INVAL) => return Ok(Taken::Gone),
            // A link, a folder or a socket.
            Err(Errno::LOOP | Errno::ISDIR | Errno::NXIO | Errno::OPNOTSUPP) => {
                return Ok(Taken::Busy);
            }
            Err(error) => return Err(error.into()),
        };
        if !owner.metadata()?.is_file() {
            return Ok(Taken::Busy);
        }
        match lock_exclusive(&owner) {
            Ok(()) => {}
            Err(Errno::WOULDBLOCK) => return Ok(Taken::Busy),
            Err(error) if UNSUPPORTED.contains(&error) => {
                if new {
                    let _ = rfs::unlinkat(&folder, OWNER, AtFlags::empty());
                }
                // Where another process made either of them, it may be at work
                // on the index.
                let alone = made && new;
                return Ok(if alone {
                    Taken::Unsupported
                } else {
                    Taken::Busy
                });
            }
            Err(error) => return Err(error.into()),
        }
        let held = Self { folder, owner };
        // Whoever held the lock may have given it back since the folder was
        // opened, and another process may have taken it.
        if !held.in_place(git_dir)? {
            return Ok(Taken::Gone);
        }
        // From here the lock is this process's own. An `owner` that was there
        // may be a second name of somebody's file, and stays as it is.
        if new {
            let _ = (&held.owner).write_all(NOTE);
        }
        let installed = match unless_gone(held.finish(git_dir, None)) {
            Ok(installed) => installed,
            Err(error) => {
                tracing::warn!(%error, "what a server left of a checkout cannot be put right yet");
                return Ok(Taken::Busy);
            }
        };
        if held.clear()? || installed {
            tracing::warn!("cleared the lock that a server left on a checkout's index");
        }
        Ok(Taken::Own(held))
    }

    /// Whether the folder is still the one at `index.lock`, and `owner` still
    /// the file of that name in it.
    fn in_place(&self, git_dir: &GitDir) -> io::Result<bool> {
        let (folder, owner) = (rfs::fstat(&self.folder)?, rfs::fstat(&self.owner)?);
        Ok(
            stat_at(&git_dir.fd, LOCK)?.is_some_and(|found| same(&found, &folder))
                && stat_at(&self.folder, OWNER)?.is_some_and(|found| same(&found, &owner)),
        )
    }

    /// Copies the checkout's index into the folder, when there is one. The
    /// index is opened without following a link and must be a file. The copy
    /// has its permissions and its modification time: git reads a file again
    /// only where the index is no newer than what it holds for that file, so
    /// a copy dated now would hide an edit made just after the index was
    /// written. False where the file system gives a file no second name.
    fn copy_index(&self, git_dir: &GitDir) -> io::Result<bool> {
        let index = match rfs::openat(&git_dir.fd, INDEX, OFlags::RDONLY | UNKNOWN, Mode::empty()) {
            Ok(index) => File::from(index),
            Err(Errno::NOENT) => {
                self.make_copy()?;
                return Ok(true);
            }
            Err(error) => return Err(error.into()),
        };
        let found = index.metadata()?;
        if !found.is_file() {
            return Err(io::Error::other("the checkout's index is not a file"));
        }
        let mut copy = self.make_copy()?;
        io::copy(&mut &index, &mut copy)?;
        copy.set_permissions(found.permissions())?;
        copy.set_modified(found.modified()?)?;
        // Only now, so that a part of a copy is never called `index`.
        match give_second_name(&self.folder) {
            Ok(()) => Ok(true),
            Err(error) if UNSUPPORTED.contains(&error) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// Makes `copy` in the folder, as an empty file.
    fn make_copy(&self) -> io::Result<File> {
        let private = Mode::from_raw_mode(0o600);
        let copy = rfs::openat(&self.folder, COPY, OFlags::WRONLY | CREATE, private)?;
        Ok(File::from(copy))
    }

    /// Notes that the checkout is about to move from `from` to `to`.
    fn note(&self, from: Option<&str>, to: &str, onto: Option<&str>) -> io::Result<()> {
        let from = from.map_or_else(|| zero_oid(to), str::to_string);
        let private = Mode::from_raw_mode(0o600);
        let note = rfs::openat(&self.folder, MOVE, OFlags::WRONLY | CREATE, private)?;
        let onto = onto.map_or_else(String::new, |onto| format!(" {onto}"));
        File::from(note).write_all(format!("{from} {to}{onto}").as_bytes())
    }

    /// What [`Self::note`] noted. `None` when there is no note, or only a part
    /// of one, before git was started, or somebody else's.
    fn noted(&self) -> io::Result<Option<Noted>> {
        let Some(note) = open_at(&self.folder, MOVE)? else {
            return Ok(None);
        };
        let since = note.metadata()?.modified()?;
        let mut text = Vec::new();
        note.take(8192).read_to_end(&mut text)?;
        let text = String::from_utf8_lossy(&text);
        let mut words = text.split(' ').map(str::to_string);
        let (from, to, onto) = (words.next(), words.next(), words.next());
        let commits = from.zip(to).filter(|(from, to)| {
            is_safe_git_rev(from) && is_safe_git_rev(to) && from.len() == to.len()
        });
        Ok(commits.map(|(from, to)| Noted {
            from: Some(from).filter(|from| *from != zero_oid(from)),
            to,
            onto,
            since,
        }))
    }

    /// Puts what git did in place, and says whether that was an index.
    ///
    /// Of a move of the checkout, that is all of it or nothing. Git writes its
    /// index when it has changed all the files. Then that index goes in and the
    /// branch follows, unless git has gone to another one, its last step. When
    /// git wrote none, or when the branch did not follow, the index and the files
    /// go back to what they were. Not when git refused, for an edit that is in
    /// the way: it changed nothing then, and a file that is missing is one that
    /// somebody removed. Whoever finds the lock of a server that died at any
    /// point of this does it again, but does not know the exit `code` that git
    /// ended with: such a file comes back then.
    fn finish(&self, git_dir: &GitDir, code: Option<i32>) -> io::Result<bool> {
        let Some(noted) = self.noted()? else {
            return self.install(git_dir);
        };
        let git = WorkspaceGit::new(&git_dir.root, None);
        let written = self.has_installed(git_dir)? || unless_gone(self.install(git_dir))?;
        if !written && code.is_some_and(|code| code != 0) {
            return Ok(false);
        }
        let (from, to) = (noted.from.as_deref(), noted.to.as_str());
        let moved = written
            && match &noted.onto {
                Some(_) if code == Some(0) => true,
                Some(onto) => git.has_gone(onto, from, to).map_err(io::Error::other)?,
                None => git.move_head(from, to).map_err(io::Error::other)?,
            };
        if !moved {
            if written {
                self.uninstall(git_dir)?;
            }
            take_back(&git, &noted).map_err(io::Error::other)?;
        }
        Ok(moved)
    }

    /// Puts the index that git wrote in place of the checkout's, and says
    /// whether there was one. Git writes each new index beside the old one
    /// and renames it into place, so `index` is then no longer the file that
    /// was copied. The copy itself never goes in: the checkout's index still
    /// is what was copied, and a copy that a computer lost power over may not
    /// be whole.
    ///
    /// When `index` or `copy` is not there, that is an error of the kind
    /// `NotFound`. Somebody may be removing the lock then, and an `index`
    /// without its `copy` never goes in: git takes an index that is not there
    /// for an empty one, and may have begun from that.
    fn install(&self, git_dir: &GitDir) -> io::Result<bool> {
        let Some(copy) = file_at(&self.folder, COPY)? else {
            return Err(Errno::NOENT.into());
        };
        match file_at(&self.folder, INDEX)? {
            // There was no index, and git wrote none.
            None if copy.st_size == 0 => Ok(false),
            None => Err(Errno::NOENT.into()),
            Some(index) if same(&copy, &index) => Ok(false),
            // No other git writes the checkout's index while the folder is
            // there.
            Some(_) => match rfs::renameat(&self.folder, INDEX, &git_dir.fd, INDEX) {
                Ok(()) => Ok(true),
                // The folder went. While it goes, macOS answers EINVAL.
                Err(Errno::INVAL) => Err(Errno::NOENT.into()),
                Err(error) => Err(error.into()),
            },
        }
    }

    /// Whether the index that git wrote is in place: there is none in the
    /// folder, and the checkout's is not what was copied any more.
    fn has_installed(&self, git_dir: &GitDir) -> io::Result<bool> {
        if file_at(&self.folder, INDEX)?.is_some() {
            return Ok(false);
        }
        let read = |mut file: File| {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes).map(|_| bytes)
        };
        let copy = open_at(&self.folder, COPY)?.map(read).transpose()?;
        let now = open_at(&git_dir.fd, INDEX)?.map(read).transpose()?;
        Ok(copy.is_some() && now.is_some() && copy != now)
    }

    /// Puts the index back that was copied.
    fn uninstall(&self, git_dir: &GitDir) -> io::Result<()> {
        // Empty where there was none.
        let none = file_at(&self.folder, COPY)?.is_some_and(|copy| copy.st_size == 0);
        Ok(if none {
            rfs::unlinkat(&git_dir.fd, INDEX, AtFlags::empty())
        } else {
            rfs::renameat(&self.folder, COPY, &git_dir.fd, INDEX)
        }?)
    }

    /// Removes what is in the folder beside `owner`, the lock that a killed
    /// git left too, and says whether anything was there. The note goes first:
    /// without what follows it, it would say that nothing was moved.
    fn clear(&self) -> io::Result<bool> {
        let mut found = false;
        for name in [MOVE, INDEX, COPY, LOCK] {
            match rfs::unlinkat(&self.folder, name, AtFlags::empty()) {
                Ok(()) => found = true,
                Err(Errno::NOENT) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(found)
    }

    /// Gives the lock back: what is in the folder goes, `owner` last, and
    /// then the folder.
    fn give_back(self, git_dir: &GitDir) {
        let given = (move || -> io::Result<()> {
            self.clear()?;
            rfs::unlinkat(&self.folder, OWNER, AtFlags::empty())?;
            // On NFS a file that is open stays in its folder under another
            // name.
            drop(self.owner);
            match rfs::unlinkat(&git_dir.fd, LOCK, AtFlags::REMOVEDIR) {
                Ok(()) | Err(Errno::NOENT) => Ok(()),
                // Another server has its `owner` in the folder already.
                Err(Errno::NOTEMPTY) if file_at(&self.folder, OWNER)?.is_some() => Ok(()),
                Err(error) => Err(error.into()),
            }
        })();
        if let Err(error) = given {
            tracing::warn!(%error, "could not remove the lock on a checkout's index yet");
        }
    }
}

/// Puts the files of a checkout back as they were before a git changed some of
/// them for the move that was `noted`. The index is the one of that time.
///
/// Git makes a file anew where it changes one. So one that was there before,
/// or that is not what git writes, is somebody's edit, and stays.
fn take_back(git: &WorkspaceGit<'_>, noted: &Noted) -> anyhow::Result<()> {
    let base = match &noted.from {
        Some(from) => from.clone(),
        None => git.empty_tree()?,
    };
    let mut paths = changed_paths(git, &base, &noted.to)?;
    // What was staged as `to` has it was in the folder already, or gone from
    // it, and git left it alone.
    let mut staged = vec!["diff-index", "--cached", "--name-only", "--no-renames"];
    staged.extend(["-z", &base]);
    let staged = git.bytes(&staged)?;
    let staged: HashSet<&[u8]> = staged.split(|byte| *byte == 0).collect();
    paths.retain(|path| !staged.contains(path.as_bytes()));
    let (root, workspace) = (git.root(), WorkspaceDir::open(git.root())?);
    let made = |path: &&String| {
        let file = std::fs::symlink_metadata(root.join(path));
        let made = file.and_then(|file| file.created().or_else(|_| file.modified()));
        made.is_ok_and(|made| made >= noted.since)
    };
    let made: Vec<String> = paths.iter().filter(made).cloned().collect();
    // Under the names of one tree at a time, as a disk can take `a.md` and
    // `A.md` for one file. A part of an old file is there when an earlier try
    // to put it back was cut off too.
    for tree in [&noted.to, &base] {
        let files = git.tree_entries(tree, &made)?;
        // A submodule is a folder here, and one with nothing in it is no edit.
        let is_file = |path: &&String| files.get(*path).is_some_and(|file| file.kind == "blob");
        let names: Vec<String> = made.iter().filter(is_file).cloned().collect();
        let whole = written_files(git, tree, &names)?;
        for path in &names {
            if !gone(root, path) && is_or_begins(&root.join(path), &whole.path().join(path))? {
                workspace.remove_file(path)?;
            }
        }
    }
    // Then what is not there: what git had removed, and what has just gone.
    // The files of a folder are in the list themselves.
    let old = git.tree_entries(&base, &paths)?;
    paths.retain(|path| {
        has_saved_version(&old, path) && (gone(root, path) || is_folder(root, path))
    });
    Publisher::write_worktree_versions(git, &base, &paths)
}

/// Whether the file `found` is `whole`, or as much of it as a git had written
/// that was killed. The system takes a file in whole pages. Not when somebody
/// has emptied it, to write it anew, or writes to it just now.
fn is_or_begins(found: &Path, whole: &Path) -> io::Result<bool> {
    // The folder that `whole` is in may not hold two names that differ in their
    // case, or a very long one.
    let (kind, Ok(wanted)) = (found.symlink_metadata()?, whole.symlink_metadata()) else {
        return Ok(false);
    };
    if kind.is_symlink() && wanted.is_symlink() {
        return Ok(std::fs::read_link(found)? == std::fs::read_link(whole)?);
    }
    let runs = |file: &Metadata| file.permissions().mode() & 0o100 != 0;
    if !kind.is_file() || !wanted.is_file() || runs(&kind) != runs(&wanted) {
        return Ok(false);
    }
    let (bytes, whole) = (std::fs::read(found)?, std::fs::read(whole)?);
    #[cfg(test)]
    crate::test_support::while_copying(found);
    let changed = |file: &Metadata| (file.ino(), file.ctime(), file.ctime_nsec());
    let edited = changed(&found.symlink_metadata()?) != changed(&kind);
    // Git writes to a file as soon as it has made it.
    let made = kind.created().or_else(|_| kind.modified())?;
    let at_once = |later| later < std::time::Duration::from_millis(20);
    let emptied = bytes.is_empty() && !kind.modified()?.duration_since(made).is_ok_and(at_once);
    let begins = !emptied && bytes.len() % 4096 == 0 && whole.starts_with(&bytes);
    Ok(!edited && (begins || bytes == whole))
}

/// False where what was to be done failed since something is not there.
fn unless_gone(done: io::Result<bool>) -> io::Result<bool> {
    match done {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        done => done,
    }
}

/// Takes the `flock` on `owner`, if nobody has it.
fn lock_exclusive(owner: &File) -> rustix::io::Result<()> {
    #[cfg(test)]
    crate::test_support::ask_file_system()?;
    rustix::io::retry_on_intr(|| rfs::flock(owner, FlockOperation::NonBlockingLockExclusive))
}

/// Makes `index` a second name of `copy` in `folder`.
fn give_second_name(folder: &OwnedFd) -> rustix::io::Result<()> {
    #[cfg(test)]
    crate::test_support::ask_file_system()?;
    rfs::linkat(folder, COPY, folder, INDEX, AtFlags::empty())
}

/// [`recover`] for the checkout at `root`. A command that writes the index
/// does this itself when it finds the lock. A server does it at its start
/// too, since the agent's git cannot, and so does what writes the index
/// without a command.
///
/// False when the checkout was on its way to another commit, by a server that
/// is gone or by one that is still at it: whatever was read of the files until
/// now can be of either commit.
pub(crate) fn recover_checkout(root: &Path) -> bool {
    let Ok(git_dir) = GitDir::open(root) else {
        return true;
    };
    let moving = std::fs::symlink_metadata(git_dir.lock().join(MOVE)).is_ok();
    recover(&git_dir);
    !moving
}

/// Clears the lock that a server which is gone left at `index.lock`: what its
/// git wrote goes in place of the index, a move of the checkout ends or is
/// taken back ([`Held::finish`]), and the folder goes. Anything else there is
/// another process's, in use or not, or unknown, and nothing is touched then.
/// It never waits.
fn recover(git_dir: &GitDir) {
    match Held::open(git_dir, false) {
        Ok(Taken::Own(held)) => held.give_back(git_dir),
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(%error, "could not clear the lock on a checkout's index");
        }
    }
}

#[cfg(test)]
#[path = "checkout_index_tests.rs"]
mod tests;
