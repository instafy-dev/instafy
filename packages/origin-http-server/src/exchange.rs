//! Putting one thing where another is, in a folder somebody else saves to.
//!
//! An editor takes no lock, so what a look at a path finds may be gone a
//! moment later. [`put`] trades the new thing for the old one in one step,
//! looks at what came out, and trades back when that is not what its caller
//! expected. Nothing newer than what the caller knew of is thrown away, and
//! on a disk that can exchange two names the path is never missing meanwhile.
//!
//! The thing to put lies in a hand: a name in a folder of the caller's own,
//! on the same disk. Afterwards the hand holds what was at the path. Either
//! may hold nothing, so one routine installs, deletes and undoes both.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io;

use cap_fs_ext::{DirExt, OpenOptionsSyncExt};
use cap_std::fs::{Dir, File, Metadata};
use cap_std::time::SystemTime;
use uuid::Uuid;

#[cfg(target_vendor = "apple")]
use crate::apply::portable_key;
use crate::paths::is_reserved_path;
use crate::safe_fs::{
    create_new_content_options, exchange, flush, no_such_rename, on_another_disk,
    read_nofollow_options, rename_no_replace, settle, sync_dir,
};
use crate::workspace_git::blob_oid_read;

/// How often a step is tried again while somebody else keeps saving at the
/// same path. A try takes far less than any editor's save.
const MAX_TRIES: usize = 100;

/// What a name holds, as far as a save tells one thing from another.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Held {
    Nothing,
    /// A regular file, by the git blob id of its bytes.
    File(String),
    /// Anything else, and a file that cannot be read: no save expects one.
    Other,
}

/// What a name held at one moment, to know it again later.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Seen {
    held: Held,
    /// Its inode and, but for a folder, which somebody may add to, when it
    /// was last written.
    entry: Option<(u64, Option<SystemTime>)>,
}

impl Seen {
    /// Whether both are the same: by what they hold or, where that cannot be
    /// read (a process can run out of open files), by the entry.
    pub(crate) fn same(&self, other: &Self) -> bool {
        match (&self.held, &other.held) {
            (Held::Other, _) | (_, Held::Other) => self.entry == other.entry,
            (held, other) => held == other,
        }
    }
}

/// What `name` holds now. No link is followed.
pub(crate) fn look(dir: &Dir, name: &OsStr) -> Seen {
    let found = dir.symlink_metadata(name);
    let held = match (blob_id(dir, name), &found) {
        (Ok(oid), _) => Held::File(oid),
        (_, Err(error)) if error.kind() == io::ErrorKind::NotFound => Held::Nothing,
        _ => Held::Other,
    };
    let entry = found.ok().map(|found| {
        let written = found.modified().ok().filter(|_| !found.is_dir());
        (inode(&found), written)
    });
    Seen { held, entry }
}

fn blob_id(dir: &Dir, name: &OsStr) -> io::Result<String> {
    let file = open_regular(dir, name)?;
    let len = file.metadata()?.len();
    blob_oid_read(file, len)
}

/// Opens a regular file to read; an error for anything else.
pub(crate) fn open_regular(dir: &Dir, name: &OsStr) -> io::Result<File> {
    // Opening a named pipe would wait for its other end.
    let file = dir.open_with(name, read_nofollow_options().nonblock(true))?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::from(io::ErrorKind::InvalidData));
    }
    Ok(file)
}

#[cfg(unix)]
fn inode(metadata: &Metadata) -> u64 {
    cap_std::fs::MetadataExt::ino(metadata)
}

#[cfg(not(unix))]
fn inode(_metadata: &Metadata) -> u64 {
    0
}

/// What a caller of [`put`] expects at a path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Expected {
    /// It does not say: whatever is there goes.
    Anything,
    Exactly(Held),
    /// What the caller put there itself.
    Own(Seen),
    /// The files it names below the path, each with its blob id: a folder
    /// must hold exactly these. Anything but a folder passes where it names
    /// none.
    Below(BTreeMap<String, String>),
}

impl Expected {
    /// The paths that keep what `name` holds from being what is expected at
    /// `path`; none when it is.
    pub(crate) fn stale(&self, dir: &Dir, name: &OsStr, path: &str) -> Vec<String> {
        let named = match self {
            Self::Anything => return Vec::new(),
            Self::Exactly(held) if *held == look(dir, name).held => return Vec::new(),
            Self::Own(seen) if seen.same(&look(dir, name)) => return Vec::new(),
            Self::Exactly(_) | Self::Own(_) => return vec![path.to_string()],
            Self::Below(named) => named,
        };
        let mut found = BTreeMap::new();
        let is_folder = dir.symlink_metadata(name).is_ok_and(|found| found.is_dir());
        // One that cannot be read may hold anything.
        if is_folder
            && (dir.open_dir_nofollow(name))
                .and_then(|folder| blobs_below(&folder, path, &mut found))
                .is_err()
        {
            return vec![path.to_string()];
        }
        let added_or_changed = found
            .iter()
            .filter(|(path, oid)| named.get(*path) != Some(oid));
        let gone = named.iter().filter(|(path, _)| !found.contains_key(*path));
        added_or_changed
            .chain(gone)
            .map(|(path, _)| path.clone())
            .collect()
    }
}

/// The files below a folder a client can name, each with its blob id: what
/// listings show, so no links and no reserved names.
fn blobs_below(folder: &Dir, path: &str, found: &mut BTreeMap<String, String>) -> io::Result<()> {
    for entry in folder.entries()? {
        let entry = entry?;
        let name = entry.file_name();
        let path = format!("{path}/{}", name.to_string_lossy());
        if is_reserved_path(&path) {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            blobs_below(&folder.open_dir_nofollow(&name)?, &path, found)?;
        } else if kind.is_file() {
            found.insert(path, blob_id(folder, &name)?);
        }
    }
    Ok(())
}

/// A path in a folder: the open folder it lies in, its name there, and the
/// path as a save names it.
pub(crate) struct Place<'a> {
    pub parent: &'a Dir,
    pub leaf: &'a OsStr,
    pub path: &'a str,
}

/// What became of a [`put`].
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Put {
    /// It is in, and what the place held is in the hand. What went in, to
    /// tell it from what somebody saves there later.
    In(Seen),
    /// The paths that were not as expected. The hand holds what it held, and
    /// the place too, or what somebody saved there meanwhile.
    Stale(Vec<String>),
}

/// Puts what a hand holds at a place, if that holds what is `expected`,
/// judged by what comes out. An empty hand takes out what is there. Unless
/// it `may_be_empty`, somebody deleted what it held, which is an error.
pub(crate) fn put(
    hands: &Dir,
    hand: &OsStr,
    may_be_empty: bool,
    place: &Place<'_>,
    expected: &Expected,
) -> io::Result<Put> {
    let Place { parent, leaf, path } = *place;
    let mut stale = expected.stale(parent, leaf, path);
    if stale.is_empty() {
        let mut went_in = look(hands, hand);
        if went_in.held == Held::Nothing && !may_be_empty {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        match trade(hands, hand, &went_in, parent, leaf) {
            // The folder of the place was deleted, and perhaps made anew.
            Err(error) if error.kind() == io::ErrorKind::NotFound && is_there(hands, hand)? => {
                return Ok(Put::Stale(vec![path.to_string()]));
            }
            traded => traded?,
        }
        stale = expected.stale(hands, hand, path);
        if stale.is_empty() {
            return Ok(Put::In(went_in));
        }
        // Somebody saved between the look and the trade. What came out is
        // newer than what went in, so it goes back, and so does whatever is
        // saved at the place until it is back.
        for tries in 1.. {
            let newer = look(hands, hand);
            trade(hands, hand, &newer, parent, leaf)?;
            if look(hands, hand).same(&went_in) {
                break;
            }
            if tries == MAX_TRIES {
                return Err(keeps_changing());
            }
            went_in = newer;
        }
    }
    fill_in(hands, hand, parent, leaf)?;
    Ok(Put::Stale(stale))
}

/// A folder that stays in the hand, because something is at its place again,
/// gives a folder there the entries that one lacks.
fn fill_in(hands: &Dir, hand: &OsStr, parent: &Dir, leaf: &OsStr) -> io::Result<()> {
    let (Ok(from), Ok(to)) = (
        hands.open_dir_nofollow(hand),
        parent.open_dir_nofollow(leaf),
    ) else {
        return Ok(());
    };
    let entries = from.entries()?.collect::<io::Result<Vec<_>>>()?;
    for name in entries.iter().map(|entry| entry.file_name()) {
        match rename_no_replace(&from, &name, &to, &name) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                fill_in(&from, &name, &to, &name)?
            }
            // It went with the file before it, as a Mac's `._name` does on a
            // disk that keeps no attributes.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            moved => moved?,
        }
    }
    sync_dir(&to)
}

/// Makes a hand and a place trade what they hold, in the hand what was `seen`.
fn trade(hands: &Dir, hand: &OsStr, seen: &Seen, parent: &Dir, leaf: &OsStr) -> io::Result<()> {
    #[cfg(test)]
    second_hand::act(leaf);
    if seen.held == Held::Nothing {
        for _ in 0..MAX_TRIES {
            match rename_no_replace(parent, leaf, hands, hand) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                moved => return moved,
            }
            if !is_there(parent, leaf)? {
                return Ok(());
            }
        }
        // It was not made just then: it is the hands' folder that is gone.
        return Err(io::Error::from(io::ErrorKind::NotFound));
    }
    // An exchange would leave the old spelling, which git takes for the name.
    if spelled_otherwise(parent, leaf) {
        return trade_in_two_steps(hands, hand, parent, leaf);
    }
    for _ in 0..MAX_TRIES {
        // The place goes first: Linux then tells a program that watches its
        // folder "moved away, moved in", as for any file that is replaced. The
        // other way round it says "moved in, moved away", and some take the
        // file for unchanged or deleted.
        match exchange(parent, leaf, hands, hand) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) if no_such_rename(&error) => {
                return trade_in_two_steps(hands, hand, parent, leaf)
            }
            traded => return traded,
        }
        match move_in(hands, hand, parent, leaf) {
            // Made since the exchange found nothing: trade with that.
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            moved => return moved,
        }
    }
    Err(keeps_changing())
}

/// Whether the file `name` finds has another spelling on the disk, which
/// ignores case then: `Readme.md`, found as `README.md`.
pub(crate) fn spelled_otherwise(dir: &Dir, name: &OsStr) -> bool {
    #[cfg(target_vendor = "apple")]
    if let Ok(path) = dir
        .open_with(name, read_nofollow_options().nonblock(true))
        .and_then(|file| Ok(rustix::fs::getpath(&file)?))
    {
        let path = path.to_string_lossy();
        let (spelled, name) = (path.rsplit('/').next(), name.to_string_lossy());
        // The disk may name another link to the file, which is no spelling.
        return spelled.is_some_and(|spelled| {
            spelled != name && portable_key(spelled) == portable_key(&name)
        });
    }
    #[cfg(not(target_vendor = "apple"))]
    let _ = (dir, name);
    false
}

/// [`trade`] where the disk cannot exchange: what is at the place moves away,
/// then what the hand holds moves in, only where nothing is. What somebody
/// saves in between moves away too, so the hand ends up with the newest.
fn trade_in_two_steps(hands: &Dir, hand: &OsStr, parent: &Dir, leaf: &OsStr) -> io::Result<()> {
    for _ in 0..MAX_TRIES {
        let away = OsString::from(format!("away-{}", Uuid::new_v4()));
        let was_there = match rename_no_replace(parent, leaf, hands, &away) {
            Ok(()) => true,
            // What is made there from now on meets the move in.
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            // A folder on another disk refuses even where nothing is.
            Err(_) if !is_there(parent, leaf)? => false,
            Err(error) => return Err(error),
        };
        match move_in(hands, hand, parent, leaf) {
            Ok(()) if was_there => return hands.rename(&away, hands, hand),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            moved => {
                if moved.is_err() && was_there {
                    let _ = rename_no_replace(hands, &away, parent, leaf);
                }
                return moved;
            }
        }
    }
    Err(keeps_changing())
}

/// Moves what a hand holds to a name where nothing is. A folder of the space
/// may lie on another disk than the hands; a file gets there as a copy.
fn move_in(hands: &Dir, hand: &OsStr, parent: &Dir, leaf: &OsStr) -> io::Result<()> {
    #[cfg(test)]
    second_hand::act(leaf);
    match rename_no_replace(hands, hand, parent, leaf) {
        Err(error) if on_another_disk(&error) => {}
        moved => return moved,
    }
    let beside = OsString::from(format!(".instafy-apply-{}.tmp", Uuid::new_v4()));
    let moved = copy_file(hands, hand, parent, &beside)
        .and_then(|()| settle(parent))
        .and_then(|()| rename_no_replace(parent, &beside, parent, leaf))
        // What follows an apply's last trade reaches only the hands' drive.
        .and_then(|()| settle(parent))
        .and_then(|()| hands.remove_file(hand));
    if moved.is_err() {
        let _ = parent.remove_file(&beside);
    }
    moved
}

/// Copies a file, with its permissions, to a name that holds nothing, and
/// [`flush`]es the copy.
pub(crate) fn copy_file(
    from: &Dir,
    from_name: &OsStr,
    to: &Dir,
    to_name: &OsStr,
) -> io::Result<()> {
    let mut file = from.open_with(from_name, &read_nofollow_options())?;
    let mut copy = to.open_with(to_name, &create_new_content_options())?;
    io::copy(&mut file, &mut copy)?;
    copy.set_permissions(file.metadata()?.permissions())?;
    flush(&copy)
}

fn is_there(dir: &Dir, name: &OsStr) -> io::Result<bool> {
    #[cfg(test)]
    second_hand::act(name);
    match dir.symlink_metadata(name) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn keeps_changing() -> io::Error {
    io::Error::other("somebody keeps saving at this path")
}

/// A second hand at work in the folder (tests only): what it does at a name
/// runs in the moments that count, after [`put`] looked there, before a hand
/// moves in where nothing was, and before a look whether anything is there.
#[cfg(test)]
pub(crate) mod second_hand {
    use std::ffi::{OsStr, OsString};
    use std::sync::{Mutex, MutexGuard, PoisonError};

    type Act = (OsString, usize, Box<dyn FnMut(usize) + Send>);

    static ACTS: Mutex<Vec<Act>> = Mutex::new(Vec::new());

    fn acts() -> MutexGuard<'static, Vec<Act>> {
        ACTS.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Has `act` run in each such moment at a path whose last part is `leaf`,
    /// told how many there were before, in place of an earlier one for it.
    /// Tests run side by side, so each takes a name no other test uses.
    pub(crate) fn acts_at(leaf: &str, act: impl FnMut(usize) + Send + 'static) {
        let mut acts = acts();
        acts.retain(|(name, ..)| name != leaf);
        acts.push((leaf.into(), 0, Box::new(act)));
    }

    pub(super) fn act(leaf: &OsStr) {
        if let Some((_, moment, act)) = acts().iter_mut().find(|(name, ..)| name == leaf) {
            act(*moment);
            *moment += 1;
        }
    }
}
