//! A save that comes in while somebody else saves in the same folder, as a
//! person's editor does, which takes no lock (docs/Local-Engine-Turns.md
//! 11.23). [`second_hand`] saves in the moments between an apply's look at a
//! path and its trade there; [`Disk`] is a disk that cannot exchange.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use rustix::io::Errno;
use tempfile::TempDir;
use zip::write::{FileOptions, ZipWriter};

use crate::apply::{
    apply_changes_transactional, ApplyManifest, ApplySummary, ApplyTransaction, ManifestFileEntry,
};
use crate::config::ServerConfig;
use crate::error::OriginError;
use crate::exchange::second_hand::acts_at;
use crate::safe_fs::test_disk::{Apart, Disk, DISK, FAILS, FOLDERS, STEPS};
use crate::workspace_git::blob_oid;

/// A space's folder, by each file's path and content.
type Files<'a> = &'a [(&'a str, &'a str)];

struct Space {
    folder: TempDir,
    config: ServerConfig,
}

/// What a save writes and deletes.
#[derive(Clone, Copy, Default)]
struct Save<'a> {
    writes: Files<'a>,
    deletes: &'a [&'a str],
    /// What it read at each path (`None`: nothing). Says nothing when empty.
    read: &'a [(&'a str, Option<&'a str>)],
    keep_changed: bool,
    /// Whether it marks what it writes as runnable or as plain. Says nothing
    /// of that when `None`, as an editor's save does.
    runnable: Option<bool>,
}

impl Space {
    fn new(files: Files) -> Self {
        let folder = TempDir::new().unwrap();
        let config = crate::apply::tests::test_config(&folder, None, 1024 * 1024);
        let space = Self { folder, config };
        for (path, content) in files {
            space.write(path, content);
        }
        space
    }

    fn path(&self, path: &str) -> PathBuf {
        self.folder.path().join(path)
    }

    fn write(&self, path: &str, content: &str) {
        fs::create_dir_all(self.path(path).parent().unwrap()).unwrap();
        fs::write(self.path(path), content).unwrap();
    }

    /// Everything the folder holds but Instafy's own, with a folder that is
    /// empty as `name/`.
    fn holds(&self) -> BTreeMap<String, String> {
        fn below(folder: &Path, prefix: &str, found: &mut BTreeMap<String, String>) {
            for entry in fs::read_dir(folder).unwrap() {
                let entry = entry.unwrap();
                let path = format!("{prefix}{}", entry.file_name().to_str().unwrap());
                if path == ".instafy" {
                    continue;
                }
                if entry.file_type().unwrap().is_dir() {
                    let before = found.len();
                    below(&entry.path(), &format!("{path}/"), found);
                    if found.len() == before {
                        found.insert(format!("{path}/"), String::new());
                    }
                } else {
                    let content = fs::read_to_string(entry.path()).unwrap();
                    found.insert(path, content);
                }
            }
        }
        let mut found = BTreeMap::new();
        below(self.folder.path(), "", &mut found);
        found
    }

    fn apply(&self, save: Save) -> Result<(ApplySummary, ApplyTransaction), OriginError> {
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        for (path, content) in save.writes {
            let options = FileOptions::<()>::default();
            let options = match save.runnable {
                Some(true) => options.unix_permissions(0o755),
                Some(false) => options.unix_permissions(0o644),
                None => options.external_attributes(0),
            };
            archive.start_file(*path, options).unwrap();
            archive.write_all(content.as_bytes()).unwrap();
        }
        let manifest = ApplyManifest {
            project_id: None,
            lease_id: None,
            files: (save.writes.iter())
                .map(|(path, _)| ManifestFileEntry {
                    path: path.to_string(),
                    size: None,
                    encoding: None,
                })
                .collect(),
            deletes: save.deletes.iter().map(|path| path.to_string()).collect(),
            generated_at: None,
            source_device_id: None,
            auto_commit_after_apply: false,
            commit_message: None,
            idempotency_key: None,
            request_fingerprint: None,
            expected: (!save.read.is_empty()).then(|| {
                (save.read.iter())
                    .map(|(path, read)| {
                        let oid = read.map(|content| blob_oid(content.as_bytes()));
                        (path.to_string(), oid)
                    })
                    .collect()
            }),
            keep_changed: save.keep_changed,
            base_rev: None,
        };
        apply_changes_transactional(
            &self.config,
            self.folder.path(),
            manifest,
            &archive.finish().unwrap().into_inner(),
        )
    }

    fn save(&self, save: Save) -> Result<ApplySummary, OriginError> {
        self.apply(save).map(|(summary, transaction)| {
            transaction.finish();
            summary
        })
    }
}

fn files(files: Files) -> BTreeMap<String, String> {
    (files.iter())
        .map(|(path, content)| (path.to_string(), content.to_string()))
        .collect()
}

/// The paths of the 409 a save was refused with.
#[track_caller]
fn refused<T>(saved: Result<T, OriginError>) -> Vec<String> {
    match saved {
        Err(OriginError::ConflictPaths { code, paths, .. }) => {
            assert_eq!(code, "head_moved");
            paths
        }
        Err(other) => panic!("not refused as changed, but: {other:?}"),
        Ok(_) => panic!("the save went through"),
    }
}

/// Runs a test on a disk that exchanges, on one that does not, and on one
/// that has plain renames only.
fn on_each_disk(test: impl Fn(Disk)) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            DISK.set(Disk::Real);
            FOLDERS.set(Apart::No);
            FAILS.set(None);
        }
    }
    let _reset = Reset;
    for disk in [Disk::Real, Disk::NoExchange, Disk::PlainRenames] {
        DISK.set(disk);
        test(disk);
    }
}

/// How an editor saves a file.
#[derive(Clone, Copy, Debug)]
enum Editor {
    /// It empties the file and writes into it.
    InPlace,
    /// It writes a new file and renames it over the old one.
    ByRename,
}

impl Editor {
    fn save(self, path: &Path, content: &str) {
        match self {
            Self::InPlace => fs::write(path, content).unwrap(),
            Self::ByRename => {
                let new = path.with_extension("editor-new");
                fs::write(&new, content).unwrap();
                fs::rename(&new, path).unwrap();
            }
        }
    }
}

/// The edit is saved after the save looked at the file and before the new
/// one is in its place: it is in the folder afterwards, the save is refused
/// with its path, and no other path changed.
#[test]
fn an_edit_saved_as_the_save_comes_in_is_kept() {
    const EDITED: &str = "z-edited-as-the-save-comes-in.txt";
    let one: Files = &[(EDITED, "old")];
    let many: Files = &[
        ("a.txt", "old"),
        ("b/c.txt", "old"),
        ("d.txt", "old"),
        (EDITED, "old"),
    ];
    on_each_disk(|disk| {
        for editor in [Editor::InPlace, Editor::ByRename] {
            for held in [one, many] {
                // The editor saves once, or goes on as the new file comes back out.
                for edits in 1..=4 {
                    let space = Space::new(held);
                    let edited = space.path(EDITED);
                    acts_at(EDITED, move |moment| {
                        if moment < edits {
                            editor.save(&edited, &format!("edit {moment}"));
                        }
                    });
                    let writes: Vec<_> = held.iter().map(|(path, _)| (*path, "new")).collect();
                    let read: Vec<_> = held.iter().map(|(path, _)| (*path, Some("old"))).collect();
                    let saved = space.save(Save {
                        writes: &writes,
                        read: &read,
                        ..Save::default()
                    });
                    let context =
                        format!("{disk:?}, {editor:?}, {} files, {edits} edits", held.len());
                    assert_eq!(refused(saved), [EDITED], "{context}");
                    let mut after = files(held);
                    after.insert(EDITED.to_string(), format!("edit {}", edits - 1));
                    assert_eq!(space.holds(), after, "{context}");
                }
            }
        }
    });
}

/// What else a second hand can do in that moment, each refused with the
/// paths it touched, and what it did stays: it makes a file where the save
/// expected nothing, removes the file, saves the file that is being deleted
/// or makes it anew, or makes, saves or removes one in a folder that is.
#[test]
fn whatever_else_changes_as_the_save_comes_in_is_kept() {
    const NEW: &str = "z-made-as-the-save-comes-in.txt";
    const GONE: &str = "z-removed-as-the-save-comes-in.txt";
    const DELETED: &str = "z-saved-as-it-is-deleted.txt";
    const FOLDER: &str = "z-changed-in-as-it-is-deleted";
    on_each_disk(|disk| {
        let held: Files = &[("a.txt", "old")];
        let (also, read): (Files, _) = (&[("a.txt", "new")], ("a.txt", Some("old")));

        for moments in [0..2, 1..2] {
            let space = Space::new(held);
            let path = space.path(NEW);
            acts_at(NEW, {
                let moments = moments.clone();
                move |moment| {
                    if moments.contains(&moment) {
                        fs::write(&path, "made").unwrap();
                    }
                }
            });
            let saved = space.save(Save {
                writes: &[also[0], (NEW, "new")],
                read: &[read, (NEW, None)],
                ..Save::default()
            });
            assert_eq!(refused(saved), [NEW], "{disk:?}, {moments:?}");
            let after = files(&[held[0], (NEW, "made")]);
            assert_eq!(space.holds(), after, "{disk:?}, {moments:?}");
        }

        let space = Space::new(&[held[0], (GONE, "old")]);
        let path = space.path(GONE);
        acts_at(GONE, move |moment| {
            if moment == 0 {
                fs::remove_file(&path).unwrap();
            }
        });
        let saved = space.save(Save {
            writes: &[also[0], (GONE, "new")],
            read: &[read, (GONE, Some("old"))],
            ..Save::default()
        });
        assert_eq!(refused(saved), [GONE], "{disk:?}");
        assert_eq!(space.holds(), files(held), "{disk:?}");

        for editor in [Some(Editor::InPlace), Some(Editor::ByRename), None] {
            let space = Space::new(&[held[0], (DELETED, "old")]);
            let path = space.path(DELETED);
            acts_at(DELETED, move |moment| match (moment, editor) {
                (0, Some(editor)) => editor.save(&path, "saved"),
                (0, None) => fs::remove_file(&path).unwrap(),
                (1, None) => fs::write(&path, "saved").unwrap(),
                _ => {}
            });
            let saved = space.save(Save {
                writes: also,
                deletes: &[DELETED],
                read: &[read, (DELETED, Some("old"))],
                ..Save::default()
            });
            assert_eq!(refused(saved), [DELETED], "{disk:?}, {editor:?}");
            let after = files(&[held[0], (DELETED, "saved")]);
            assert_eq!(space.holds(), after, "{disk:?}, {editor:?}");
        }

        let [seen, also_seen, added] =
            ["seen.txt", "also-seen.txt", "b/new.txt"].map(|path| format!("{FOLDER}/{path}"));
        let held: Files = &[held[0], (&seen, "old"), (&also_seen, "old")];
        for (changed, now) in [
            (&added, Some("made")),
            (&seen, Some("saved")),
            (&seen, None),
        ] {
            let space = Space::new(held);
            let path = space.path(changed);
            acts_at(FOLDER, move |moment| match now {
                _ if moment > 0 => {}
                Some(content) => {
                    fs::create_dir_all(path.parent().unwrap()).unwrap();
                    fs::write(&path, content).unwrap();
                }
                None => fs::remove_file(&path).unwrap(),
            });
            let saved = space.save(Save {
                writes: also,
                deletes: &[FOLDER],
                read: &[read, (&seen, Some("old")), (&also_seen, Some("old"))],
                ..Save::default()
            });
            assert_eq!(refused(saved), [changed.as_str()], "{disk:?}, {now:?}");
            let mut after = files(held);
            after.remove(changed);
            after.extend(now.map(|content| (changed.clone(), content.to_string())));
            assert_eq!(space.holds(), after, "{disk:?}, {now:?}");
        }
    });
}

/// A folder that is deleted and made anew as the save comes in, as a build
/// tool does it, is a change of the path that goes into it.
#[test]
fn a_folder_made_anew_as_the_save_comes_in_is_kept() {
    const OLD: &str = "z-replaced-in-a-folder-made-anew.txt";
    const NEW: &str = "z-made-in-a-folder-made-anew.txt";
    on_each_disk(|disk| {
        for (leaf, read) in [(OLD, Some("old")), (NEW, None)] {
            for keep_changed in [false, true] {
                let in_dist = |leaf: &str| format!("dist/{leaf}");
                let path = in_dist(leaf);
                let space = Space::new(&[("a.txt", "old"), (&in_dist(OLD), "old")]);
                let dist = space.path("dist");
                acts_at(leaf, move |moment| {
                    if moment == 0 {
                        fs::remove_dir_all(&dist).unwrap();
                        fs::create_dir(&dist).unwrap();
                        fs::write(dist.join("built.txt"), "theirs").unwrap();
                    }
                });
                let saved = space.save(Save {
                    writes: &[("a.txt", "new"), (&path, "new")],
                    read: &[("a.txt", Some("old")), (&path, read)],
                    keep_changed,
                    ..Save::default()
                });
                let context = format!("{disk:?}, {path}, {keep_changed}");
                let a = if keep_changed {
                    let saved = saved.expect("the save goes through");
                    assert_eq!(saved.kept_paths, [path.as_str()], "{context}");
                    assert_eq!(saved.applied_paths, ["a.txt"], "{context}");
                    "new"
                } else {
                    assert_eq!(refused(saved), [path.as_str()], "{context}");
                    "old"
                };
                let after = files(&[("a.txt", a), ("dist/built.txt", "theirs")]);
                assert_eq!(space.holds(), after, "{context}");
            }
        }
    });
}

/// A file that cannot be read for a moment, because the process has run out
/// of open files, is not taken for a newer one: what the person saved comes
/// back, and what the save had replaced already does too.
#[cfg(unix)]
#[test]
fn a_file_that_cannot_be_read_for_a_moment_is_no_newer_one() {
    use std::os::unix::fs::PermissionsExt as _;

    const EDITED: &str = "z-edited-while-the-new-ones-cannot-be-read.txt";
    on_each_disk(|disk| {
        let space = Space::new(&[("a.txt", "old"), (EDITED, "old")]);
        let paths = ["a.txt", EDITED].map(|path| space.path(path));
        acts_at(EDITED, move |moment| {
            if moment == 0 {
                fs::write(&paths[1], "edit").unwrap();
            }
            for path in &paths {
                if fs::read_to_string(path).is_ok_and(|content| content == "new") {
                    fs::set_permissions(path, fs::Permissions::from_mode(0)).unwrap();
                }
            }
        });
        let saved = space.save(Save {
            writes: &[("a.txt", "new"), (EDITED, "new")],
            read: &[("a.txt", Some("old")), (EDITED, Some("old"))],
            ..Save::default()
        });
        assert_eq!(refused(saved), [EDITED], "{disk:?}");
        let after = files(&[("a.txt", "old"), (EDITED, "edit")]);
        assert_eq!(space.holds(), after, "{disk:?}");
    });
}

/// A folder that cannot be read is not taken for one that holds nothing.
#[cfg(unix)]
#[test]
fn a_folder_that_cannot_be_read_is_not_deleted() {
    use std::os::unix::fs::PermissionsExt as _;

    let space = Space::new(&[("folder/in-it.txt", "theirs")]);
    let allow = |mode| {
        let folder = space.path("folder");
        fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
    };
    allow(0o300);
    let saved = space.save(Save {
        deletes: &["folder"],
        read: &[("other.txt", None)],
        ..Save::default()
    });
    assert!(!refused(saved).is_empty());
    allow(0o700);
    assert_eq!(space.holds(), files(&[("folder/in-it.txt", "theirs")]));
}

/// No listing shows a link or a repository of its own, so no save can name
/// them: neither keeps the folder it lies in from being deleted.
#[cfg(unix)]
#[test]
fn a_folder_is_deleted_with_what_no_listing_shows() {
    let space = Space::new(&[
        ("a.txt", "old"),
        ("folder/.git/HEAD", "theirs"),
        ("folder/seen.txt", "old"),
    ]);
    std::os::unix::fs::symlink("../a.txt", space.path("folder/link.txt")).unwrap();
    space
        .save(Save {
            deletes: &["folder"],
            read: &[("folder/seen.txt", Some("old"))],
            ..Save::default()
        })
        .expect("the save goes through");
    assert_eq!(space.holds(), files(&[("a.txt", "old")]));
}

/// A link, a folder or a named pipe that takes the file's place is a change
/// like any other, and a save never follows, keeps or waits for it.
#[cfg(unix)]
#[test]
fn a_link_or_a_folder_made_as_the_save_comes_in_is_kept() {
    use std::os::unix::fs::FileTypeExt as _;

    const LINK: &str = "z-a-link-as-the-save-comes-in.txt";
    const FOLDER: &str = "z-a-folder-as-the-save-comes-in.txt";
    const PIPE: &str = "z-a-pipe-as-the-save-comes-in.txt";
    on_each_disk(|disk| {
        for leaf in [LINK, FOLDER, PIPE] {
            let space = Space::new(&[("a.txt", "old"), (leaf, "old")]);
            let path = space.path(leaf);
            acts_at(leaf, move |moment| {
                if moment == 0 {
                    fs::remove_file(&path).unwrap();
                    if leaf == LINK {
                        std::os::unix::fs::symlink("a.txt", &path).unwrap();
                    } else if leaf == PIPE {
                        let made = std::process::Command::new("mkfifo").arg(&path).status();
                        assert!(made.unwrap().success());
                    } else {
                        fs::create_dir(&path).unwrap();
                        fs::write(path.join("in-it.txt"), "theirs").unwrap();
                    }
                }
            });
            let saved = space.save(Save {
                writes: &[(leaf, "new")],
                read: &[(leaf, Some("old"))],
                ..Save::default()
            });
            assert_eq!(refused(saved), [leaf], "{disk:?}");
            assert_eq!(
                fs::read_to_string(space.path("a.txt")).unwrap(),
                "old",
                "{disk:?}"
            );
            if leaf == LINK {
                let link = fs::read_link(space.path(leaf)).unwrap();
                assert_eq!(link, Path::new("a.txt"), "{disk:?}");
            } else if leaf == PIPE {
                let pipe = fs::symlink_metadata(space.path(leaf)).unwrap();
                assert!(pipe.file_type().is_fifo(), "{disk:?}");
            } else {
                let in_it = fs::read_to_string(space.path(leaf).join("in-it.txt")).unwrap();
                assert_eq!(in_it, "theirs", "{disk:?}");
            }
        }
    });
}

/// A save that says nothing about what it read, at all or at these paths,
/// replaces what is there, and what somebody saves or makes at that moment
/// too: the last writer wins.
#[test]
fn a_save_that_says_nothing_replaces_whatever_is_there() {
    const LEAF: &str = "z-replaced-without-a-word.txt";
    const NEW: &str = "z-made-and-replaced-without-a-word.txt";
    on_each_disk(|disk| {
        for read in [&[][..], &[("gone/a.txt", Some("old"))]] {
            let space = Space::new(&[(LEAF, "old"), ("gone.txt", "old"), ("gone/a.txt", "old")]);
            for (leaf, moments) in [(LEAF, 0..2), (NEW, 1..2)] {
                let path = space.path(leaf);
                acts_at(leaf, move |moment| {
                    if moments.contains(&moment) {
                        fs::write(&path, "edit").unwrap();
                    }
                });
            }
            let writes: Files = &[(LEAF, "new"), (NEW, "new"), ("made/b.txt", "new")];
            let saved = space
                .save(Save {
                    writes,
                    deletes: &["gone.txt", "gone", "never-there.txt"],
                    read,
                    ..Save::default()
                })
                .expect("the save goes through");
            assert_eq!(space.holds(), files(writes), "{disk:?}");
            assert_eq!(saved.applied_paths, [LEAF, NEW, "made/b.txt"], "{disk:?}");
            assert!(saved.kept_paths.is_empty(), "{disk:?}");
        }
    });
}

/// What a save put in the folder, and somebody then saved on top of, stays
/// when the save is undone: because another path was refused, or because
/// what came after the apply failed.
#[test]
fn undoing_a_save_keeps_what_was_saved_on_top_of_it() {
    const LAST: &str = "z-last-of-a-save-that-is-undone.txt";
    const IN_FOLDER: &str = "folder/deeper/again.txt";
    let held: Files = &[
        ("again.txt", "old"),
        ("folder/deeper/in-it.txt", "old"),
        ("folder/in-it.txt", "old"),
        ("removed.txt", "old"),
        ("replaced.txt", "old"),
        (LAST, "old"),
    ];
    let writes: Files = &[
        ("again.txt", "new"),
        ("made/again.txt", "new"),
        ("made/once/b.txt", "new"),
        ("replaced.txt", "new"),
        (LAST, "new"),
    ];
    let on_top: Files = &[
        ("again.txt", "on top"),
        (IN_FOLDER, "on top"),
        ("made/again.txt", "on top"),
    ];
    let after = || {
        let mut after = files(held);
        after.extend(files(on_top));
        after
    };
    on_each_disk(|disk| {
        let deletes = &["folder", "removed.txt"];

        let space = Space::new(held);
        let (folder, path) = (space.folder.path().to_path_buf(), space.path(LAST));
        acts_at(LAST, move |moment| {
            if moment == 0 {
                for (path, content) in on_top.iter().filter(|(path, _)| *path != IN_FOLDER) {
                    Editor::ByRename.save(&folder.join(path), content);
                }
                fs::write(&path, "edit").unwrap();
            }
        });
        let read: Vec<_> = held.iter().map(|(path, _)| (*path, Some("old"))).collect();
        let saved = space.save(Save {
            writes,
            deletes,
            read: &read,
            ..Save::default()
        });
        assert_eq!(refused(saved), [LAST], "{disk:?}");
        let mut refused_after = after();
        refused_after.remove(IN_FOLDER);
        refused_after.insert(LAST.to_string(), "edit".to_string());
        assert_eq!(space.holds(), refused_after, "{disk:?}");

        let space = Space::new(held);
        let (_, mut transaction) = space
            .apply(Save {
                writes,
                deletes,
                ..Save::default()
            })
            .expect("the save goes through");
        for (path, content) in on_top {
            space.write(path, content);
        }
        transaction.rollback().expect("undone");
        assert_eq!(space.holds(), after(), "{disk:?}");
    });
}

/// Whoever opens a file while saves replace it finds the old one or the new
/// one, whole, and never nothing.
#[test]
fn a_replaced_file_is_never_missing() {
    let versions = ["a".repeat(4096), "b".repeat(4096)];
    let space = Space::new(&[("app.js", &versions[0])]);
    let path = space.path("app.js");
    let done = Arc::new(AtomicBool::new(false));
    let reader = std::thread::spawn({
        let (done, versions) = (done.clone(), versions.clone());
        move || {
            let (mut opened, mut missing, mut torn) = (0u32, 0u32, 0u32);
            while !done.load(Ordering::Relaxed) {
                match fs::read_to_string(&path) {
                    Ok(content) => torn += u32::from(!versions.contains(&content)),
                    Err(_) => missing += 1,
                }
                opened += 1;
            }
            (opened, missing, torn)
        }
    });
    for round in 0..60 {
        let (old, new) = (&versions[round % 2], &versions[(round + 1) % 2]);
        space
            .save(Save {
                writes: &[("app.js", new)],
                read: &[("app.js", Some(old))],
                ..Save::default()
            })
            .expect("the save goes through");
    }
    done.store(true, Ordering::Relaxed);
    let (opened, missing, torn) = reader.join().unwrap();
    assert!(opened > 60, "the reader ran all the while: {opened}");
    assert_eq!((missing, torn), (0, 0), "of {opened}");
}

/// A file that holds exactly what the save would write there is left alone:
/// it stays the same file, with its time and the mark that makes it
/// runnable, and still counts as applied.
#[cfg(unix)]
#[test]
fn a_file_that_holds_the_same_already_is_left_alone() {
    use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};

    let space = Space::new(&[("run.sh", "echo hi"), ("other.txt", "old")]);
    let script = space.path("run.sh");
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    let as_it_is = |path: &Path| {
        let found = fs::metadata(path).unwrap();
        let times = [
            found.mtime(),
            found.mtime_nsec(),
            found.ctime(),
            found.ctime_nsec(),
        ];
        (found.ino(), times, found.mode())
    };
    let before = as_it_is(&script);
    for read in [&[][..], &[("run.sh", Some("echo hi"))]] {
        let saved = space
            .save(Save {
                writes: &[("run.sh", "echo hi"), ("other.txt", "new")],
                read,
                ..Save::default()
            })
            .expect("the save goes through");
        assert_eq!(as_it_is(&script), before);
        assert_eq!(saved.applied_paths, ["run.sh", "other.txt"]);
        assert_eq!(saved.file_count, 2);
    }
    let after = files(&[("run.sh", "echo hi"), ("other.txt", "new")]);
    assert_eq!(space.holds(), after);
}

/// What the archive says of the mark that makes a script runnable goes. It
/// says nothing when an editor made it: a script that is replaced keeps the
/// mark then, also one it was given while the save came in.
#[cfg(unix)]
#[test]
fn a_replaced_script_stays_runnable_unless_the_archive_says_otherwise() {
    use std::os::unix::fs::PermissionsExt as _;

    const FIRST: &str = "a-traded-before-the-script.txt";
    for runnable in [None, Some(false), Some(true)] {
        for (content, marked_meanwhile) in [("old", false), ("new", false), ("new", true)] {
            let space = Space::new(&[(FIRST, "old"), ("notes.md", "old"), ("run.sh", "old")]);
            let script = space.path("run.sh");
            let mark = move || {
                fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            };
            if marked_meanwhile {
                acts_at(FIRST, move |moment| {
                    if moment == 0 {
                        mark();
                    }
                });
            } else {
                mark();
            }
            space
                .save(Save {
                    writes: &[(FIRST, "new"), ("notes.md", content), ("run.sh", content)],
                    runnable,
                    ..Save::default()
                })
                .expect("the save goes through");
            let context = format!("{runnable:?}, {content}, {marked_meanwhile}");
            let can_run = |path: &str| {
                let found = fs::metadata(space.path(path)).unwrap();
                found.permissions().mode() & 0o111 != 0
            };
            assert_eq!(can_run("run.sh"), runnable != Some(false), "{context}");
            assert_eq!(can_run("notes.md"), runnable == Some(true), "{context}");
            assert_eq!(space.holds()["run.sh"], content, "{context}");
        }
    }
}

/// A disk that ignores case finds `Readme.md` as `README.md`. A save of that
/// name leaves one file there, spelled as the save spells it, or git would
/// not take it for the file the save names.
#[test]
fn a_file_is_spelled_as_the_save_spells_it() {
    on_each_disk(|disk| {
        for old in ["old", "new"] {
            let space = Space::new(&[("Readme.md", old)]);
            let saved = space
                .save(Save {
                    writes: &[("README.md", "new")],
                    ..Save::default()
                })
                .expect("the save goes through");
            assert_eq!(saved.applied_paths, ["README.md"], "{disk:?}");
            let found = space.holds().remove("README.md");
            assert_eq!(found.as_deref(), Some("new"), "{disk:?}");
        }
    });
}

/// With `keepChanged` a path that no longer holds what the save read stays
/// as it is and is named, whether it changed long before or at that moment,
/// and the rest goes in.
#[test]
fn a_save_that_keeps_changed_paths_names_them_and_applies_the_rest() {
    const NOW: &str = "z-kept-as-the-save-comes-in.txt";
    on_each_disk(|disk| {
        let space = Space::new(&[
            ("before.txt", "edit"),
            ("deleted.txt", "edit"),
            ("made-again.txt", "edit"),
            ("same.txt", "old"),
            ("unseen/new.txt", "edit"),
            ("unseen/seen.txt", "old"),
            ("unsure/seen.txt", "edit"),
            (NOW, "old"),
        ]);
        let path = space.path(NOW);
        acts_at(NOW, move |moment| {
            if moment == 0 {
                fs::write(&path, "edit").unwrap();
            }
        });
        let saved = space
            .save(Save {
                writes: &[
                    (NOW, "new"),
                    ("before.txt", "new"),
                    ("gone/with-its-folder.txt", "new"),
                    ("made.txt", "new"),
                    ("same.txt", "new"),
                ],
                deletes: &["deleted.txt", "made-again.txt", "unseen", "unsure"],
                read: &[
                    (NOW, Some("old")),
                    ("before.txt", Some("old")),
                    ("deleted.txt", Some("old")),
                    ("gone/with-its-folder.txt", Some("old")),
                    ("made-again.txt", None),
                    ("made.txt", None),
                    ("same.txt", Some("old")),
                    ("unseen/seen.txt", Some("old")),
                    ("unsure/seen.txt", Some("old")),
                ],
                keep_changed: true,
                ..Save::default()
            })
            .expect("the save goes through");
        assert_eq!(
            saved.kept_paths,
            [
                "before.txt",
                "deleted.txt",
                "gone/with-its-folder.txt",
                "made-again.txt",
                "unseen",
                "unsure",
                NOW,
            ],
            "{disk:?}"
        );
        assert_eq!(saved.applied_paths, ["made.txt", "same.txt"], "{disk:?}");
        assert_eq!((saved.file_count, saved.bytes_written), (2, 6), "{disk:?}");
        assert!(saved.deleted_paths.is_empty(), "{disk:?}");
        let after = files(&[
            ("before.txt", "edit"),
            ("deleted.txt", "edit"),
            ("made-again.txt", "edit"),
            ("made.txt", "new"),
            ("same.txt", "new"),
            ("unseen/new.txt", "edit"),
            ("unseen/seen.txt", "old"),
            ("unsure/seen.txt", "edit"),
            (NOW, "edit"),
        ]);
        assert_eq!(space.holds(), after, "{disk:?}");
    });
}

/// A program that had a file open when the save replaced it may finish
/// writing after that: into the old file, which is looked at once more.
#[test]
fn what_a_program_still_writes_into_the_old_file_counts() {
    const LAST: &str = "z-traded-after-the-open-file.txt";
    on_each_disk(|disk| {
        for keep_changed in [false, true] {
            let space = Space::new(&[("open.log", "old"), (LAST, "old")]);
            let mut open = (fs::OpenOptions::new().append(true))
                .open(space.path("open.log"))
                .unwrap();
            acts_at(LAST, move |moment| {
                if moment == 0 {
                    open.write_all(b" and more").unwrap();
                }
            });
            let saved = space.save(Save {
                writes: &[("open.log", "new"), (LAST, "new")],
                read: &[("open.log", Some("old")), (LAST, Some("old"))],
                keep_changed,
                ..Save::default()
            });
            let last = if keep_changed {
                let saved = saved.expect("the save goes through");
                assert_eq!(saved.kept_paths, ["open.log"], "{disk:?}");
                assert_eq!(saved.applied_paths, [LAST], "{disk:?}");
                "new"
            } else {
                assert_eq!(refused(saved), ["open.log"], "{disk:?}");
                "old"
            };
            let after = files(&[("open.log", "old and more"), (LAST, last)]);
            assert_eq!(space.holds(), after, "{disk:?}");
        }
    });
}

/// Whoever deletes Instafy's own folder as the save comes in, as `git clean`
/// can, takes along what was about to go in and what had come out. The save
/// fails then: it neither went through nor was it refused for a change.
#[test]
fn a_save_that_loses_its_own_folder_fails() {
    const LEAF: &str = "z-traded-without-its-own-folder.txt";
    on_each_disk(|disk| {
        let held: Files = &[("a.txt", "old"), (LEAF, "old")];
        let read = [("a.txt", Some("old")), (LEAF, Some("old"))];
        for (writes, deletes) in [
            (&[("a.txt", "new"), (LEAF, "new")][..], &[][..]),
            (&[("a.txt", "new")], &[LEAF]),
        ] {
            for read in [&read[..0], &read] {
                let space = Space::new(held);
                let own = space.path(".instafy");
                acts_at(LEAF, move |moment| {
                    if moment == 0 {
                        fs::remove_dir_all(&own).unwrap();
                    }
                });
                let saved = space.save(Save {
                    writes,
                    deletes,
                    read,
                    ..Save::default()
                });
                let context = format!("{disk:?}, deletes {deletes:?}, read {}", read.len());
                assert!(
                    matches!(saved, Err(OriginError::Internal(_))),
                    "{context}: {saved:?}"
                );
                let after = files(&[("a.txt", "new"), (LEAF, "old")]);
                assert_eq!(space.holds(), after, "{context}");
            }
        }
    });
}

/// A path whose new file is gone when its turn comes, since `git clean`
/// deletes one file after another, is not taken for a path to delete.
#[test]
fn a_path_that_lost_its_new_file_is_not_deleted() {
    const FIRST: &str = "a-traded-as-the-next-file-is-gone.txt";
    on_each_disk(|disk| {
        let held: Files = &[(FIRST, "old"), ("b.txt", "old")];
        let space = Space::new(held);
        let origin = space.config.origin_id;
        let own = space.path(&format!(".instafy/origin-staging/{origin}/rollback"));
        acts_at(FIRST, move |moment| {
            if moment == 0 {
                let hands = fs::read_dir(&own).unwrap().next().unwrap().unwrap();
                fs::remove_file(hands.path().join("entry-00000001")).unwrap();
            }
        });
        let saved = space.save(Save {
            writes: &[(FIRST, "new"), ("b.txt", "new")],
            ..Save::default()
        });
        assert!(
            matches!(saved, Err(OriginError::Internal(_))),
            "{disk:?}: {saved:?}"
        );
        assert_eq!(space.holds(), files(held), "{disk:?}");
    });
}

/// When a file that a program still wrote into cannot be put back, the whole
/// save is undone, the paths that come after that file included.
#[test]
fn a_file_that_cannot_be_put_back_leaves_no_half_of_a_save() {
    const OPEN: &str = "m-open-and-cannot-be-put-back.log";
    const LAST: &str = "z-after-one-that-cannot-be-put-back.txt";
    on_each_disk(|disk| {
        let space = Space::new(&[("a.txt", "old"), (OPEN, "old"), (LAST, "old")]);
        let path = space.path(OPEN);
        let mut open = fs::OpenOptions::new().append(true).open(&path).unwrap();
        let mut failed = false;
        acts_at(OPEN, move |_| {
            let is_in = fs::read_to_string(&path).is_ok_and(|content| content == "new");
            if is_in && !failed {
                failed = true;
                FAILS.set(Some(Errno::IO));
            }
        });
        acts_at(LAST, move |moment| {
            if moment == 0 {
                open.write_all(b" and more").unwrap();
            }
            FAILS.set(None);
        });
        let saved = space.save(Save {
            writes: &[("a.txt", "new"), (OPEN, "new"), (LAST, "new")],
            read: &[
                ("a.txt", Some("old")),
                (OPEN, Some("old")),
                (LAST, Some("old")),
            ],
            keep_changed: true,
            ..Save::default()
        });
        assert!(
            matches!(&saved, Err(OriginError::Internal(error)) if error.contains(OPEN)),
            "{disk:?}: {saved:?}"
        );
        let after = files(&[("a.txt", "old"), (OPEN, "old and more"), (LAST, "old")]);
        assert_eq!(space.holds(), after, "{disk:?}");
    });
}

/// A Mac's disk that is full refuses even to put back what a save replaced
/// or deleted, until the drive has what went before.
#[test]
fn a_full_disk_keeps_no_half_of_a_save() {
    const REPLACED: &str = "a-replaced-on-a-full-disk.txt";
    const DELETED: &str = "m-deleted-on-a-full-disk.txt";
    const EDITED: &str = "z-edited-on-a-full-disk.txt";
    on_each_disk(|disk| {
        let held = [REPLACED, DELETED, EDITED].map(|path| (path, "old"));
        let space = Space::new(&held);
        for (path, _) in held {
            let edited = space.path(EDITED);
            acts_at(path, move |moment| {
                if moment > 0 {
                    FAILS.set(Some(Errno::NOSPC));
                } else if path == EDITED {
                    fs::write(&edited, "edit").unwrap();
                }
            });
        }
        let saved = space.save(Save {
            writes: &[(REPLACED, "new")],
            deletes: &[DELETED, EDITED],
            read: &held.map(|(path, content)| (path, Some(content))),
            ..Save::default()
        });
        assert_eq!(refused(saved), [EDITED], "{disk:?}");
        let mut after = files(&held);
        after.insert(EDITED.to_string(), "edit".to_string());
        assert_eq!(space.holds(), after, "{disk:?}");
    });
}

/// A disk too full for the way back has room for it once the new files that
/// never went in are gone.
#[test]
fn the_way_back_gets_the_room_of_what_never_went_in() {
    const FIRST: &str = "a-goes-in-and-has-to-come-out.txt";
    const SECOND: &str = "m-does-not-go-in.txt";
    on_each_disk(|disk| {
        for refused in [false, true] {
            let held: Files = &[(FIRST, "old"), (SECOND, "old"), ("z.txt", "old")];
            let space = Space::new(held);
            let origin = space.config.origin_id;
            let own = space.path(&format!(".instafy/origin-staging/{origin}/rollback"));
            acts_at(SECOND, move |_| {
                FAILS.set((!refused).then_some(Errno::IO));
            });
            let first = space.path(FIRST);
            acts_at(FIRST, move |_| {
                if fs::read_to_string(&first).is_ok_and(|holds| holds == "new") {
                    let hands = fs::read_dir(&own).unwrap().next().unwrap().unwrap();
                    let unused = hands.path().join("entry-00000002").exists();
                    FAILS.set(unused.then_some(Errno::IO));
                }
            });
            let saved = space.save(Save {
                writes: &[(FIRST, "new"), (SECOND, "new"), ("z.txt", "new")],
                read: &[(SECOND, Some(if refused { "other" } else { "old" }))],
                ..Save::default()
            });
            assert!(saved.is_err(), "{disk:?}: {saved:?}");
            assert_eq!(space.holds(), files(held), "{disk:?}: {saved:?}");
        }
    });
}

/// After a power cut each path must hold its old or its new file whole, and
/// what was answered must be there: every new file is on the drive before
/// the first goes in, and every folder after the last did. Each exchange
/// names the space's file first, for a program that watches the folder.
#[test]
fn a_save_reaches_the_drive_in_an_order_that_outlasts_a_power_cut() {
    let space = Space::new(&[
        ("a.txt", "old"),
        ("b/c.txt", "old"),
        ("gone.txt", "old"),
        ("same.txt", "new"),
    ]);
    STEPS.take();
    let (_, mut transaction) = space
        .apply(Save {
            writes: &[
                ("a.txt", "new"),
                ("b/c.txt", "new"),
                ("made/d.txt", "new"),
                ("same.txt", "new"),
            ],
            deletes: &["gone.txt"],
            ..Save::default()
        })
        .expect("the save goes through");
    assert_eq!(
        STEPS.take(),
        [
            "move entry-00000000 entry-00000000",
            "flush file",
            "move entry-00000001 entry-00000001",
            "flush file",
            "move entry-00000002 entry-00000002",
            "flush file",
            "flush file",
            "settle",
            "trade a.txt entry-00000000",
            "trade c.txt entry-00000001",
            "trade d.txt entry-00000002",
            "move entry-00000002 d.txt",
            "move gone.txt delete-00000000",
            "flush folder",
            "flush folder",
            "flush folder",
            "settle",
        ]
    );
    transaction.rollback().expect("undone");
    let undone = STEPS.take();
    assert_eq!(undone[0], "trade gone.txt delete-00000000");
    assert_eq!(undone[undone.len() - 2..], ["flush folder", "settle"]);
}

/// With the staging folder on another disk than the space, and the space's
/// own folders on disks of their own, a new file gets to its place as a copy
/// and an undo takes it out again. A file there cannot be replaced, as
/// before, and then nothing changes.
#[test]
fn folders_on_other_disks_take_new_files_as_copies() {
    let elsewhere = TempDir::new().unwrap();
    on_each_disk(|disk| {
        for apart in [Apart::Linux, Apart::Mac] {
            let mut space = Space::new(&[("a.txt", "old")]);
            space.config.staging_base = Some(elsewhere.path().to_path_buf());
            let made: Files = &[("b.txt", "new"), ("made/c.txt", "new")];
            FOLDERS.set(apart);
            STEPS.take();

            let (_, mut transaction) = space
                .apply(Save {
                    writes: made,
                    read: &[("b.txt", None), ("made/c.txt", None)],
                    runnable: Some(true),
                    ..Save::default()
                })
                .expect("the save goes through");
            let both = files(&[("a.txt", "old"), made[0], made[1]]);
            assert_eq!(space.holds(), both, "{disk:?}, {apart:?}");
            #[cfg(unix)]
            for (path, _) in made {
                use std::os::unix::fs::PermissionsExt as _;
                let mode = fs::metadata(space.path(path)).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o755, "{path}: {disk:?}, {apart:?}");
            }
            // That disk must keep the copy before it has its name, and then that.
            let steps = STEPS.take();
            let named = (steps.iter())
                .position(|step| step.starts_with("move .instafy-apply-"))
                .unwrap();
            assert_eq!(steps[named - 2..named], ["flush file", "settle"]);
            assert_eq!(steps[named + 1], "settle");
            space.write("b.txt", "on top");
            transaction.rollback().expect("undone");
            let after = files(&[("a.txt", "old"), ("b.txt", "on top")]);
            assert_eq!(space.holds(), after, "{disk:?}, {apart:?}");

            let failed = space
                .save(Save {
                    writes: &[("made/c.txt", "new"), ("a.txt", "new")],
                    ..Save::default()
                })
                .expect_err("a file on another disk cannot be replaced");
            assert!(matches!(failed, OriginError::Internal(_)), "{failed:?}");
            assert_eq!(space.holds(), after, "{disk:?}, {apart:?}");
            FOLDERS.set(Apart::No);
        }
    });
}
