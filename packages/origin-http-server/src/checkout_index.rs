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
//!   folder. Once it has been reaped, the index that it put in place of the
//!   copy goes in place of the checkout's, and the folder goes, with the lock
//!   that a killed git left in it.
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
//! A lock of git's is always a file, and all that the server ever removes at
//! `index.lock` is an empty folder, so it cannot remove a git's lock. Somebody
//! else may remove the folder while git runs, and the command fails then. When
//! all of it is gone git stops by itself, as when its own lock is removed.
//! When only the files are, git takes the index for an empty one and goes on,
//! even to move the branch. So an `index` goes in place only while `copy` is
//! beside it. And a checkout that follows others gets its index first, and its
//! branch in a command of its own after that (`WorkspaceGit::move_branch`).
//!
//! An index of the server's own, a temporary one in a folder made for one
//! operation, is used by one git at a time. The lock that a killed git left
//! on such an index is that git's, and goes.

use std::fs::File;
use std::io::{self, Write as _};
use std::os::fd::{AsFd as _, BorrowedFd, OwnedFd};
use std::os::unix::process::ExitStatusExt as _;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output};

use rustix::fs::{self as rfs, AtFlags, FileType, FlockOperation, Mode, OFlags};
use rustix::io::Errno;

use crate::workspace_fs::WorkspaceDir;

const GIT_DIR: &str = ".instafy/.git";
const INDEX: &str = "index";
const LOCK: &str = "index.lock";
/// In the server's lock, the file whose `flock` says that it is in use.
const OWNER: &str = "owner";
/// What is in that file, for whoever looks. The server never reads it.
const NOTE: &[u8] = b"Instafy's workspace server holds this lock while it updates the index, \
and removes the folder itself.\n";
/// In the server's lock, the copy of the index as it was made. It is empty
/// where there was no index, or where the copy has no second name.
const COPY: &str = "copy";
/// How much of an index is read at once where the system copies no file by
/// itself.
const COPY_PIECE: usize = 1 << 20;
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
/// What `flock` answers where the file system has no such lock.
const NO_FLOCK: [Errno; 4] = [Errno::NOLCK, Errno::NOTSUP, Errno::OPNOTSUPP, Errno::NOSYS];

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

/// Whether a git that ended with `status` died by a signal it does not clean
/// up after, so that the locks it held are still there. On INT, HUP, TERM,
/// QUIT and PIPE git removes its lock files before it dies.
fn died_leaving_locks(status: &ExitStatus) -> bool {
    use rustix::process::Signal;
    let cleaned_up = [
        Signal::INT,
        Signal::HUP,
        Signal::TERM,
        Signal::QUIT,
        Signal::PIPE,
    ];
    status
        .signal()
        .is_some_and(|signal| !cleaned_up.iter().any(|caught| caught.as_raw() == signal))
}

/// What one git process of the server's does with an index, from before it
/// starts until it has been reaped.
pub(crate) struct IndexRun(Kind);

enum Kind {
    /// Nothing to prepare or settle.
    Plain,
    Write {
        lock: OwnLock,
        /// Whether the command can run once more when it was killed before
        /// it changed the index.
        again: bool,
    },
    /// An index of the server's own, for the repository at `git_dir`.
    Private { index: PathBuf, git_dir: PathBuf },
}

/// A command that may start, or the answer for one that may not start now.
pub(crate) enum Start {
    Run(IndexRun),
    /// Another process holds the lock on the index: what git answers then.
    Busy(Output),
}

impl IndexRun {
    /// For a command that names no index, in a repository only the server
    /// uses.
    pub(crate) fn plain() -> Self {
        Self(Kind::Plain)
    }

    /// For a command on `index`, a file only the server uses, of the
    /// repository at `git_dir`.
    pub(crate) fn private(index: &Path, git_dir: PathBuf) -> Self {
        Self(Kind::Private {
            index: index.to_path_buf(),
            git_dir,
        })
    }

    /// For `args` on the own index of the checkout at `root`. A command that
    /// writes the index holds the checkout's lock from here until
    /// [`Self::settle`].
    pub(crate) fn checkout(root: &Path, args: &[&str]) -> io::Result<Start> {
        let Some(command) = writer_in(args) else {
            return Ok(Start::Run(Self(Kind::Plain)));
        };
        let git_dir = match GitDir::open(root) {
            Ok(git_dir) => git_dir,
            // Git says itself that there is no repository.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Start::Run(Self(Kind::Plain)));
            }
            Err(error) => return Err(error),
        };
        let mut held = match Held::take(&git_dir)? {
            Taken::Own(held) => held,
            Taken::Busy | Taken::Gone => return Ok(Start::Busy(busy_output(root))),
            Taken::Unsupported => return Ok(Start::Run(Self(Kind::Plain))),
        };
        if let Err(error) = held.copy_index(&git_dir) {
            // Another server may be at work in the folder by now.
            if held.in_place(&git_dir).unwrap_or(false) {
                held.give_back(&git_dir);
            }
            return Err(error);
        }
        Ok(Start::Run(Self(Kind::Write {
            lock: OwnLock {
                git_dir,
                held: Some(held),
            },
            // A commit that was killed may have moved the branch already,
            // with nothing new in the index.
            again: command != "commit",
        })))
    }

    /// For a command that writes the checkout's index, the copy that it is
    /// to write, and `owner` of the server's lock, which the git child keeps
    /// open: as long as that git or anything it started runs, the lock is
    /// known to be in use, also when the server is gone.
    pub(crate) fn copy(&self) -> Option<(PathBuf, BorrowedFd<'_>)> {
        let Kind::Write { lock, .. } = &self.0 else {
            return None;
        };
        let owner = lock.held.as_ref()?.owner.as_fd();
        Some((lock.git_dir.path.join(LOCK).join(INDEX), owner))
    }

    /// Call this once the git child has been reaped, with the status it ended
    /// with, or when it never started (`None`), and never while it may still
    /// run: what git made of the index goes in place, and the server's lock
    /// goes. True when git should be asked once more: it was killed before
    /// any index of its own was in place.
    ///
    /// When this is not called, the lock stays until it is known that nothing
    /// runs under it ([`OwnLock`]'s `Drop`).
    pub(crate) fn settle(self, ended: Option<&ExitStatus>) -> io::Result<bool> {
        let killed = ended.is_some_and(died_leaving_locks);
        match self.0 {
            Kind::Plain => Ok(false),
            Kind::Write { lock, again } => {
                let succeeded = ended.is_some_and(ExitStatus::success);
                let unchanged = !lock.settle(succeeded)? && killed;
                if let (true, Some(status)) = (unchanged, ended) {
                    tracing::warn!(%status, "git was killed before it changed a checkout's index");
                }
                Ok(unchanged && again)
            }
            Kind::Private { index, git_dir } => {
                if killed {
                    remove_private_lock(&index, &git_dir);
                }
                Ok(false)
            }
        }
    }
}

/// What git prints and exits with when another process holds the lock on
/// the index, for a command the server does not start because it could not
/// take the lock itself. The callers wait and ask again on these words, as
/// they do when git says them.
fn busy_output(root: &Path) -> Output {
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let lock = root.join(GIT_DIR).join(LOCK);
    let stderr = format!(
        "fatal: Unable to create '{}': File exists.\n\n\
         Another git process seems to be running in this repository, e.g.\n\
         an editor opened by 'git commit'. Please make sure all processes\n\
         are terminated then try again. If it still fails, a git process\n\
         may have crashed in this repository earlier:\n\
         remove the file manually to continue.\n",
        lock.display()
    );
    Output {
        status: ExitStatus::from_raw(128 << 8),
        stdout: Vec::new(),
        stderr: stderr.into_bytes(),
    }
}

/// Removes the lock that a killed git left on `index`. Only the server uses
/// that index, for one git at a time, so the lock can be nobody else's. No
/// such index is in the folder of the repository at `git_dir` itself, where
/// the repository's own index is, which other programs lock too. So nothing
/// is removed there, whatever the index is called: a disk that ignores case
/// takes more than one name for the repository's own.
fn remove_private_lock(index: &Path, git_dir: &Path) {
    let (Some(folder), Some(name)) = (index.parent(), index.file_name()) else {
        return;
    };
    let Ok(folder) = rfs::open(folder, FOLDER, Mode::empty()) else {
        return;
    };
    if !differs(&folder, git_dir) {
        return;
    }
    let mut lock = name.to_os_string();
    lock.push(".lock");
    if rfs::unlinkat(&folder, &lock, AtFlags::empty()).is_ok() {
        let index = index.display();
        tracing::warn!(%index, "removed the lock that a killed git left on a temporary index");
    }
}

/// Whether `folder` is known to be another folder than the one at `path`.
fn differs(folder: &OwnedFd, path: &Path) -> bool {
    match (rfs::fstat(folder), rfs::stat(path)) {
        (Ok(one), Ok(other)) => !same(&one, &other),
        _ => false,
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

/// A checkout's repository folder, opened without following a link.
struct GitDir {
    /// Closed in every process that the server starts, as each descriptor
    /// here but that of `owner` in the git that the lock was taken for.
    fd: OwnedFd,
    /// The folder as git is to find it.
    path: PathBuf,
}

impl GitDir {
    fn open(root: &Path) -> io::Result<Self> {
        let dir = WorkspaceDir::open(root)?.open_dir(GIT_DIR)?;
        Ok(Self {
            fd: rustix::io::fcntl_dupfd_cloexec(dir.duplicate_fd()?, 0)?,
            path: std::path::absolute(root)?.join(GIT_DIR),
        })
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
    /// The copy as it was made, held open so that no later file gets its
    /// inode number. `None` until it is made.
    copy: Option<File>,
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
            Err(error) if NO_FLOCK.contains(&error) => {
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
        let held = Self {
            folder,
            owner,
            copy: None,
        };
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
        let installed = match held.install(git_dir) {
            Ok(installed) => installed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => {
                tracing::warn!(%error, "the index that a server left cannot go in place yet");
                return Ok(Taken::Busy);
            }
        };
        if held.clear()? || installed {
            #[cfg(test)]
            crate::test_support::note_index_lock_recovery();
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
    /// written.
    fn copy_index(&mut self, git_dir: &GitDir) -> io::Result<()> {
        let index = match rfs::openat(&git_dir.fd, INDEX, OFlags::RDONLY | UNKNOWN, Mode::empty()) {
            Ok(index) => File::from(index),
            Err(Errno::NOENT) => {
                self.copy = Some(self.make_copy()?);
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        let found = index.metadata()?;
        if !found.is_file() {
            return Err(io::Error::other("the checkout's index is not a file"));
        }
        let mut copy = self.make_copy()?;
        #[cfg(test)]
        crate::test_support::while_copying(&git_dir.path.join(LOCK).join(COPY));
        io::copy(
            &mut io::BufReader::with_capacity(COPY_PIECE, &index),
            &mut copy,
        )?;
        copy.set_permissions(found.permissions())?;
        copy.set_modified(found.modified()?)?;
        // Only now, so that a part of a copy is never called `index`. Where
        // the file system makes no second name, the copy is renamed, and an
        // empty file takes its place. A server that finds the two takes the
        // copy for an index of git's and puts it in. That changes nothing,
        // unless the computer lost power before all of the copy was written,
        // which is accepted there.
        if rfs::linkat(&self.folder, COPY, &self.folder, INDEX, AtFlags::empty()).is_err() {
            rfs::renameat(&self.folder, COPY, &self.folder, INDEX)?;
            self.make_copy()?;
        }
        self.copy = Some(copy);
        Ok(())
    }

    /// Makes `copy` in the folder, as an empty file.
    fn make_copy(&self) -> io::Result<File> {
        let private = Mode::from_raw_mode(0o600);
        let copy = rfs::openat(&self.folder, COPY, OFlags::WRONLY | CREATE, private)?;
        Ok(File::from(copy))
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
        let Some(beside) = file_at(&self.folder, COPY)? else {
            return Err(Errno::NOENT.into());
        };
        let copy = match &self.copy {
            Some(copy) => rfs::fstat(copy)?,
            // A server that is gone left its copy under this name.
            None => beside,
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

    /// Removes what is in the folder beside `owner`, the lock that a killed
    /// git left too, and says whether anything was there.
    fn clear(&self) -> io::Result<bool> {
        let mut found = false;
        for name in [INDEX, COPY, LOCK] {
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
    fn give_back(mut self, git_dir: &GitDir) {
        // Closed first, as `owner` is before the folder goes: on NFS a file
        // that is open stays in its folder under another name.
        self.copy = None;
        let given = (move || -> io::Result<()> {
            self.clear()?;
            rfs::unlinkat(&self.folder, OWNER, AtFlags::empty())?;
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

/// Takes the `flock` on `owner`, if nobody has it.
fn lock_exclusive(owner: &File) -> rustix::io::Result<()> {
    #[cfg(test)]
    crate::test_support::before_flock()?;
    rustix::io::retry_on_intr(|| rfs::flock(owner, FlockOperation::NonBlockingLockExclusive))
}

/// The lock on a checkout's index for one command, with the copy that git
/// works on.
struct OwnLock {
    git_dir: GitDir,
    /// `None` once the lock is settled.
    held: Option<Held>,
}

impl OwnLock {
    /// Only once the git child has been reaped, or when it never started.
    /// What git put in place of the copy goes in place of the index, as it
    /// would have from git's own lock, whether git succeeded or not, and the
    /// lock is given back. True when an index went in.
    ///
    /// An index of git's that cannot go in is not thrown away: it stays in
    /// the folder, as a server that died leaves it, and goes in when the next
    /// command finds it.
    fn settle(mut self, succeeded: bool) -> io::Result<bool> {
        let Some(held) = self.held.take() else {
            return Ok(false);
        };
        let installed = if held.in_place(&self.git_dir)? {
            held.install(&self.git_dir)
        } else {
            Err(Errno::NOENT.into())
        };
        match installed {
            Ok(installed) => {
                held.give_back(&self.git_dir);
                Ok(installed)
            }
            // Somebody removed the lock, and what git wrote with it. Whatever
            // is at its path by now is another process's. A git that failed
            // has said why; one that succeeded does not know that its index
            // is gone.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if succeeded {
                    return Err(io::Error::other(
                        "the lock on the checkout's index was removed while git ran",
                    ));
                }
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }
}

impl Drop for OwnLock {
    /// Not settled: after a panic, or when the end of the git child is not
    /// known. Nothing is removed here that a git still running may use. The
    /// lock is let go of, and goes at once only if nothing runs under it any
    /// more; otherwise the next command that finds it removes it, once that
    /// is so.
    fn drop(&mut self) {
        if let Some(held) = self.held.take() {
            drop(held);
            recover(&self.git_dir);
        }
    }
}

/// [`recover`] for the checkout at `root`. A command that writes the index
/// does this itself when it finds the lock. A server does it at its start
/// too, since the agent's git cannot, and so does what writes the index
/// without a command.
pub(crate) fn recover_checkout(root: &Path) {
    if let Ok(git_dir) = GitDir::open(root) {
        recover(&git_dir);
    }
}

/// Clears the lock that a server which is gone left at `index.lock`: what its
/// git wrote goes in place of the index, and the folder goes. Anything else
/// there is another process's, in use or not, or unknown, and nothing is
/// touched then. It never waits.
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
