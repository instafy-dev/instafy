//! A step that would change a page another chat made fails at that step.
//!
//! [`HeldPages`] put such a change back once the turn's model was done. A fresh chat's page request
//! then patched another chat's page twice and checked it, unaware: once it was done, its reply about
//! that change gave way to the line that it hadn't made it, with no page of its own, and the news
//! it had read went with it (a local test, Nov 25). A turn's Codex runs with no approval and full
//! access, so nothing refuses a step before it runs, and the runtime reads a step from the run's
//! events only once it ran. Codex runs the hooks its managed requirements name, though, as it runs
//! the guard that keeps it from starting Claude Code ([`crate::codex_claude_guard`]). A turn that
//! holds a page gets two more there (`crate::codex`), each starting runtime-agent's own executable
//! with [`PAGE_HOLD_FLAG`] and the turn's hold, a file the runtime writes as the turn begins
//! ([`HeldPages::hold_steps`]):
//!
//! - **Before a patch** (`PreToolUse`, on Codex's patch tool and on a command that is a patch Codex
//!   applies itself, `apply_patch <<'EOF'`): a patch that names a file in a held page's folder is
//!   refused whole, before it writes anything ([`refused_patch_words`]). Its paths are read where
//!   Codex writes them (a `..` that leaves the workspace and comes back into it), and as the folder
//!   reads them (through a link, or in another letter case on a Mac).
//! - **Before a command** (`PreToolUse`) that reaches a held page ([`TurnSteps`]: a path of it, in
//!   the command's words or in a script file it runs), what the folder holds there is noted beside
//!   the hold, by the command's call.
//! - **As that command ends** (`PostToolUse`, on the call that sees it end): what changed there
//!   since it began is the command's, and goes back as it was when the turn began, by the bytes the
//!   space's latest save holds or the turn kept, never through the space's repository, whose index
//!   the runtime alone writes. What the model reads of the command is that, in place of what it
//!   printed of a page that is as it was ([`put_back_words`]). What changed there before the
//!   command began (a viewer's click the page's own server saved) is not the command's: its words
//!   and output stay as they were, and the turn's end reads that change as it always has.
//!
//! Each says where this chat's page is, or goes, so the turn goes on and makes or changes its own
//! page. A hook that fails, or takes longer than its timeout, lets the step through, as Codex does
//! with any hook: the turn's end puts back what that step changed, as before, when a step of the
//! turn reached the page. What no step reached is never put back, at the step or at the end: a
//! command whose writes go on after it ends (one it left running in the background) is read only at
//! the turn's end, and a write through a path no command or script file spells out (a path a
//! script builds from its parts) reaches nothing. Each step the hooks refused or put back is written
//! down beside the hold ([`HeldPages::take_down_held_steps`]), so the turn's record of the held
//! write names it. A runtime on Windows, whose hooks Codex starts with another shell, has no such
//! hooks: there the turn's end alone puts back.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use codex_apply_patch::{ApplyPatchArgs, Hunk, MaybeApplyPatch};
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::PathUri;
use origin_http_server::workspace_fs::WorkspaceDir;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use sha2::{Digest, Sha256};
use tracing::warn;

use super::{
    GitStatusEntry, HeldPages, KeptFile, RecordedPage, Spellings, TurnSteps, is_under, lexically,
    put_unsaved_back,
};

/// The flag Codex's page hooks start runtime-agent's own executable with, before the turn's hold
/// file: it runs [`run_page_hold_hook`].
pub const PAGE_HOLD_FLAG: &str = "--codex-page-hold";

/// The hold's file, in a folder of its own.
const HOLD_FILE: &str = "hold.json";

/// Beside it, a line for each step the hooks refused or put back.
const STEPS_FILE: &str = "steps.jsonl";

/// The most hook input read: a patch and a few fields. Past it, nothing is refused at the step.
const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;

/// The skill a turn makes a page of its own with, which the words name to a chat that has none.
const PAGE_SKILL: &str = "instafy-interactive-artifacts";

/// How many of this chat's own pages the words name.
const MAX_OWN_PAGES_NAMED: usize = 3;

/// What the hooks read of a turn's hold, as the turn began.
#[derive(Debug, Serialize, Deserialize)]
struct Hold {
    /// The turn's workspace, as an absolute path.
    workspace: PathBuf,
    /// The space's pages, each with whether the turn holds it.
    pages: Vec<(RecordedPage, bool)>,
    /// The folder's status as the turn began, for the paths under a held page; None when it could
    /// not be read, and nothing can say what a command changed.
    start: Option<HashMap<String, GitStatusEntry>>,
    /// Each held path not saved as the turn began that the turn kept: its bytes then, in a file of
    /// the hold, or None when it was gone then.
    unsaved: BTreeMap<String, Option<KeptOnDisk>>,
}

/// A file's bytes as the turn kept them ([`KeptFile`]), in a file of the hold.
#[derive(Debug, Serialize, Deserialize)]
struct KeptOnDisk {
    file: String,
    executable: bool,
    modified: Option<std::time::SystemTime>,
}

/// What the folder held under the held pages a command reached, as the command began: the
/// folders of those pages and the status of their paths then. Written beside the hold by the
/// command's call, and taken away as it ends.
#[derive(Debug, Serialize, Deserialize)]
struct Before {
    folders: Vec<String>,
    status: HashMap<String, GitStatusEntry>,
}

impl Before {
    /// The file of a command's call: named by the call's digest, so no id names a path.
    fn file(dir: &Path, call: &str) -> PathBuf {
        let digest: String = Sha256::digest(call.as_bytes())
            .iter()
            .take(16)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        dir.join(format!("before-{digest}.json"))
    }

    /// Takes what was noted as the command of `call` began, or None when nothing was.
    fn take(dir: &Path, call: &str) -> Option<Self> {
        let file = Self::file(dir, call);
        let text = std::fs::read(&file).ok()?;
        let _ = std::fs::remove_file(&file);
        serde_json::from_slice(&text).ok()
    }
}

impl HeldPages {
    /// Writes the turn's hold for Codex's page hooks, when the turn holds a page: the space's
    /// pages, the folder's status as the turn began (`start`) for the paths under a held page, and
    /// the bytes the turn kept of those not saved then. It is a folder of its own that only this
    /// user can read, kept while the turn runs. Returns its file, which the turn's Codex runs hand
    /// their hooks (`CodexRunOptions::held_pages_hold`), or None: nothing held, a runtime whose
    /// hooks run with no POSIX shell, or a hold that could not be written, which leaves the turn's
    /// end to put back.
    pub(in crate::jobs) fn hold_steps(
        &mut self,
        workspace_dir: &Path,
        start: Option<&HashMap<String, GitStatusEntry>>,
    ) -> Option<PathBuf> {
        if !cfg!(unix) || !self.holds_any() {
            return None;
        }
        match self.write_hold(workspace_dir, start) {
            Ok((dir, file)) => {
                self.hold = Some(dir);
                Some(file)
            }
            Err(error) => {
                warn!(
                    ?error,
                    "could not write the turn's hold on another chat's pages: its steps are put back once the turn is done"
                );
                None
            }
        }
    }

    fn write_hold(
        &self,
        workspace_dir: &Path,
        start: Option<&HashMap<String, GitStatusEntry>>,
    ) -> std::io::Result<(tempfile::TempDir, PathBuf)> {
        let dir = tempfile::Builder::new()
            .prefix("instafy-page-hold-")
            .tempdir()?;
        let mut unsaved = BTreeMap::new();
        for (at, (path, kept)) in self.unsaved.iter().enumerate() {
            let on_disk = match kept {
                None => None,
                Some(kept) => {
                    let file = format!("kept-{at}");
                    std::fs::write(dir.path().join(&file), &kept.bytes)?;
                    Some(KeptOnDisk {
                        file,
                        executable: kept.executable,
                        modified: kept.modified,
                    })
                }
            };
            unsaved.insert(path.clone(), on_disk);
        }
        let hold = Hold {
            // A hook runs in the turn's own folder: a relative path would lead elsewhere there.
            workspace: std::path::absolute(workspace_dir)?,
            pages: self.pages.clone(),
            start: start.map(|status| {
                status
                    .iter()
                    .filter(|(path, _)| self.holds(path))
                    .map(|(path, entry)| (path.clone(), entry.clone()))
                    .collect()
            }),
            unsaved,
        };
        let file = dir.path().join(HOLD_FILE);
        std::fs::write(&file, serde_json::to_vec(&hold)?)?;
        Ok((dir, file))
    }

    /// Takes down the paths of each step Codex's page hooks refused or put back, as they wrote
    /// them beside the turn's hold.
    pub(super) fn take_down_held_steps(&mut self) {
        let Some(dir) = self.hold.as_ref() else {
            return;
        };
        let Ok(text) = std::fs::read_to_string(dir.path().join(STEPS_FILE)) else {
            return;
        };
        let mut held = BTreeSet::new();
        for step in text
            .lines()
            .filter_map(|line| serde_json::from_str::<JsonValue>(line).ok())
        {
            for key in ["refused", "putBack"] {
                held.extend(
                    step.get(key)
                        .and_then(JsonValue::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(JsonValue::as_str)
                        .filter(|path| self.holds(path))
                        .map(str::to_string),
                );
            }
        }
        self.held_at_step.extend(held);
    }
}

impl Hold {
    fn read(file: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(file).ok()?).ok()
    }

    /// The pages the turn holds, as it began, with the bytes it kept of what wasn't saved then
    /// when `with_kept` (a put-back needs them, a patch's check doesn't). A kept file that is gone
    /// can't be put back.
    fn held_pages(&self, dir: &Path, with_kept: bool) -> HeldPages {
        let unsaved = if with_kept {
            self.unsaved
                .iter()
                .filter_map(|(path, kept)| {
                    let kept = match kept {
                        None => None,
                        Some(kept) => Some(KeptFile {
                            bytes: std::fs::read(dir.join(&kept.file)).ok()?,
                            executable: kept.executable,
                            modified: kept.modified,
                        }),
                    };
                    Some((path.clone(), kept))
                })
                .collect()
        } else {
            HashMap::new()
        };
        HeldPages {
            pages: self.pages.clone(),
            unsaved,
            ..HeldPages::default()
        }
    }

    /// The pages this chat made, the most recently opened first.
    fn own_pages(&self) -> Vec<&RecordedPage> {
        self.pages
            .iter()
            .filter(|(page, held)| page.chat.is_some() && !held)
            .map(|(page, _)| page)
            .take(MAX_OWN_PAGES_NAMED)
            .collect()
    }

    /// The words that refuse `patch`, when a file it names (`cwd` being where it runs) is in a
    /// held page's folder, a file it moves one to included: the whole patch, so nothing of it is
    /// written there or anywhere else. A path is read where Codex writes it, and as the folder
    /// reads that ([`Spellings::on_disk`]).
    fn refuse(&self, dir: &Path, patch: &ApplyPatchArgs, cwd: &Path) -> Option<String> {
        let held = self.held_pages(dir, false);
        let from = lexically(cwd);
        let spellings = Spellings::of(&self.workspace);
        let mut paths = BTreeSet::new();
        let mut pages: Vec<RecordedPage> = Vec::new();
        for hunk in &patch.hunks {
            let named: Vec<&Path> = match hunk {
                Hunk::UpdateFile {
                    path, move_path, ..
                } => std::iter::once(path.as_path())
                    .chain(move_path.as_deref())
                    .collect(),
                other => vec![other.path()],
            };
            for path in named {
                let written = lexically(&from.join(path));
                let spelled = [spellings.inside(&written), spellings.on_disk(&written)];
                for path in spelled
                    .into_iter()
                    .flatten()
                    .filter(|parts| !parts.is_empty())
                {
                    let path = path.join("/");
                    let Some(page) = held.page_of(&path) else {
                        continue;
                    };
                    if !pages.iter().any(|named| named.folder == page.folder) {
                        pages.push(page.clone());
                    }
                    paths.insert(path);
                }
            }
        }
        if pages.is_empty() {
            return None;
        }
        write_down(dir, &json!({ "refused": paths }));
        Some(refused_patch_words(&pages, &self.own_pages()))
    }

    /// The folders of the held pages `command`, run in `cwd`, reaches ([`TurnSteps`]).
    fn reached(&self, command: &str, cwd: &Path) -> Vec<String> {
        let steps = TurnSteps::of_events(
            &self.workspace,
            &[json!({"type": "item.completed", "item": {
                "type": "command_execution", "command": command,
                "command_argv": ["bash", "-lc", command], "cwd": cwd.to_string_lossy(),
            }})],
        );
        self.pages
            .iter()
            .filter(|(page, held)| *held && steps.pointed_at(&page.folder))
            .map(|(page, _)| page.folder.clone())
            .collect()
    }

    /// The status of the paths under the held pages in `folders` now, or None when it can't be
    /// read.
    async fn status_in(
        &self,
        held: &HeldPages,
        folders: &[String],
    ) -> Option<HashMap<String, GitStatusEntry>> {
        let status = super::super::collect_git_status_porcelain(&self.workspace).await?;
        Some(
            status
                .into_iter()
                .filter(|(path, _)| {
                    held.holds(path) && folders.iter().any(|folder| is_under(path, folder))
                })
                .collect(),
        )
    }

    /// Notes what the folder holds under the held pages `command` reaches, as it begins, by its
    /// `call`: what changed there by the time it ends is the command's ([`Self::put_back_command`]).
    async fn note_before(&self, dir: &Path, command: &str, cwd: &Path, call: &str) {
        if self.start.is_none() {
            return;
        }
        let folders = self.reached(command, cwd);
        if folders.is_empty() {
            return;
        }
        let held = self.held_pages(dir, false);
        let Some(status) = self.status_in(&held, &folders).await else {
            return;
        };
        let noted = serde_json::to_vec(&Before { folders, status })
            .map_err(std::io::Error::other)
            .and_then(|text| std::fs::write(Before::file(dir, call), text));
        if let Err(error) = noted {
            warn!(
                ?error,
                "could not note another chat's page as a command began: nothing is said of its change as it ends, and the turn's end reads it"
            );
        }
    }

    /// Puts back what the command of `call` changed under a held page it reached, as it was when
    /// the turn began, and returns the words the model reads of it. What changed is what differs
    /// from the folder as the command began ([`Self::note_before`]). Nothing when it reached no
    /// held page, changed nothing there, or nothing can say what it changed: nothing was noted as
    /// it began (that hook failed), and the turn's end reads it as it always has.
    async fn put_back_command(&self, dir: &Path, call: Option<&str>) -> Option<String> {
        let start = self.start.as_ref()?;
        let Before {
            folders,
            status: since,
        } = Before::take(dir, call?)?;
        let held = self.held_pages(dir, true);
        // A card the command opened may have written the record without the page: as the turn's
        // own put-back does, its entry goes back.
        held.keep_rows(&self.workspace);
        let now = self.status_in(&held, &folders).await?;
        let mut changed: BTreeSet<String> = super::super::git_status_delta_paths(&since, &now)
            .into_iter()
            .collect();
        changed.extend(
            since
                .keys()
                .filter(|path| !now.contains_key(*path))
                .cloned(),
        );
        if changed.is_empty() {
            return None;
        }
        let mut restored = Vec::new();
        for path in &changed {
            let back = match held.unsaved.get(path) {
                // Not saved when the turn began: to the bytes it held then.
                Some(kept) => put_unsaved_back(&self.workspace, path, kept.as_ref()),
                // Not saved then, and its bytes weren't kept: it can't go back.
                None if start.contains_key(path) => false,
                // Saved then: as the space's latest save holds it.
                None => put_saved_back(&self.workspace, path).await,
            };
            if back {
                restored.push(path.clone());
            }
        }
        if restored.len() < changed.len() {
            warn!(
                paths = ?changed.iter().filter(|path| !restored.contains(path)).collect::<Vec<_>>(),
                "a command's change under a page another chat made was not put back as it ended: the turn's end tries again"
            );
        }
        let mut pages: Vec<RecordedPage> = Vec::new();
        for page in changed.iter().filter_map(|path| held.page_of(path)) {
            if !pages.iter().any(|named| named.folder == page.folder) {
                pages.push(page.clone());
            }
        }
        write_down(dir, &json!({ "putBack": restored }));
        Some(put_back_words(
            &pages,
            &self.own_pages(),
            restored.len() == changed.len(),
        ))
    }
}

/// Puts `path`, a held path saved when the turn began, back as the space's latest save holds it:
/// its bytes, as a checkout writes them, or no file when the save has none. True when it is back.
///
/// Only the file is written, never the space's repository: Codex ends a hook it stops (Stop, or
/// its timeout) by killing it, and a `git restore` killed while it held the repository's index
/// would leave the index locked, and every save after it failing. Whatever the command changed in
/// the index itself, the turn's end puts back, in the runtime's own process.
///
/// A path to which an attribute gives a filter is left to the turn's end too: what the save holds
/// for it need not be what the file held ([`crate::git_env::paths_with_a_filter`]). Every
/// attributes file above it counts here, since only the turn's end knows which of them the turn
/// wrote.
async fn put_saved_back(workspace: &Path, path: &str) -> bool {
    let above: Vec<String> = Path::new(path)
        .ancestors()
        .skip(1)
        .map(|folder| folder.join(".gitattributes").to_string_lossy().into_owned())
        .collect();
    let filtered =
        crate::git_env::paths_with_a_filter(workspace, &[path.to_string()], &above).await;
    if !filtered.is_empty() {
        warn!(
            path,
            "a file with a filter is not put back as a command ends"
        );
        return false;
    }
    let Some(listed) = read_from_the_save(
        workspace,
        &["ls-tree", "-z", "--full-tree", "HEAD", "--", path],
    )
    .await
    else {
        return false;
    };
    let Ok(workspace_dir) = WorkspaceDir::open(workspace) else {
        return false;
    };
    // `<mode> <type> <object>\t<path>`, or nothing for a path the save doesn't hold.
    let mode = listed
        .split(|byte| *byte == b' ')
        .next()
        .filter(|_| !listed.is_empty());
    let executable = match mode {
        None => {
            return match workspace_dir.remove_file(path) {
                Ok(()) => true,
                Err(error) => error.kind() == std::io::ErrorKind::NotFound,
            };
        }
        Some(b"100644") => false,
        Some(b"100755") => true,
        // A link or a nested repository: the turn's end puts it back.
        Some(_) => return false,
    };
    let Some(bytes) = read_from_the_save(
        workspace,
        &["cat-file", "--filters", &format!("HEAD:{path}")],
    )
    .await
    else {
        return false;
    };
    workspace_dir
        .replace_file(path, &mut bytes.as_slice(), executable)
        .is_ok()
}

/// What a `git` command that only reads the space's repository prints, run as the runtime runs
/// its own ([`super::super::workspace_git_command`]), or None when it fails. No filter the
/// repository's settings name runs: a file's bytes are the saved ones, with the line endings that
/// its attributes and those settings ask for.
async fn read_from_the_save(workspace: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut command = super::super::workspace_git_command(workspace, args)
        .await
        .ok()?;
    command
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .await
        .ok()
        .filter(|output| output.status.success())
        .map(|output| output.stdout)
}

/// Writes down a step the hooks refused or put back, beside the hold.
fn write_down(dir: &Path, step: &JsonValue) {
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(STEPS_FILE))
        .and_then(|mut file| file.write_all(format!("{step}\n").as_bytes()));
    if let Err(error) = written {
        warn!(
            ?error,
            "could not write down a step held at another chat's page"
        );
    }
}

/// The held pages a step reached, named: “<title>”, or `<folder>/` for a page with none.
fn read_only(pages: &[RecordedPage]) -> String {
    let names: Vec<String> = pages
        .iter()
        .map(|page| match &page.title {
            Some(title) => format!("“{title}”"),
            None => format!("`{}/`", page.folder),
        })
        .collect();
    match names.as_slice() {
        [name] => format!("{name} is another chat's page, read-only here"),
        [first @ .., last] => format!(
            "{} and {last} are other chats' pages, read-only here",
            first.join(", ")
        ),
        [] => String::new(),
    }
}

/// Where this chat's page is, or goes. A chat that made a page has it named, by its title and
/// folder, as the turn's own list of the space's pages names it: a change it asks for goes there,
/// and a new page still in a folder of its own. A chat that has made none makes its page in a
/// folder of its own, with what the page skill picks for it (a map's skill for a map, a starter
/// for a comparison), never by the other chat's page's kind.
fn this_chats_page(own: &[&RecordedPage]) -> String {
    let named: Vec<String> = own
        .iter()
        .map(|page| match &page.title {
            Some(title) => format!("“{title}”, in `{}/`", page.folder),
            None => format!("the page in `{}/`", page.folder),
        })
        .collect();
    match named.as_slice() {
        [] => format!("This chat's page goes in its own folder, made as `{PAGE_SKILL}` says"),
        [page] => format!("This chat's page is {page}; a new page goes in its own folder"),
        [first @ .., last] => format!(
            "This chat's pages are {} and {last}; a new page goes in its own folder",
            first.join(", ")
        ),
    }
}

/// What a patch that would change a held page is refused with. Codex prefixes this reason
/// with "Command blocked by PreToolUse hook: " and strips any trailing full stop.
fn refused_patch_words(pages: &[RecordedPage], own: &[&RecordedPage]) -> String {
    format!(
        "{}: nothing was written. {}",
        read_only(pages),
        this_chats_page(own)
    )
}

/// What the model reads of a command whose change to a held page went back as it ended, in place
/// of what it printed, which told of a page that is as it was. When some of it could not go back
/// (`all_back` false), it says so; the turn's end tries again, and its reply says what stayed.
fn put_back_words(pages: &[RecordedPage], own: &[&RecordedPage], all_back: bool) -> String {
    let what = if all_back {
        "what this command changed there is back as it was"
    } else {
        "this command changed it, and not all of that could be put back"
    };
    format!("{}: {what}. {}.", read_only(pages), this_chats_page(own))
}

/// What Codex's page hook answers for one hook `input`, the turn's hold being `hold_file`: the
/// words that refuse a patch, or that say a command's change went back as it ended, or nothing,
/// which leaves the step as it is. Codex's input names the hook's event, the tool, its command
/// (the patch, for the patch tool), where it runs and the step's call, the same before a command
/// and as it ends.
pub(super) async fn answer(hold_file: &Path, input: &[u8]) -> Option<String> {
    let input: JsonValue = serde_json::from_slice(input).ok()?;
    let event = input.get("hook_event_name").and_then(JsonValue::as_str)?;
    let tool = input.get("tool_name").and_then(JsonValue::as_str)?;
    let command = input
        .pointer("/tool_input/command")
        .and_then(JsonValue::as_str)?;
    let call = input
        .get("tool_use_id")
        .and_then(JsonValue::as_str)
        .filter(|call| !call.is_empty());
    let dir = hold_file.parent()?;
    let hold = Hold::read(hold_file)?;
    let cwd = input
        .get("cwd")
        .and_then(JsonValue::as_str)
        .map(PathBuf::from)
        .filter(|cwd| cwd.is_absolute())
        .unwrap_or_else(|| hold.workspace.clone());
    match (event, tool) {
        ("PreToolUse", "apply_patch") => {
            hold.refuse(dir, &codex_apply_patch::parse_patch(command).ok()?, &cwd)
        }
        ("PreToolUse", "Bash") => {
            // A command that is a patch Codex applies itself (`apply_patch <<'EOF'`): read only
            // when its text could be one, since the shell grammar is slow on some scripts.
            if command.contains("apply_patch") || command.contains("applypatch") {
                let argv = ["bash", "-lc", command].map(str::to_string);
                let patch = AbsolutePathBuf::from_absolute_path(&cwd).ok().map(|at| {
                    codex_apply_patch::maybe_parse_apply_patch(&argv, &PathUri::from_abs_path(&at))
                });
                if let Some(MaybeApplyPatch::Body { args, workdir }) = patch {
                    let patch_cwd = workdir.map(|dir| cwd.join(dir)).unwrap_or(cwd);
                    return hold.refuse(dir, &args, &patch_cwd);
                }
            }
            if let Some(call) = call {
                hold.note_before(dir, command, &cwd, call).await;
            }
            None
        }
        ("PostToolUse", "Bash") => hold.put_back_command(dir, call).await,
        _ => None,
    }
}

/// Runs a page hook: reads Codex's hook input from stdin and, when [`answer`] has words for it,
/// writes them to stderr and returns 2, which Codex reads before a patch as its refusal, and as a
/// command ends as what the model reads of it. Anything else returns 0 and writes nothing, so the
/// step is as it was: input it cannot read, a hold that is gone, a step that reached no held page.
/// Exit status 2 and stderr, rather than JSON on stdout, keep the words whole when the shell Codex
/// starts the hook with prints something of its own, as the guard's do.
pub fn run_page_hold_hook(hold_file: &Path) -> i32 {
    let mut input = Vec::new();
    if std::io::stdin()
        .lock()
        .take(MAX_INPUT_BYTES)
        .read_to_end(&mut input)
        .is_err()
    {
        return 0;
    }
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return 0;
    };
    match runtime.block_on(answer(hold_file, &input)) {
        Some(words) => {
            let _ = writeln!(std::io::stderr(), "{words}");
            2
        }
        None => 0,
    }
}
