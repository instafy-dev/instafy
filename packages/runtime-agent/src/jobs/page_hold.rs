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
//!   refused whole, before it writes anything ([`refused_patch_words`]).
//! - **As a command ends** (`PostToolUse`, on the call that sees it end): what it changed under a
//!   held page's folder that it reached goes back as it was when the turn began, as the turn's own
//!   put-back reads and restores it ([`HeldPages::put_back`]), and what the model reads of the
//!   command is that, in place of what it printed of a page that is as it was
//!   ([`put_back_words`]).
//!
//! Each says where this chat's page goes, so the turn goes on and makes its own page. A hook that
//! fails, or takes longer than its timeout, lets the step through, as Codex does with any hook: the
//! turn's end puts back what that step changed, as before. So it does for a command whose writes go
//! on after it ends (one it left running in the background), and for one that writes there only
//! through a script file it runs, which names no path of the page. Each step the hooks refused or
//! put back is written down beside the hold ([`HeldPages::take_down_held_steps`]), so the turn's
//! record of the held write names it. A runtime on Windows, whose hooks Codex starts with another
//! shell, has no such hooks: there the turn's end alone puts back.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use codex_apply_patch::{ApplyPatchArgs, Hunk, MaybeApplyPatch};
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::PathUri;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tracing::warn;

use super::{
    GitStatusEntry, HeldPages, KeptFile, RecordedPage, Spellings, TurnSteps, workspace_path,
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

    /// The words that refuse `patch`, when a file it names (`cwd` being where it runs) is in a
    /// held page's folder, a file it moves one to included: the whole patch, so nothing of it is
    /// written there or anywhere else.
    fn refuse(&self, dir: &Path, patch: &ApplyPatchArgs, cwd: &Path) -> Option<String> {
        let held = self.held_pages(dir, false);
        let from = match patch.workdir.as_deref() {
            Some(workdir) => cwd.join(workdir),
            None => cwd.to_path_buf(),
        };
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
                let Some(path) = workspace_path(&spellings, &from.join(path).to_string_lossy())
                else {
                    continue;
                };
                let Some(page) = held.page_of(&path) else {
                    continue;
                };
                if !pages.iter().any(|named| named.folder == page.folder) {
                    pages.push(page.clone());
                }
                paths.insert(path);
            }
        }
        if pages.is_empty() {
            return None;
        }
        write_down(dir, &json!({ "refused": paths }));
        Some(refused_patch_words(&pages))
    }

    /// Puts back what `command`, run in `cwd`, changed under a held page's folder that it reached,
    /// as the turn's own put-back would once the turn is done, and returns the words the model
    /// reads of it. Nothing when it reached no held page, changed nothing there, or nothing can
    /// say what changed.
    async fn put_back_command(&self, dir: &Path, command: &str, cwd: &Path) -> Option<String> {
        let start = self.start.as_ref()?;
        let steps = TurnSteps::of_events(
            &self.workspace,
            &[json!({"type": "item.completed", "item": {
                "type": "command_execution", "command": command,
                "command_argv": ["bash", "-lc", command], "cwd": cwd.to_string_lossy(),
            }})],
        );
        if !self
            .pages
            .iter()
            .any(|(page, held)| *held && steps.pointed_at(&page.folder))
        {
            return None;
        }
        let mut held = self.held_pages(dir, true);
        held.put_back(&self.workspace, Some(start), steps).await;
        if held.changed.is_empty() {
            return None;
        }
        let mut pages: Vec<RecordedPage> = Vec::new();
        for page in held.changed.iter().filter_map(|path| held.page_of(path)) {
            if !pages.iter().any(|named| named.folder == page.folder) {
                pages.push(page.clone());
            }
        }
        write_down(dir, &json!({ "putBack": held.restored }));
        Some(put_back_words(&pages, held.left().next().is_none()))
    }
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

/// Where this chat's page goes: a folder of its own, started as Instafy's page server starts one
/// when that server serves every page named. A page another command serves (a map's host) is
/// started as its own skill says.
fn own_folder(pages: &[RecordedPage]) -> &'static str {
    let served_by_the_page_server = |page: &RecordedPage| {
        page.entry
            .get("server")
            .and_then(JsonValue::as_array)
            .is_some_and(|server| {
                server.first().and_then(JsonValue::as_str) == Some("instafy")
                    && server.get(1).and_then(JsonValue::as_str) == Some("bind")
            })
    };
    if pages.iter().all(served_by_the_page_server) {
        "This chat's page goes in its own folder (`instafy bind init sites/<name>`)"
    } else {
        "This chat's page goes in its own folder"
    }
}

/// What a patch that would change a held page is refused with. Codex shows it as "Command blocked
/// by PreToolUse hook: <this>. Command: <the patch>", so it has no full stop of its own.
fn refused_patch_words(pages: &[RecordedPage]) -> String {
    format!(
        "{}: nothing was written. {}",
        read_only(pages),
        own_folder(pages)
    )
}

/// What the model reads of a command whose change to a held page went back as it ended, in place
/// of what it printed, which told of a page that is as it was. When some of it could not go back
/// (`all_back` false), it says so; the turn's end tries again, and its reply says what stayed.
fn put_back_words(pages: &[RecordedPage], all_back: bool) -> String {
    let what = if all_back {
        "what this command changed there is back as it was"
    } else {
        "this command changed it, and not all of that could be put back"
    };
    format!("{}: {what}. {}.", read_only(pages), own_folder(pages))
}

/// What Codex's page hook answers for one hook `input`, the turn's hold being `hold_file`: the
/// words that refuse a patch, or that say a command's change went back as it ended, or nothing,
/// which leaves the step as it is. Codex's input names the hook's event, the tool, its command
/// (the patch, for the patch tool) and where it runs.
pub(super) async fn answer(hold_file: &Path, input: &[u8]) -> Option<String> {
    let input: JsonValue = serde_json::from_slice(input).ok()?;
    let event = input.get("hook_event_name").and_then(JsonValue::as_str)?;
    let tool = input.get("tool_name").and_then(JsonValue::as_str)?;
    let command = input
        .pointer("/tool_input/command")
        .and_then(JsonValue::as_str)?;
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
        // A command that is a patch Codex applies itself (`apply_patch <<'EOF'`): read only when
        // its text could be one, since the shell grammar is slow on some scripts.
        ("PreToolUse", "Bash")
            if command.contains("apply_patch") || command.contains("applypatch") =>
        {
            let argv = ["bash", "-lc", command].map(str::to_string);
            let at = PathUri::from_abs_path(&AbsolutePathBuf::from_absolute_path(&cwd).ok()?);
            match codex_apply_patch::maybe_parse_apply_patch(&argv, &at) {
                MaybeApplyPatch::Body(patch) => hold.refuse(dir, &patch, &cwd),
                _ => None,
            }
        }
        ("PostToolUse", "Bash") => hold.put_back_command(dir, command, &cwd).await,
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
