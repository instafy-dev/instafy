//! Whose page each of the space's pages is, for a turn that may write files.
//!
//! In a new chat, "Make a simple comparison page of the Framework Laptop 13 and 16 from what you
//! already know, without browsing." listed the space's pages, read another chat's comparison in
//! `sites/framework-laptops`, deleted its data and wrote its own there, so that chat's card showed
//! the new page. The rule the turn read left it to judge whether the person named that page, and
//! nothing told it which chat made the folder. So the turn is told, page by page, whether this chat
//! made it or another one did: a fact in place of that judgement.
//!
//! The fact is the space's record of its pages, [`PAGES_RECORD`] in the space's own folder:
//! `instafy preview open` writes each page there with the chat that made it, the first time that
//! folder's card is opened, and keeps that chat when another one opens the same folder again. It
//! is read from the record, not from the chat's history, so a long chat whose own page has left
//! its history still sees that page as its own.
//!
//! The record is kept with the space's files, under `.instafy/` (never saved, published, listed
//! or copied into a scoped worker's copy), so a stopped space's next machine finds it where the
//! folder itself is kept, though the CLI's own record of its previews, in the home folder, is
//! gone. It does not outlast the folder: no save holds it, so a hosted space starts without it
//! after every release (the node that held the folder is replaced) and whenever an idle checkout
//! is cloned again. The first chat to open a page's card then became its maker, a check that
//! passes in any chat posts that card, and the chat that really made the page had its edits put
//! back under a line that said another chat had made it. So:
//!
//! - The controller keeps which chat made each page, written when the page's card is posted, and
//!   gives a leased turn the space's pages (`space_pages` in the job's payload). They are taken
//!   over the record here before the turn reads it ([`take_the_controllers_pages`]): the record
//!   in the folder is this machine's copy, and the controller's is the one that decides.
//! - A page reads with no chat when its chat is gone for the person the turn runs for (it no
//!   longer exists, they moved it to Trash, or it is a thread nobody asks in): the controller
//!   leaves that chat out, so such a page is not read-only in every chat for good.
//! - An open gives a folder the record does not hold to its own chat only when the turn that
//!   opens it made the folder: as a turn that may write files begins, the folders that are in
//!   the workspace are written down ([`write_down_the_turns_folders`]), and the CLI reads a
//!   folder among them as there before the turn, whose open claims it for no chat.
//!
//! A controller from before it kept the record sends no pages, and the record here stands as it
//! is, with the last rule alone.
//!
//! A page another chat made is read-only here, and the runtime holds it to that ([`HeldPages`]).
//! Told so in words, a new chat's turn still deleted another chat's comparison data and typed it
//! again with a stray character, and that page was broken until a later turn mended it in passing
//! (a local test, Nov 9). So a step that would change such a page fails at that step
//! ([`page_hold`]): a patch there is refused before it writes anything, and what a command wrote
//! there goes back as the command ends, each saying so in the step's own output with where this
//! chat's page is or goes, so the turn goes on and makes or changes its own. What a step changed
//! there anyway goes back as it was when the turn began once the turn's model is done, a file the
//! turn returns there is never written, and the reply says which page it didn't change, under what
//! the turn found. The person changes that page in the chat that made it, as an artifact belongs
//! to its conversation in other chat apps. An automation's run has no chat to ask in: nothing
//! holds a page for it. Holding can be switched off on a runtime ([`HOLD_PAGES_ENV`]): a turn is
//! then told the same, and nothing is refused, put back or kept from being written.
//!
//! A page whose chat is not recorded is a page from before the record: a wake that starts its site
//! again ([`record_woken_page`]) writes it down with no chat, so no later open claims it. Nothing
//! says which chat made it, so a turn is told just that, and nothing holds it: told it was another
//! chat's, the chat that made it could no longer change it.
//!
//! Only pages made for the person are listed: a site served by Instafy's page server
//! (`instafy bind serve`) or by a command an installed skill provides (a map's host). The person's
//! own app or site, served by its own server from the workspace or from a folder of it (an
//! imported repository), is no such page: it changes as the person asks, from any chat.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path};

use origin_http_server::workspace_fs::{WorkspaceDir, WorkspaceEntryKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tracing::{info, warn};
use uuid::Uuid;

use super::{CodexFileDescriptor, GitStatusEntry};

#[path = "page_hold.rs"]
pub(crate) mod page_hold;

/// The space's record of its pages, relative to its workspace. `instafy preview open` writes it
/// (the CLI's `space-pages.ts`), and so does a wake ([`record_woken_page`]).
pub(crate) const PAGES_RECORD: &str = ".instafy/pages/pages.json";
const PAGES_RECORD_DIR: &str = ".instafy/pages";
/// The record's folder holds nothing a save, a status or a person's own git should see.
const PAGES_RECORD_IGNORE: &[u8] = b"*\n";
/// At most this many pages are listed, the most recently opened first.
const MAX_PAGES: usize = 12;
/// Keep the controller's full lease (`previews/pages.rs`), as the CLI does. Even a page
/// outside the short list in the prompt needs its owner for write checks.
const MAX_RECORDED: usize = 200;
/// The longest title the CLI records (its `MAX_TITLE_LENGTH`).
const MAX_TITLE_CHARS: usize = 120;
/// The job payload's key for the space's pages as the controller holds them (its
/// `previews/pages.rs`): `{"pages": [{"folder", "title", "server", "openedAt", "conversationId"?}]}`.
pub(crate) const CONTROLLERS_PAGES_KEY: &str = "space_pages";
/// The folders that were in the workspace as the turn began, next to the record: the CLI reads a
/// page folder among them as there before the turn (its `space-pages.ts`).
const TURN_FOLDERS_FILE: &str = "turn-folders.json";
/// How many names deep the turn's folders are written down (`sites/porto`), and how many at most:
/// past that the list says it is not whole, and the CLI reads every folder as there before.
const TURN_FOLDERS_DEPTH: usize = 2;
const MAX_TURN_FOLDERS: usize = 5000;
/// The most names read in one folder while looking for the folders in it: a folder of many files
/// is still read whole.
const MAX_NAMES_IN_A_FOLDER: usize = 50_000;
/// The runtime's switch for holding another chat's page: on unless this is `0`, `false`, `off` or
/// `no`. Off, [`HeldPages`] holds nothing: no change is put back and no returned file is left
/// unwritten, so a problem with holding needs no rollback. A turn is still told which chat made
/// each page and that another chat's page is read-only.
pub(crate) const HOLD_PAGES_ENV: &str = "INSTAFY_HOLD_PAGES";

/// Whether this runtime holds another chat's pages ([`HOLD_PAGES_ENV`]).
pub(crate) fn holding_is_on() -> bool {
    holding_reads_on(std::env::var(HOLD_PAGES_ENV).ok().as_deref())
}

fn holding_reads_on(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|raw| raw.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

/// The lines a turn of `conversation_id` that may write files reads after the rule on whose page it
/// changes: the space's pages made for the person, from the record in `workspace_dir`, each still a
/// folder of it, and each made in this chat or in another, read-only here. `page_commands` are the
/// commands installed skills provide, whose sites are pages too. Empty when there is no record or it
/// holds no such page.
pub(crate) fn space_pages_lines(
    workspace_dir: &Path,
    conversation_id: Option<&Uuid>,
    page_commands: &[String],
) -> String {
    let Some(record) = read_record(workspace_dir) else {
        return String::new();
    };
    forget_gone_pages(workspace_dir, &record);
    pages_lines(&record, conversation_id, page_commands, workspace_dir)
}

/// A page whose folder is gone (an Undo took away the turn that made it) leaves the record, so a
/// page made later in a folder of the same name is written down with the chat that makes it, never
/// with the chat that made the old one. A turn that may write reads the record before it starts,
/// so before any page of its own is there. The record is written only when it is still the one
/// read: an open of another chat writing it meanwhile is never undone.
fn forget_gone_pages(workspace_dir: &Path, record: &JsonValue) {
    let Some(pages) = record.get("pages").and_then(JsonValue::as_array) else {
        return;
    };
    let kept: Vec<&JsonValue> = pages
        .iter()
        .filter(|page| entry_folder(page).is_some_and(|folder| workspace_dir.join(folder).is_dir()))
        .collect();
    if kept.len() == pages.len() {
        return;
    }
    let Ok(dir) = WorkspaceDir::open(workspace_dir).and_then(|w| w.open_dir(PAGES_RECORD_DIR))
    else {
        return;
    };
    let Ok(text) = serde_json::to_string_pretty(&json!({ "version": 1, "pages": kept })) else {
        return;
    };
    if read_record(workspace_dir).as_ref() == Some(record) {
        let _ = dir.replace_file("pages.json", &mut text.as_bytes(), false);
    }
}

fn commands_of(pack: &crate::skill_packs::InstalledPack) -> impl Iterator<Item = &str> {
    let launcher = pack
        .cli
        .as_ref()
        .and_then(|cli| Path::new(&cli.space_path).file_name())
        .and_then(|name| name.to_str());
    pack.bin.iter().map(|bin| bin.name.as_str()).chain(launcher)
}

/// The commands installed skills provide on this runtime: a site one of them serves is a page.
pub(crate) fn installed_page_commands() -> Vec<String> {
    crate::skill_packs::installed_packs()
        .iter()
        .flat_map(commands_of)
        .map(str::to_owned)
        .collect()
}

fn command_owner<'a>(
    program: &str,
    packs: &'a [crate::skill_packs::InstalledPack],
) -> Option<&'a crate::skill_packs::InstalledPack> {
    let mut owners = packs
        .iter()
        .filter(|pack| commands_of(pack).any(|command| command == program));
    let pack = owners.next()?;
    owners.next().is_none().then_some(pack)
}

/// Opening a listening port records the child of a managed pack shim: `node <absolute entry>`.
/// Resolve only an exact, unambiguous installed bin. Keep the saved launch command intact.
fn pack_page_command<'a>(
    server: &[&'a str],
    packs: &'a [crate::skill_packs::InstalledPack],
) -> Option<&'a str> {
    let target = match server {
        ["node", script] if script.starts_with('/') => *script,
        ["node", ..] => return None,
        _ => return server.first().copied(),
    };
    // A lease from the runtime image can reach a machine with a different install directory.
    let image_entry = target
        .strip_prefix(crate::skill_packs::IMAGE_SKILL_PACKS_DIR)
        .and_then(|path| path.strip_prefix('/'))
        .and_then(|path| path.split_once('/'));
    let mut names = packs.iter().flat_map(|pack| {
        pack.bin.iter().filter_map(move |bin| {
            (image_entry == Some((pack.name.as_str(), bin.entry.as_str()))
                || pack.dir.join(&bin.entry).to_str() == Some(target))
            .then_some(bin.name.as_str())
        })
    });
    let name = names.next()?;
    if names.next().is_some() {
        return None;
    }
    command_owner(name, packs)?;
    Some(name)
}

/// Only name a guide when one pack owns this command and its workspace guide is enabled.
fn pack_page_guide(
    workspace_dir: &Path,
    program: &str,
    packs: &[crate::skill_packs::InstalledPack],
) -> Option<String> {
    let pack = command_owner(program, packs)?;
    let skill = super::workspace_memory_io::enabled_skill(workspace_dir, &pack.name)?;
    // A user import can take over the same folder. Link only this pack's exact managed guide.
    let expected = super::runtime_pack_files::space_skill(pack)?;
    let (actual, truncated) =
        super::workspace_memory_io::file_prefix(skill.open_file("SKILL.md").ok()?, expected.len())
            .ok()?;
    if truncated || actual != expected.as_bytes() {
        return None;
    }
    Some(format!(
        "{}/{}/SKILL.md",
        super::learn::SKILLS_ROOT_RELATIVE_PATH,
        pack.name
    ))
}

/// The first entry for each folder still here, in the order the record gives them.
fn present_pages<'a>(workspace_dir: &Path, pages: &'a [JsonValue]) -> Vec<(String, &'a JsonValue)> {
    let mut seen = HashSet::new();
    pages
        .iter()
        .filter_map(|page| {
            let folder = entry_folder(page)?;
            (seen.insert(folder.clone()) && workspace_dir.join(&folder).is_dir())
                .then_some((folder, page))
        })
        .take(MAX_RECORDED)
        .collect()
}

fn page_chat(page: &JsonValue) -> Option<Uuid> {
    page.get("conversationId")
        .and_then(JsonValue::as_str)
        .and_then(|chat| Uuid::parse_str(chat.trim()).ok())
}

/// A wake or a restored row can displace the oldest page without a chat, never a current owner.
fn make_room_for_page(pages: &mut Vec<JsonValue>) -> bool {
    if pages.len() < MAX_RECORDED {
        return true;
    }
    let Some(oldest) = pages.iter().rposition(|page| page_chat(page).is_none()) else {
        return false;
    };
    pages.remove(oldest);
    true
}

/// Writes down the page in `folder` (`serve.cwd`) a wake started again, when the record does not
/// hold it: with its title and server and no chat, as a page from before the record. A page the
/// record holds keeps the chat it records.
pub(crate) fn record_woken_page(
    workspace_dir: &Path,
    folder: &str,
    title: &str,
    argv: &[String],
) -> std::io::Result<()> {
    let Some(folder) = page_folder(folder) else {
        return Ok(());
    };
    let record = read_record(workspace_dir).unwrap_or_else(|| json!({ "version": 1 }));
    let entries = record
        .get("pages")
        .and_then(JsonValue::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if !workspace_dir.join(&folder).is_dir()
        || entries
            .iter()
            .any(|page| entry_folder(page).as_ref() == Some(&folder))
    {
        return Ok(());
    }
    let mut pages: Vec<_> = present_pages(workspace_dir, entries)
        .into_iter()
        .map(|(_, page)| page.clone())
        .collect();
    if !make_room_for_page(&mut pages) {
        return Ok(());
    }
    pages.insert(
        0,
        json!({
            "folder": folder,
            "title": plain_title(title),
            "server": server_of(argv),
            "openedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        }),
    );
    let workspace = WorkspaceDir::open(workspace_dir)?;
    let dir = workspace.create_dir_all(PAGES_RECORD_DIR)?;
    if dir.entry_kind(".gitignore").is_err() {
        dir.replace_file(".gitignore", &mut &PAGES_RECORD_IGNORE[..], false)?;
    }
    let text = serde_json::to_string_pretty(&json!({ "version": 1, "pages": pages }))?;
    dir.replace_file("pages.json", &mut text.as_bytes(), false)?;
    Ok(())
}

/// Takes the space's pages as the controller holds them (a leased job's `payload`) over the
/// record in `workspace_dir`, before the turn reads it:
///
/// - A page the record holds gets the chat the controller holds for its folder, or none when the
///   controller holds none for it: a chat that is gone for the person the turn runs for, a page
///   nobody's, or a folder the controller never wrote down (an entry from before it kept the
///   record, which nothing vouches for).
/// - A page the record lacks, whose folder is in the workspace, is written down as the controller
///   holds it: on a machine that began without the record, each page is its maker's again.
///
/// Nothing is taken from a payload with no such pages (a controller from before it kept the
/// record). The record is written only when it is still the one read.
pub(crate) fn take_the_controllers_pages(workspace_dir: &Path, payload: &JsonValue) {
    let Some(theirs) = payload
        .get(CONTROLLERS_PAGES_KEY)
        .and_then(|pages| pages.get("pages"))
        .and_then(JsonValue::as_array)
    else {
        return;
    };
    let server_of_page = |page: &JsonValue| {
        let mut server = recorded_server(page);
        server.truncate(2);
        // A skill may serve with just its command. The CLI and Node both need
        // a second word to identify the server.
        match server.as_slice() {
            [] | ["instafy" | "instafy-bind" | "instafy-bind.mjs" | "node"] => None,
            words if words.iter().any(|word| word.trim().is_empty()) => None,
            _ => Some(json!(server)),
        }
    };
    let leased = present_pages(workspace_dir, theirs);
    let mut pending: HashMap<_, _> = leased.iter().cloned().collect();
    // Reserve room for every leased folder. Keep the local order, including recent
    // local-only pages where there is room, then append newly learned pages in lease order.
    let mut local_slots = MAX_RECORDED - leased.len();
    let record = read_record(workspace_dir);
    let ours = record
        .as_ref()
        .and_then(|record| record.get("pages"))
        .and_then(JsonValue::as_array)
        .cloned()
        .unwrap_or_default();
    let mut next = Vec::with_capacity(ours.len());
    for (folder, local) in present_pages(workspace_dir, &ours) {
        let page = pending.remove(&folder);
        if page.is_none() {
            if local_slots == 0 {
                continue;
            }
            local_slots -= 1;
        }
        let mut entry = local.clone();
        entry["folder"] = json!(folder);
        // A stale local server (e.g. npm run) can hide a Bind page from the write guard.
        // An absent or malformed command must not erase a known server.
        if let Some(server) = page.and_then(server_of_page) {
            entry["server"] = server;
        }
        if let Some(chat) = page.and_then(page_chat) {
            entry["conversationId"] = json!(chat.to_string());
        } else if let Some(entry) = entry.as_object_mut() {
            entry.remove("conversationId");
        }
        next.push(entry);
    }
    for (folder, page) in leased {
        if !pending.contains_key(&folder) {
            continue;
        }
        let mut entry = json!({
            "folder": folder,
            "title": plain_title(page.get("title").and_then(JsonValue::as_str).unwrap_or_default()),
            "server": server_of_page(page).unwrap_or_else(|| json!([])),
            "openedAt": page.get("openedAt").and_then(JsonValue::as_str).unwrap_or_default(),
        });
        if let Some(chat) = page_chat(page) {
            entry["conversationId"] = json!(chat.to_string());
        }
        next.push(entry);
    }
    if next == ours {
        return;
    }
    let Ok(text) = serde_json::to_string_pretty(&json!({ "version": 1, "pages": next })) else {
        return;
    };
    let written = (|| -> std::io::Result<()> {
        let dir = WorkspaceDir::open(workspace_dir)?.create_dir_all(PAGES_RECORD_DIR)?;
        if dir.entry_kind(".gitignore").is_err() {
            dir.replace_file(".gitignore", &mut &PAGES_RECORD_IGNORE[..], false)?;
        }
        if read_record(workspace_dir) == record {
            dir.replace_file("pages.json", &mut text.as_bytes(), false)?;
        }
        Ok(())
    })();
    if let Err(error) = written {
        warn!(%error, "could not take the controller's pages over the space's record");
    }
}

/// Writes down the folders that are in `workspace_dir` as the turn of `job_id` begins
/// ([`TURN_FOLDERS_FILE`]), at most [`TURN_FOLDERS_DEPTH`] names deep, leaving out hidden ones
/// and `node_modules`: `{"version": 1, "job", "folders", "complete"}`. The CLI gives a page whose
/// folder the record does not hold to the chat that opens it only when the folder is not among
/// them, so only a page this turn made.
///
/// A turn that takes up an earlier attempt's work keeps that attempt's list, so a page the
/// earlier attempt made and this one opens is still this turn's: the same job leased again after
/// a stop, or the job this one carries on (`continues`).
pub(crate) fn write_down_the_turns_folders(
    workspace_dir: &Path,
    job_id: &Uuid,
    continues: Option<&Uuid>,
) {
    let written = (|| -> std::io::Result<()> {
        let workspace = WorkspaceDir::open(workspace_dir)?;
        let dir = workspace.create_dir_all(PAGES_RECORD_DIR)?;
        if dir.entry_kind(".gitignore").is_err() {
            dir.replace_file(".gitignore", &mut &PAGES_RECORD_IGNORE[..], false)?;
        }
        let earlier = dir.open_file(TURN_FOLDERS_FILE).ok().and_then(|mut file| {
            let mut text = String::new();
            file.read_to_string(&mut text).ok()?;
            serde_json::from_str::<JsonValue>(&text).ok()
        });
        let earlier_job = earlier
            .as_ref()
            .and_then(|list| list.get("job"))
            .and_then(JsonValue::as_str)
            .and_then(|job| Uuid::parse_str(job).ok());
        if earlier_job.as_ref() == Some(job_id) {
            return Ok(());
        }
        let list = match earlier {
            Some(mut list) if earlier_job.is_some() && earlier_job.as_ref() == continues => {
                list["job"] = json!(job_id.to_string());
                list
            }
            _ => {
                let (folders, complete) = folders_in(&workspace);
                json!({
                    "version": 1,
                    "job": job_id.to_string(),
                    "folders": folders,
                    "complete": complete,
                })
            }
        };
        let text = serde_json::to_string(&list)?;
        dir.replace_file(TURN_FOLDERS_FILE, &mut text.as_bytes(), false)?;
        Ok(())
    })();
    if let Err(error) = written {
        warn!(%error, "could not write down the folders the turn began with");
    }
}

/// The real folders in `workspace`, at most [`TURN_FOLDERS_DEPTH`] names deep, sorted, and whether
/// that is all of them: a folder that could not be listed, or more than [`MAX_TURN_FOLDERS`], and
/// the list is not whole. A link is no folder, and is never followed. Hidden folders and
/// `node_modules` are left out, and the CLI reads a page folder under one as there before.
fn folders_in(workspace: &WorkspaceDir) -> (Vec<String>, bool) {
    let mut folders = BTreeSet::new();
    let mut complete = true;
    let mut level = vec![String::new()];
    for _ in 0..TURN_FOLDERS_DEPTH {
        let mut below = Vec::new();
        for parent in &level {
            let dir = if parent.is_empty() {
                Ok(workspace.clone())
            } else {
                workspace.open_dir(parent)
            };
            let Ok((dir, names)) = dir.and_then(|dir| {
                let names = dir.list_names(MAX_NAMES_IN_A_FOLDER)?;
                Ok((dir, names))
            }) else {
                complete = false;
                continue;
            };
            for name in names {
                let Some(name) = name.to_str() else {
                    complete = false;
                    continue;
                };
                if name.starts_with('.') || name == "node_modules" {
                    continue;
                }
                if !matches!(
                    dir.entry_kind(name),
                    Ok(origin_http_server::workspace_fs::WorkspaceEntryKind::Directory)
                ) {
                    continue;
                }
                if folders.len() >= MAX_TURN_FOLDERS {
                    return (folders.into_iter().collect(), false);
                }
                let folder = if parent.is_empty() {
                    name.to_string()
                } else {
                    format!("{parent}/{name}")
                };
                folders.insert(folder.clone());
                below.push(folder);
            }
        }
        level = below;
    }
    (folders.into_iter().collect(), complete)
}

/// The record in `workspace_dir`, read without following a link.
fn read_record(workspace_dir: &Path) -> Option<JsonValue> {
    let mut text = String::new();
    WorkspaceDir::open(workspace_dir)
        .ok()?
        .open_file(PAGES_RECORD)
        .ok()?
        .read_to_string(&mut text)
        .ok()?;
    serde_json::from_str(&text).ok()
}

/// Every page folder the record in `workspace_dir` holds, whichever chat made it: a page whose card
/// was opened before (`jobs::page_cards` posts a card only for a page with none).
pub(crate) fn recorded_page_folders(workspace_dir: &Path) -> Vec<String> {
    let Some(record) = read_record(workspace_dir) else {
        return Vec::new();
    };
    record
        .get("pages")
        .and_then(JsonValue::as_array)
        .into_iter()
        .flatten()
        .filter_map(entry_folder)
        .collect()
}

/// How a site is served, as the record keeps it: its program's name and first argument
/// (`["instafy", "bind"]`, `["uw", "host"]`, `["npm", "run"]`).
fn server_of(argv: &[String]) -> Vec<String> {
    let program = argv
        .first()
        .map(|program| {
            Path::new(program)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(program)
                .to_string()
        })
        .unwrap_or_default();
    std::iter::once(program)
        .chain(argv.get(1).cloned())
        .collect()
}

/// A port inspection sees the Node child spawned by the CLI. Match the two
/// locations in resolveBindBin, never just the script's basename.
fn packaged_bind_bin(bin: &str) -> bool {
    let Some(path) = bin.strip_prefix('/') else {
        return false;
    };
    !path.split('/').any(|part| matches!(part, "" | "." | ".."))
        && (bin.ends_with("/dist/bind/bin/instafy-bind.mjs")
            || bin.ends_with("/packages/instafy-bind/bin/instafy-bind.mjs"))
}

/// A site Instafy's page server serves (`instafy bind serve`), or a command an installed skill
/// provides: a page made for the person, not the person's own app.
fn is_page_server(server: &[&str], page_commands: &[String]) -> bool {
    match server {
        ["instafy", "bind", ..] => true,
        ["instafy-bind" | "instafy-bind.mjs", "serve"] => true,
        ["node", bin] if packaged_bind_bin(bin) => true,
        _ => pack_page_command(server, crate::skill_packs::installed_packs()).is_some_and(
            |program| !program.is_empty() && page_commands.iter().any(|name| name == program),
        ),
    }
}

/// A skill can serve a page without a command on PATH. The record identifies the owner even
/// after disabling or removing that skill. The guide and script are checked separately below.
fn imported_page_script<'a>(folder: &str, server: &[&'a str]) -> Option<(&'a str, &'a str)> {
    let [program, script] = server else {
        return None;
    };
    if !runs_script_files(program) {
        return None;
    }
    let mut path = *script;
    for _ in Path::new(folder).components() {
        path = path.strip_prefix("../")?;
    }
    let root = super::learn::SKILLS_ROOT_RELATIVE_PATH;
    let (id, file) = path
        .strip_prefix(root)?
        .strip_prefix('/')?
        .split_once('/')?;
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || file.contains(['/', '\\'])
        || !is_script_name(file)
    {
        return None;
    }
    Some((id, file))
}

fn recorded_server(entry: &JsonValue) -> Vec<&str> {
    entry
        .get("server")
        .and_then(JsonValue::as_array)
        .and_then(|words| words.iter().map(JsonValue::as_str).collect::<Option<_>>())
        .unwrap_or_default()
}

/// Only a guide path goes into the prompt. A saved server is neither a live preview ID nor a
/// command to run. Do this lookup for the visible list only, never for a write guard.
fn page_guide(workspace_dir: &Path, page: &RecordedPage) -> Option<String> {
    let server = recorded_server(&page.entry);
    if let Some((id, file)) = imported_page_script(&page.folder, &server) {
        WorkspaceDir::open(workspace_dir)
            .ok()?
            .open_dir(&page.folder)
            .ok()?;
        let skill = super::workspace_memory_io::enabled_skill(workspace_dir, id)?;
        return (skill.entry_kind(file).ok()? == WorkspaceEntryKind::File)
            .then(|| format!("{}/{id}/SKILL.md", super::learn::SKILLS_ROOT_RELATIVE_PATH));
    }
    let packs = crate::skill_packs::installed_packs();
    pack_page_guide(workspace_dir, pack_page_command(&server, packs)?, packs)
}

fn entry_folder(entry: &JsonValue) -> Option<String> {
    entry
        .get("folder")
        .and_then(JsonValue::as_str)
        .and_then(page_folder)
}

/// A page made for the person, as the record keeps it: its folder, its title, and the chat that
/// made it, when the record says, with its entry and that entry's place in the record.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecordedPage {
    folder: String,
    title: Option<String>,
    chat: Option<Uuid>,
    index: usize,
    entry: JsonValue,
}

impl RecordedPage {
    /// Whether a turn of `conversation_id` holds this page: the record says another chat made it.
    fn held_for(&self, conversation_id: Option<&Uuid>) -> bool {
        self.chat.is_some() && self.chat.as_ref() != conversation_id
    }
}

/// The record's pages made for the person whose folder is still there, the most
/// recently opened first, each folder once.
fn recorded_pages(
    record: &JsonValue,
    page_commands: &[String],
    workspace_dir: &Path,
) -> Vec<RecordedPage> {
    let Some(entries) = record.get("pages").and_then(JsonValue::as_array) else {
        return Vec::new();
    };
    let mut pages: Vec<RecordedPage> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let Some(folder) = entry_folder(entry) else {
            continue;
        };
        let server = recorded_server(entry);
        if pages.iter().any(|page| page.folder == folder)
            || !(is_page_server(&server, page_commands)
                || imported_page_script(&folder, &server).is_some())
            || !workspace_dir.join(&folder).is_dir()
        {
            continue;
        }
        let title = entry
            .get("title")
            .and_then(JsonValue::as_str)
            .map(plain_title)
            .filter(|title| !title.is_empty());
        pages.push(RecordedPage {
            folder,
            title,
            chat: page_chat(entry),
            index,
            entry: entry.clone(),
        });
    }
    pages
}

/// The record's pages made for the person whose folder is still there, each by its
/// title and folder: made in this chat (`conversation_id`), or in another one and read-only here,
/// or with no chat recorded.
fn pages_lines(
    record: &JsonValue,
    conversation_id: Option<&Uuid>,
    page_commands: &[String],
    workspace_dir: &Path,
) -> String {
    let mut lines = String::new();
    let mut has_guide = false;
    for page in recorded_pages(record, page_commands, workspace_dir)
        .into_iter()
        .take(MAX_PAGES)
    {
        let folder = &page.folder;
        let named = match &page.title {
            Some(title) => format!("\"{title}\", in `{folder}/`"),
            None => format!("The page in `{folder}/`"),
        };
        let made = if page.held_for(conversation_id) {
            "made in another chat, read-only here"
        } else if page.chat.is_some() {
            "made in this chat"
        } else {
            "which chat made it isn't known"
        };
        lines.push_str(&format!("  - {named}: {made}."));
        if let Some(guide) = page_guide(workspace_dir, &page) {
            has_guide = true;
            lines.push_str(&format!(" See `{guide}`."));
        }
        lines.push('\n');
    }
    if has_guide {
        lines.push_str("- For an existing page, use its folder and guide. Check the current preview before starting another. Ask which page if unclear. A saved page alone gives no edit permission.\n");
    }
    if lines.is_empty() {
        lines
    } else {
        format!("- The space's pages:\n{lines}")
    }
}

/// The longest file under a held page whose bytes a turn keeps when it begins with that file not
/// saved, and the most it keeps in all: page files are small, and one past these can't be put back.
const MAX_KEPT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_KEPT_BYTES: u64 = 8 * 1024 * 1024;

/// What a turn's own steps reached, from its run's events: the paths its edit steps named, and
/// where its commands that may write pointed. A change under another chat's page is the turn's
/// only when one of these reached it: anything else that changed there while the turn ran (a
/// page's own server saving a viewer's click, say) is someone else's.
///
/// A command points at a path it refers to, never at a word it only says. Told by words alone
/// (the folder's name anywhere in a command), a search for "porto travel guide" reached
/// `sites/porto`: what that page's own server saved while the turn ran went back, and the line
/// about the page took the place of the turn's reply. So a command is read as a shell reads it
/// ([`CommandReader`]): a word of its own is a path, read against the folder the command is in at
/// that point (`cd` moves it); in a quoted text (a script, a heredoc, a sentence, a search) only
/// what is written as a path with a `/` counts; and an address (`https://…`) is no path.
#[derive(Debug, Default, Clone)]
pub(crate) struct TurnSteps {
    /// The workspace paths the turn's edit steps (`apply_patch`) named.
    edited: BTreeSet<String>,
    /// An edit step's path the workspace's own spelling doesn't hold, as the step gave it.
    edited_elsewhere: BTreeSet<String>,
    /// The workspace paths the turn's commands that may write referred to, never the workspace
    /// itself.
    referred: BTreeSet<String>,
    /// The folders of the workspace those commands ran in, other than the workspace itself.
    ran_in: BTreeSet<String>,
    /// A path such a command named that can't be read against the workspace: an absolute one its
    /// own spelling doesn't hold, one from a variable or the home folder, or a relative one from
    /// a folder that isn't known.
    referred_elsewhere: BTreeSet<String>,
    /// No record of the run's steps (it failed before any reached the runtime): every change counts
    /// as the turn's.
    unknown: bool,
}

impl TurnSteps {
    /// The steps in a run's `events`, begun or done: its edit steps (`file_change`) and its commands
    /// (`command_execution`), leaving out a command the read-only list holds (`cat`, `ls`, `git
    /// show`).
    pub(super) fn of_events(workspace_dir: &Path, events: &[JsonValue]) -> Self {
        let mut steps = Self::default();
        let spellings = Spellings::of(workspace_dir);
        for item in events.iter().filter_map(|event| event.get("item")) {
            match item.get("type").and_then(JsonValue::as_str) {
                Some("file_change") => {
                    let paths = item.get("paths").and_then(JsonValue::as_array);
                    for raw in paths.into_iter().flatten().filter_map(JsonValue::as_str) {
                        // As the folder reads it too: through a link, in another letter case.
                        if let Some(on_disk) = spellings.path_on_disk(raw) {
                            steps.edited.insert(on_disk);
                        }
                        match workspace_path(&spellings, raw) {
                            Some(path) => {
                                steps.edited.insert(path);
                            }
                            None => {
                                steps.edited_elsewhere.insert(raw.trim().to_string());
                            }
                        }
                    }
                }
                Some("command_execution") => {
                    let argv: Vec<String> = item
                        .get("command_argv")
                        .and_then(JsonValue::as_array)
                        .map(|words| {
                            words
                                .iter()
                                .filter_map(JsonValue::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    if !argv.is_empty() && super::known_safe_command::is_known_safe_command(&argv) {
                        continue;
                    }
                    CommandReader {
                        spellings: &spellings,
                        steps: &mut steps,
                    }
                    .read(item, &argv);
                }
                _ => {}
            }
        }
        steps
    }

    /// A run that kept no record of its steps.
    pub(super) fn unknown() -> Self {
        Self {
            unknown: true,
            ..Self::default()
        }
    }

    /// Adds the steps of another run of the same turn.
    pub(super) fn add(&mut self, other: Self) {
        self.edited.extend(other.edited);
        self.edited_elsewhere.extend(other.edited_elsewhere);
        self.referred.extend(other.referred);
        self.ran_in.extend(other.ran_in);
        self.referred_elsewhere.extend(other.referred_elsewhere);
        self.unknown |= other.unknown;
    }

    /// Whether a step reached `path`, in the page in `folder`: an edit step named that path, or a
    /// command pointed at the folder.
    fn reached(&self, path: &str, folder: &str) -> bool {
        self.unknown || self.edited.contains(path) || self.pointed_at(folder)
    }

    /// Whether an edit step named a path in the page in `folder`: a step that writes, whatever
    /// became of it. A command that pointed at the page may only have read it.
    fn edited_in(&self, folder: &str) -> bool {
        self.edited.iter().any(|path| is_under(path, folder))
            || self
                .edited_elsewhere
                .iter()
                .any(|raw| parts_after_run(raw, folder).is_some_and(|after| after > 0))
    }

    /// Whether a command pointed at the page in `folder`: it referred to the folder, to a path in
    /// it or to a folder that holds it (`rm -rf sites` reaches `sites/porto`), or it ran in the
    /// folder or under it. So does a path that can't be read against the workspace and still
    /// spells the folder out: an edit step's, with the folder's parts in a row and a path in it
    /// after them, and a command's, for a folder of more than one part.
    fn pointed_at(&self, folder: &str) -> bool {
        self.referred
            .iter()
            .any(|path| path == folder || is_under(path, folder) || is_under(folder, path))
            || self
                .ran_in
                .iter()
                .any(|dir| dir == folder || is_under(dir, folder))
            || self.edited_elsewhere.iter().any(|raw| {
                parts_after_run(raw, folder).is_some_and(|after| after > 0 || folder.contains('/'))
            })
            || (folder.contains('/')
                && self
                    .referred_elsewhere
                    .iter()
                    .any(|raw| parts_after_run(raw, folder).is_some()))
    }

    /// Whether a step reached `path`, a workspace path in no page: an edit step named it, or a
    /// command referred to it or to a folder that holds it, or ran in a folder that holds it
    /// (other than the workspace itself, where most commands run and say nothing of what they
    /// write). A read-only turn's change goes back only when one did: what another writer changed
    /// while the turn ran stays.
    pub(super) fn reached_path(&self, path: &str) -> bool {
        self.unknown
            || self.edited.contains(path)
            || self
                .referred
                .iter()
                .any(|named| named == path || is_under(path, named))
            || self.ran_in.iter().any(|dir| is_under(path, dir))
            || self
                .edited_elsewhere
                .iter()
                .any(|raw| parts_after_run(raw, path) == Some(0))
            || self.referred_elsewhere.iter().any(|raw| {
                // the path itself, or a folder of more than one part that holds it
                path.match_indices('/')
                    .map(|(at, _)| &path[..at])
                    .chain(std::iter::once(path))
                    .any(|named| named.contains('/') && parts_after_run(raw, named).is_some())
            })
    }
}

/// Whether workspace path `path` is in the folder `dir`.
fn is_under(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// When `raw`, a path as a step spelled it, holds the parts of workspace path `path` in a row
/// (`/elsewhere/sites/porto/x` holds `sites/porto`): how many parts follow them.
fn parts_after_run(raw: &str, path: &str) -> Option<usize> {
    let parts = |text: &str| -> Vec<String> {
        text.split('/')
            .filter(|part| !part.is_empty() && *part != ".")
            .map(str::to_string)
            .collect()
    };
    let (raw, path) = (parts(raw), parts(path));
    if path.is_empty() || raw.len() < path.len() {
        return None;
    }
    (0..=raw.len() - path.len())
        .rev()
        .find(|at| raw[*at..*at + path.len()] == path[..])
        .map(|at| raw.len() - at - path.len())
}

/// The workspace as a step's paths spell it: its folder, and that folder with its links followed.
struct Spellings {
    dir: std::path::PathBuf,
    real: Option<std::path::PathBuf>,
}

impl Spellings {
    fn of(workspace_dir: &Path) -> Self {
        Self {
            dir: workspace_dir.to_path_buf(),
            real: std::fs::canonicalize(workspace_dir)
                .ok()
                .filter(|real| real != workspace_dir),
        }
    }

    /// An absolute `path` as the parts of a workspace path (none: the workspace itself), or None
    /// outside the workspace.
    fn inside(&self, path: &Path) -> Option<Vec<String>> {
        let relative = match path.strip_prefix(&self.dir) {
            Ok(relative) => relative,
            Err(_) => path.strip_prefix(self.real.as_deref()?).ok()?,
        };
        walk(Vec::new(), relative)
    }

    /// An absolute `path` as the folder reads it: the deepest part of it that is there, with its
    /// links followed and in the spelling it has there, then the rest as written, as the parts of
    /// a workspace path. So a path through a link into the workspace, or one in another letter
    /// case on a folder that reads letter cases as one (a Mac's), is the workspace path it writes
    /// to. None outside the workspace, or when no part of it can be read.
    fn on_disk(&self, path: &Path) -> Option<Vec<String>> {
        let mut rest = Vec::new();
        let mut there = path;
        let real = loop {
            if let Ok(real) = std::fs::canonicalize(there) {
                break real;
            }
            match there.components().next_back()? {
                Component::Normal(name) => rest.push(name),
                Component::CurDir => {}
                _ => return None,
            }
            there = there.parent()?;
        };
        self.inside(
            &rest
                .into_iter()
                .rev()
                .fold(real, |path, name| path.join(name)),
        )
    }

    /// The workspace path `parts` as the folder reads it ([`Self::on_disk`]), when it spells it
    /// otherwise.
    fn on_disk_parts(&self, parts: &[String]) -> Option<Vec<String>> {
        if parts.is_empty() {
            return None;
        }
        self.on_disk(&self.dir.join(parts.join("/")))
            .filter(|on_disk| !on_disk.is_empty() && on_disk != parts)
    }

    /// `raw`, a path an edit step named (from the workspace, or absolute), as the folder reads it
    /// ([`Self::on_disk`]), when that is a workspace path other than its own spelling.
    fn path_on_disk(&self, raw: &str) -> Option<String> {
        let path = Path::new(raw.trim());
        let parts = if path.is_absolute() {
            self.on_disk(&lexically(path))
                .filter(|parts| !parts.is_empty())?
        } else {
            self.on_disk_parts(&walk(Vec::new(), path)?)?
        };
        let on_disk = parts.join("/");
        (workspace_path(self, raw).as_deref() != Some(on_disk.as_str())).then_some(on_disk)
    }
}

/// An absolute `path` with its `.` and `..` read as Codex reads them where it writes a patch
/// (`codex_apply_patch::Hunk::resolve_path`): a `..` takes away the part before it, and never goes
/// above the root.
fn lexically(path: &Path) -> std::path::PathBuf {
    let mut read = std::path::PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                read.pop();
            }
            other => read.push(other.as_os_str()),
        }
    }
    read
}

/// `relative` walked from the workspace folder with the parts `from`: the parts of where it leads
/// (none: the workspace itself), or None when it leaves the workspace.
fn walk(from: Vec<String>, relative: &Path) -> Option<Vec<String>> {
    let mut parts = from;
    for component in relative.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_str()?.to_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop()?;
            }
            _ => return None,
        }
    }
    Some(parts)
}

/// `raw`, a path an edit step named, as a workspace path, or None outside the workspace.
fn workspace_path(spellings: &Spellings, raw: &str) -> Option<String> {
    let path = Path::new(raw.trim());
    let parts = if path.is_absolute() {
        spellings.inside(path)?
    } else {
        walk(Vec::new(), path)?
    };
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// A word of a command: its text with the quotes gone, and whether it is a heredoc's body.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Word {
    text: String,
    body: bool,
}

impl Word {
    /// A text, not a path of its own: a quoted script, a sentence, a search, a heredoc's body.
    fn is_text(&self) -> bool {
        self.body || self.text.chars().any(char::is_whitespace)
    }
}

/// How deep a script in a script is read (`bash -c "bash -c '…'"`).
const MAX_SCRIPT_DEPTH: usize = 4;

/// Reads where a command that may write pointed into a turn's [`TurnSteps`], as a shell would
/// read it, without running anything.
///
/// - Its script (a shell's `-c`, else its own words) is split into commands at `&&`, `||`, `;`,
///   `|`, `&`, a new line and `(` `)`, and each command into words at spaces and `<` `>`, with
///   single quotes, double quotes and `\` as a shell reads them. A heredoc's body is one text.
/// - `cd` and `pushd` move the folder the commands after them are in. What they name is where
///   the command goes, not something it refers to. A folder that can't be read (`cd "$DIR"`, a
///   folder outside the workspace) leaves the place unknown.
/// - A word with no space in it is a path, and so is what follows `=` in it (`--out=sites/x`):
///   read against the folder the command is in, or as an absolute path of the workspace. A
///   pattern (`sites/*/data.json`) names the folder it starts in. The command's own name is no
///   path unless it has a `/`, nor is an option, nor an address (`https://…`).
/// - A text (a word with a space in it, a heredoc's body) is no path. The paths written in it
///   count when they have a `/` (`open('sites/porto/data.json')`), against the folder the
///   command is in and against the workspace, and a name alone never does ("porto travel
///   guide"). A shell's own script (`bash -c "…"`) is read as a script.
/// - A script file the command runs (`python3 tools/fill.py`, `./build.sh`) is read as such a
///   text, or as a script for a shell's: a turn that writes another chat's page from a script it
///   wrote to a file first reaches that page, as it does when the script comes as a heredoc.
/// - A path is also read as the folder reads it: through a link into the workspace, or in another
///   letter case on a folder that reads letter cases as one (a Mac's) ([`Spellings::on_disk`]).
struct CommandReader<'a> {
    spellings: &'a Spellings,
    steps: &'a mut TurnSteps,
}

impl CommandReader<'_> {
    /// Reads the command of a `command_execution` item with the words `argv`, from the folder
    /// the item says it ran in (`cwd`): a path of the workspace (`.`, `sites/porto`), as the
    /// run's events give it, or null for a folder outside the workspace, which leaves the place
    /// unknown. An item that says nothing of it ran in the workspace.
    fn read(&mut self, item: &JsonValue, argv: &[String]) {
        let mut dir = match item.get("cwd") {
            None => Some(Vec::new()),
            Some(cwd) => match cwd.as_str().map(str::trim).filter(|cwd| !cwd.is_empty()) {
                // As the event spells it, else as its links lead (a folder named through a link).
                Some(cwd) if Path::new(cwd).is_absolute() => self
                    .spellings
                    .inside(Path::new(cwd))
                    .or_else(|| self.spellings.inside(&std::fs::canonicalize(cwd).ok()?)),
                Some(cwd) => walk(Vec::new(), Path::new(cwd)),
                None => None,
            },
        };
        self.ran_in(dir.as_deref());
        match argv {
            [shell, flag, script, ..] if is_shell(shell) && is_script_flag(flag) => {
                self.script(script, dir, 0);
            }
            [] => {
                let script = item
                    .get("command")
                    .and_then(JsonValue::as_str)
                    .unwrap_or_default();
                self.script(script, dir, 0);
            }
            words => {
                let words: Vec<Word> = words
                    .iter()
                    .map(|word| Word {
                        text: word.clone(),
                        body: false,
                    })
                    .collect();
                self.command(&words, &mut dir, 0);
            }
        }
    }

    fn ran_in(&mut self, dir: Option<&[String]>) {
        if let Some(parts) = dir.filter(|parts| !parts.is_empty()) {
            if let Some(on_disk) = self.spellings.on_disk_parts(parts) {
                self.steps.ran_in.insert(on_disk.join("/"));
            }
            self.steps.ran_in.insert(parts.join("/"));
        }
    }

    /// Reads a shell script that starts in `dir`, command by command.
    fn script(&mut self, script: &str, mut dir: Option<Vec<String>>, depth: usize) {
        for words in shell_commands(script) {
            self.command(&words, &mut dir, depth);
        }
    }

    /// Reads one command, run in `dir`: `cd` moves `dir`, any other command's words are read as
    /// paths and texts.
    fn command(&mut self, words: &[Word], dir: &mut Option<Vec<String>>, depth: usize) {
        let program_at = words.iter().position(|word| {
            !word.is_text() && !is_shell_keyword(&word.text) && !is_assignment(&word.text)
        });
        let program = program_at.map(|at| base_name(&words[at].text));
        if let (Some(at), Some("cd" | "pushd")) = (program_at, program) {
            let target = words[at + 1..]
                .iter()
                .find(|word| word.text == "-" || !word.text.starts_with('-'));
            *dir = match target {
                Some(target) if target.text != "-" => {
                    match self.place(&target.text, dir.as_deref()) {
                        Place::Inside(parts) => Some(parts),
                        Place::Elsewhere | Place::Nowhere => None,
                    }
                }
                _ => None,
            };
            self.ran_in(dir.as_deref());
            return;
        }
        if let Some(at) = program_at {
            self.scripts_run(&words[at..], dir.as_deref(), depth);
        }
        for (at, word) in words.iter().enumerate() {
            if word.is_text() {
                let shells_script = !word.body
                    && at >= 2
                    && is_script_flag(&words[at - 1].text)
                    && is_shell(&words[at - 2].text);
                if shells_script && depth < MAX_SCRIPT_DEPTH {
                    self.script(&word.text, dir.clone(), depth + 1);
                } else {
                    self.text(word, dir.as_deref());
                }
                continue;
            }
            let text = word.text.as_str();
            if Some(at) == program_at && !text.contains('/') {
                continue;
            }
            if !text.starts_with('-') {
                self.refer(text, dir.as_deref());
            }
            if let Some((_, value)) = text.split_once('=') {
                self.refer(value, dir.as_deref());
            }
        }
    }

    /// Where `raw`, a path as a command spelled it, is, read from `dir`.
    fn place(&self, raw: &str, dir: Option<&[String]>) -> Place {
        let unreadable = || {
            if raw.contains('/') {
                Place::Elsewhere
            } else {
                Place::Nowhere
            }
        };
        if raw.starts_with('~') || raw.contains(['$', '`']) {
            return unreadable();
        }
        let path = Path::new(raw);
        if path.is_absolute() {
            return match self.spellings.inside(path) {
                Some(parts) => Place::Inside(parts),
                None => Place::Elsewhere,
            };
        }
        match dir {
            Some(dir) => match walk(dir.to_vec(), path) {
                Some(parts) => Place::Inside(parts),
                None => Place::Nowhere,
            },
            None => unreadable(),
        }
    }

    /// Takes down a path a command referred to, read from `dir`. A pattern names the folder it
    /// starts in, and an address is no path.
    fn refer(&mut self, raw: &str, dir: Option<&[String]>) {
        if raw.is_empty() || raw.contains("://") {
            return;
        }
        let literal = match raw.find(['*', '?', '[', '{']) {
            Some(at) => match raw[..at].rfind('/') {
                Some(0) => "/",
                Some(slash) => &raw[..slash],
                None => ".",
            },
            None => raw,
        };
        self.refer_literal(literal, dir);
    }

    fn refer_literal(&mut self, literal: &str, dir: Option<&[String]>) {
        match self.place(literal, dir) {
            Place::Inside(parts) if !parts.is_empty() => {
                // As the folder reads it too: through a link, in another letter case.
                if let Some(on_disk) = self.spellings.on_disk_parts(&parts) {
                    self.steps.referred.insert(on_disk.join("/"));
                }
                self.steps.referred.insert(parts.join("/"));
            }
            Place::Elsewhere => {
                // An absolute path the workspace's own spelling doesn't hold may still lead into
                // it, through a link.
                if Path::new(literal).is_absolute()
                    && let Some(on_disk) = self.spellings.path_on_disk(literal)
                {
                    self.steps.referred.insert(on_disk);
                }
                self.steps.referred_elsewhere.insert(literal.to_string());
            }
            Place::Inside(_) | Place::Nowhere => {}
        }
    }

    /// Takes down the paths written in a text: each run of path characters with a `/` in it, read
    /// from `dir` and from the workspace. A name alone is a word, not a path, and what follows
    /// `scheme:` is an address. A text that is one line of plain words may be a path with a space
    /// in its name (`rm -rf "sites/my page"`), and is read as one too.
    fn text(&mut self, word: &Word, dir: Option<&[String]>) {
        let text = word.text.as_str();
        let is_path_char = |c: char| {
            c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '~' | '@' | '+' | '%')
        };
        if !word.body && text.chars().all(|c| is_path_char(c) || c == ' ') {
            self.refer_literal(text.trim(), dir);
        }
        let mut start = None;
        let ends = text
            .char_indices()
            .chain(std::iter::once((text.len(), ' ')));
        for (at, c) in ends {
            if is_path_char(c) {
                start.get_or_insert(at);
                continue;
            }
            let Some(from) = start.take() else {
                continue;
            };
            let token = text[from..at].trim_end_matches('.');
            let an_address = token.starts_with("//") && text[..from].ends_with(':');
            if !token.contains('/') || an_address || !token.chars().any(char::is_alphanumeric) {
                continue;
            }
            self.refer_literal(token, dir);
            if dir.is_none_or(|dir| !dir.is_empty()) {
                self.refer_literal(token, Some(&[]));
            }
        }
    }

    /// Reads the script files a command runs, from the command's own name on (`words`), as the
    /// text a heredoc it ran would be: a program it runs by its path (`./tools/fill.py`), and a
    /// file with a script's name that an interpreter after it is given (`python3 tools/fill.py`,
    /// `env node build.mjs`). A shell's script file is read as a script. What a script file names
    /// is where the command that runs it points, as when the same script comes as a heredoc: a turn
    /// that writes its script to a file first and runs it then reaches what it writes.
    fn scripts_run(&mut self, words: &[Word], dir: Option<&[String]>, depth: usize) {
        if depth >= MAX_SCRIPT_DEPTH {
            return;
        }
        // The interpreter seen, and whether it is a shell, which runs the first file after its
        // options whatever its name.
        let mut interpreter: Option<bool> = None;
        for (at, word) in words.iter().enumerate() {
            let text = word.text.as_str();
            if word.is_text() || text.starts_with('-') {
                continue;
            }
            let name = base_name(text);
            let as_shell = match interpreter {
                None if runs_script_files(name) => {
                    interpreter = Some(is_shell(name));
                    continue;
                }
                None if at == 0 && text.contains('/') => is_shell_script_name(name),
                None => continue,
                Some(true) => true,
                Some(false) if is_script_name(name) => is_shell_script_name(name),
                Some(false) => continue,
            };
            let Some(script) = self.script_text(text, dir) else {
                continue;
            };
            if as_shell || script.starts_with("#!") && is_shell(first_word_of_shebang(&script)) {
                self.script(&script, dir.map(<[String]>::to_vec), depth + 1);
            } else {
                self.text(
                    &Word {
                        text: script,
                        body: true,
                    },
                    dir,
                );
            }
            // What follows the script file is its own words.
            break;
        }
    }

    /// The text of a script file a command runs, `raw` as the command spelled it, read from
    /// `dir`: a file of the workspace, or one elsewhere named by its absolute path. None for one
    /// that isn't there, isn't text, or is longer than a script ([`MAX_SCRIPT_FILE_BYTES`]).
    fn script_text(&self, raw: &str, dir: Option<&[String]>) -> Option<String> {
        let path = match self.place(raw, dir) {
            Place::Inside(parts) if !parts.is_empty() => self.spellings.dir.join(parts.join("/")),
            Place::Elsewhere if Path::new(raw).is_absolute() => std::path::PathBuf::from(raw),
            _ => return None,
        };
        // A plain file only, read without waiting: a pipe or a device named as a script would
        // hold up the turn's end until something wrote to it.
        if !std::fs::metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
            return None;
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = options.open(path).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > MAX_SCRIPT_FILE_BYTES {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_SCRIPT_FILE_BYTES)
            .read_to_end(&mut bytes)
            .ok()?;
        (!bytes.contains(&0)).then(|| String::from_utf8_lossy(&bytes).into_owned())
    }
}

/// The longest script file whose text a command that runs it is read for.
const MAX_SCRIPT_FILE_BYTES: u64 = 256 * 1024;

/// A program that runs the script file it is given: a shell, or a language's interpreter
/// (`python3.12`, `node`).
fn runs_script_files(name: &str) -> bool {
    is_shell(name)
        || matches!(
            name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.'),
            "python"
                | "pypy"
                | "node"
                | "nodejs"
                | "deno"
                | "bun"
                | "tsx"
                | "ts-node"
                | "ruby"
                | "perl"
                | "php"
        )
}

/// A file named as a script: what an interpreter runs, not the data it is given.
fn is_script_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, extension)| {
        !stem.is_empty()
            && matches!(
                extension,
                "py" | "js"
                    | "mjs"
                    | "cjs"
                    | "ts"
                    | "mts"
                    | "cts"
                    | "rb"
                    | "pl"
                    | "php"
                    | "sh"
                    | "bash"
                    | "zsh"
            )
    })
}

fn is_shell_script_name(name: &str) -> bool {
    name.ends_with(".sh") || name.ends_with(".bash") || name.ends_with(".zsh")
}

/// The program a script's first line (`#!/usr/bin/env bash`) runs it with.
fn first_word_of_shebang(script: &str) -> &str {
    let line = script.lines().next().unwrap_or_default();
    let mut words = line.trim_start_matches("#!").split_whitespace();
    match words.next() {
        Some(program) if base_name(program) == "env" => words
            .find(|word| !word.starts_with('-'))
            .unwrap_or_default(),
        Some(program) => program,
        None => "",
    }
}

/// Where a path a command spelled is.
enum Place {
    /// In the workspace, by its parts (none: the workspace itself).
    Inside(Vec<String>),
    /// Somewhere the workspace's own spelling doesn't hold, or that can't be read.
    Elsewhere,
    /// Out of the workspace, or a name alone from a place that isn't known.
    Nowhere,
}

fn base_name(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or(word)
}

fn is_shell(word: &str) -> bool {
    matches!(base_name(word), "bash" | "sh" | "zsh" | "dash" | "ksh")
}

/// A shell's option that takes a script: `-c`, `-lc`, `-ec`.
fn is_script_flag(word: &str) -> bool {
    word.strip_prefix('-').is_some_and(|flags| {
        !flags.is_empty() && flags.chars().all(|c| c.is_ascii_alphabetic()) && flags.contains('c')
    })
}

/// A word a shell reads before a command's own name.
fn is_shell_keyword(word: &str) -> bool {
    matches!(
        word,
        "{" | "}"
            | "!"
            | "if"
            | "then"
            | "else"
            | "elif"
            | "do"
            | "while"
            | "until"
            | "time"
            | "command"
            | "builtin"
            | "exec"
    )
}

/// `NAME=value` before a command's own name.
fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && !name.starts_with(|c: char| c.is_ascii_digit())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}

/// A shell script as its commands, each the words a shell would read: split at `&&`, `||`, `;`,
/// `|`, `&`, a new line, `(`, `)` and a backtick, with words split at spaces and at `<` and `>`.
/// Single quotes, double quotes and `\` are read as a shell reads them, a comment is left out,
/// and a heredoc's body is one word of its own, a text.
fn shell_commands(script: &str) -> Vec<Vec<Word>> {
    fn end_word(word: &mut Option<String>, words: &mut Vec<Word>) {
        if let Some(text) = word.take().filter(|text| !text.is_empty()) {
            words.push(Word { text, body: false });
        }
    }
    fn end_command(words: &mut Vec<Word>, commands: &mut Vec<Vec<Word>>) {
        if !words.is_empty() {
            commands.push(std::mem::take(words));
        }
    }
    let chars: Vec<char> = script.chars().collect();
    let mut commands = Vec::new();
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    // The heredocs the line being read opens: each one's last line, and whether its tabs go.
    let mut heredocs: Vec<(String, bool)> = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        match chars[at] {
            '\\' => {
                match chars.get(at + 1) {
                    Some('\n') | None => {}
                    Some(next) => word.get_or_insert_with(String::new).push(*next),
                }
                at += 2;
            }
            '\'' => {
                let text = word.get_or_insert_with(String::new);
                at += 1;
                while at < chars.len() && chars[at] != '\'' {
                    text.push(chars[at]);
                    at += 1;
                }
                at += 1;
            }
            '"' => {
                let text = word.get_or_insert_with(String::new);
                at += 1;
                while at < chars.len() && chars[at] != '"' {
                    match (chars[at], chars.get(at + 1)) {
                        ('\\', Some('\n')) => at += 2,
                        ('\\', Some(next @ ('"' | '\\' | '$' | '`'))) => {
                            text.push(*next);
                            at += 2;
                        }
                        (c, _) => {
                            text.push(c);
                            at += 1;
                        }
                    }
                }
                at += 1;
            }
            '#' if word.is_none() => {
                while at < chars.len() && chars[at] != '\n' {
                    at += 1;
                }
            }
            ' ' | '\t' | '\r' => {
                end_word(&mut word, &mut words);
                at += 1;
            }
            '\n' => {
                end_word(&mut word, &mut words);
                end_command(&mut words, &mut commands);
                at += 1;
                for (last_line, tabs_go) in heredocs.drain(..) {
                    let mut body = String::new();
                    while at < chars.len() {
                        let end = chars[at..]
                            .iter()
                            .position(|c| *c == '\n')
                            .map_or(chars.len(), |offset| at + offset);
                        let line: String = chars[at..end].iter().collect();
                        at = (end + 1).min(chars.len());
                        let read = if tabs_go {
                            line.trim_start_matches('\t')
                        } else {
                            line.as_str()
                        };
                        if read == last_line {
                            break;
                        }
                        body.push_str(&line);
                        body.push('\n');
                    }
                    if !body.is_empty() {
                        commands.push(vec![Word {
                            text: body,
                            body: true,
                        }]);
                    }
                }
            }
            '<' if chars.get(at + 1) == Some(&'<') && chars.get(at + 2) != Some(&'<') => {
                end_word(&mut word, &mut words);
                at += 2;
                let tabs_go = chars.get(at) == Some(&'-');
                if tabs_go {
                    at += 1;
                }
                while matches!(chars.get(at), Some(' ' | '\t')) {
                    at += 1;
                }
                let mut last_line = String::new();
                while let Some(c) = chars.get(at).copied() {
                    if c.is_whitespace() || ";&|()<>".contains(c) {
                        break;
                    }
                    if !matches!(c, '\'' | '"' | '\\') {
                        last_line.push(c);
                    }
                    at += 1;
                }
                if !last_line.is_empty() {
                    heredocs.push((last_line, tabs_go));
                }
            }
            '<' | '>' => {
                end_word(&mut word, &mut words);
                at += 1;
                while matches!(chars.get(at), Some('<' | '>' | '&' | '|')) {
                    at += 1;
                }
            }
            // `&>file` sends the command's output to a file: no end of the command.
            '&' if chars.get(at + 1) == Some(&'>') => {
                end_word(&mut word, &mut words);
                at += 1;
            }
            ';' | '&' | '|' | '(' | ')' | '`' => {
                end_word(&mut word, &mut words);
                end_command(&mut words, &mut commands);
                at += 1;
            }
            c => {
                word.get_or_insert_with(String::new).push(c);
                at += 1;
            }
        }
    }
    end_word(&mut word, &mut words);
    end_command(&mut words, &mut commands);
    commands
}

/// An edit step of a turn that changed a file the runtime put back as it was
/// ([`HeldPages::edits_put_back`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PutBackEdit {
    /// The step's id, as its own messages carry it.
    pub(super) id: String,
    /// The files it changed, as the run named them.
    pub(super) paths: Vec<String>,
    /// Those of them the turn kept: none when every one went back.
    pub(super) kept: Vec<String>,
}

/// The pages another chat made, held for a turn of this chat that may write files: they are
/// read-only here ([`super::PAGE_OF_ITS_OWN_CHAT_RULE`]).
///
/// - A step that would change such a page fails at that step ([`page_hold`]): the turn's Codex
///   runs refuse a patch there before it writes anything, and put back what a command changed
///   there while it ran as the command ends, each saying so in the step's own output, so the turn
///   goes on and makes or changes its own page. The turn's artifacts record each such step, and,
///   as with a change put back at its end, the turn is not run again for its files
///   ([`Self::held_a_step`]).
/// - Once the turn's model is done, ended well or not, what the turn changed under such a page's
///   folder anyway goes back as it was when the turn began ([`Self::put_back`]): a file that was
///   saved then as the space's latest save holds it, through the space's own repository; one that
///   wasn't to the bytes it held then, which the turn kept as it began.
/// - What the turn changed is what its own steps reached ([`TurnSteps`]): a path one of its edit
///   steps named, or anything in a page's folder that one of its commands pointed at. Nothing
///   else there is touched: a page's own server saving a viewer's click while the turn ran, or
///   work another turn left there unsaved. A runtime runs one turn at a time, so no other chat's
///   turn changes a page while this one runs.
/// - A file the turn returns for the runtime to write there is never written
///   ([`Self::leave_out_returned`]), and no path under such a page goes in the turn's files, its
///   save or its card ([`Self::holds`]).
/// - A turn's card writes the space's record of its pages again, without a page whose folder was
///   gone at that moment, and the record is outside every save: each held page's entry goes back
///   as the turn began.
/// - The turn's artifacts record a change put back as a blocked write, and its reply says which
///   page it didn't change, under what the turn found ([`Self::reply`]).
/// - A change that could not go back is said too, never only logged: the page is then part
///   changed and not saved, and the person has to know to look at it. So is a page an edit step
///   named a path in when nothing could say what changed there (the folder's status could not
///   be read). Such a reply never ends "Nothing was changed." ([`Self::changed_a_page`]).
///
/// A page is held by its own folder: a path in the folder of a page this chat made, or one whose
/// chat isn't recorded, within another chat's page's folder stays this turn's.
#[derive(Debug, Default)]
pub(crate) struct HeldPages {
    /// The space's pages, each with whether this turn holds it.
    pages: Vec<(RecordedPage, bool)>,
    /// Each held path that wasn't saved when the turn began, as it was then, or None when it was
    /// gone then. One left out had no bytes the turn could keep (a large file, or no plain file).
    unsaved: HashMap<String, Option<KeptFile>>,
    /// What the turn's own steps reached.
    steps: TurnSteps,
    /// The paths under a held page the turn changed, and those put back.
    changed: BTreeSet<String>,
    restored: BTreeSet<String>,
    /// The folders of the held pages an edit step of the turn named a path in while nothing could
    /// say what changed there: the folder's status could not be read, as the turn began or once
    /// it was done.
    unchecked: BTreeSet<String>,
    /// The files under a held page the turn returned with their contents, never written.
    returned: BTreeSet<String>,
    /// What the turn's Codex runs give their page hooks ([`page_hold`]), kept while the turn runs.
    hold: Option<tempfile::TempDir>,
    /// The paths under a held page a step was refused, or had put back as it ended
    /// ([`page_hold`]), as the hooks wrote them down.
    held_at_step: BTreeSet<String>,
}

impl HeldPages {
    /// The pages a turn of `conversation_id` in `workspace_dir` holds, from the space's record, with
    /// the bytes of each file under them that `start`, the folder's status as the turn begins, shows
    /// not saved.
    pub(super) fn of_turn(
        workspace_dir: &Path,
        conversation_id: Option<&Uuid>,
        page_commands: &[String],
        start: Option<&HashMap<String, GitStatusEntry>>,
    ) -> Self {
        Self::of_turn_when(
            holding_is_on(),
            workspace_dir,
            conversation_id,
            page_commands,
            start,
        )
    }

    /// [`Self::of_turn`] on a runtime that holds pages (`holding`), and nothing held on one that
    /// has holding switched off ([`HOLD_PAGES_ENV`]).
    fn of_turn_when(
        holding: bool,
        workspace_dir: &Path,
        conversation_id: Option<&Uuid>,
        page_commands: &[String],
        start: Option<&HashMap<String, GitStatusEntry>>,
    ) -> Self {
        if !holding {
            return Self::default();
        }
        let pages = read_record(workspace_dir)
            .map(|record| recorded_pages(&record, page_commands, workspace_dir))
            .unwrap_or_default()
            .into_iter()
            .map(|page| {
                let held = page.held_for(conversation_id);
                (page, held)
            })
            .collect();
        let mut held = Self {
            pages,
            ..Self::default()
        };
        let mut paths: Vec<&String> = start
            .into_iter()
            .flat_map(|status| status.keys())
            .filter(|path| held.holds(path))
            .collect();
        paths.sort();
        let mut budget = MAX_KEPT_BYTES;
        for path in paths {
            if let Some(kept) = keep_unsaved(workspace_dir, path, &mut budget) {
                held.unsaved.insert(path.clone(), kept);
            }
        }
        held
    }

    fn holds_any(&self) -> bool {
        self.pages.iter().any(|(_, held)| *held)
    }

    /// The pages this chat made: none held, each with this chat recorded on it.
    fn own_pages(&self) -> impl Iterator<Item = &RecordedPage> {
        self.pages
            .iter()
            .filter(|(page, held)| page.chat.is_some() && !held)
            .map(|(page, _)| page)
    }

    /// Whether a step of the turn was refused at a held page, or had what it changed there put
    /// back as it ended ([`page_hold`]): the turn was told so there, so a turn that then made
    /// nothing of its own has its answer, and is not run again for files, as one whose change went
    /// back at its end is not ([`Self::changed_a_page`]). Its answer stands with the runtime's
    /// "Nothing was changed." under it, which is true of it: nothing it changed is still there.
    pub(super) fn held_a_step(&self) -> bool {
        !self.held_at_step.is_empty()
    }

    /// Whether `message`, in a chat that has a page of its own, names a page of the space, by its
    /// whole title or its folder, and every page it names is held: one another chat made, which
    /// the person changes in that chat. A turn for such a message has no change of its own to
    /// make here, and an answer that made none says so (`jobs`: no retry for files). A name
    /// inside a longer one the message holds is that longer one's, and a name of one word names
    /// nothing: it is a word of the message.
    ///
    /// In a chat that has made no page nothing is named: a title is drawn from the words of the
    /// request that made its page, so the same request in a new chat holds that title whole
    /// ("What's on in Lisbon this weekend? Put the best five on a map."), and it asks for this
    /// chat's first page, not for a change to the other chat's. Words can't tell the two apart,
    /// so such a turn keeps its second pass, which a new chat that answered "it's a page made in
    /// another chat, so I left it unchanged" to a page request needs.
    pub(super) fn names_only_held_pages(&self, message: &str) -> bool {
        if self.own_pages().next().is_none() {
            return false;
        }
        let message = format!(" {} ", words_of(message));
        let mut named: Vec<(usize, usize, bool)> = Vec::new();
        for (page, held) in &self.pages {
            for name in page.title.iter().chain(std::iter::once(&page.folder)) {
                let name = words_of(name);
                if !name.contains(' ') {
                    continue;
                }
                let needle = format!(" {name} ");
                let mut from = 0;
                while let Some(at) = message[from..].find(&needle) {
                    let start = from + at;
                    named.push((start, start + needle.len(), *held));
                    from = start + 1;
                }
            }
        }
        let named: Vec<bool> = named
            .iter()
            .filter(|(start, end, _)| {
                !named.iter().any(|(other_start, other_end, _)| {
                    other_start <= start
                        && end <= other_end
                        && other_end - other_start > end - start
                })
            })
            .map(|(_, _, held)| *held)
            .collect();
        !named.is_empty() && named.iter().all(|held| *held)
    }

    /// The held page a workspace path is in: the page with the deepest folder that holds it, when
    /// another chat made that page. Never a path the runtime owns (`.bind`, `.git`).
    fn page_of(&self, path: &str) -> Option<&RecordedPage> {
        if super::is_runtime_owned_workspace_path(path) {
            return None;
        }
        self.pages
            .iter()
            .filter(|(page, _)| {
                path.strip_prefix(page.folder.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
            })
            .max_by_key(|(page, _)| page.folder.len())
            .and_then(|(page, held)| held.then_some(page))
    }

    /// Whether a workspace path is under a page another chat made: never in this turn's files, save
    /// or card.
    pub(super) fn holds(&self, path: &str) -> bool {
        self.page_of(path).is_some()
    }

    /// Leaves out of `files` each one under a held page.
    pub(super) fn leave_out_held(&self, files: &mut Vec<CodexFileDescriptor>) {
        if !self.holds_any() {
            return;
        }
        files.retain(|file| {
            ![&file.workspace_path, &file.path].into_iter().any(|raw| {
                super::sanitize_relative_workspace_path(raw)
                    .is_some_and(|path| self.holds(&path.to_string_lossy().replace('\\', "/")))
            })
        });
    }

    /// Puts back what the turn changed under a held page since `start`, the folder's status as the
    /// turn began, with `steps` the steps of the run just done: each path one of the turn's steps
    /// reached goes back as it was then.
    pub(super) async fn put_back(
        &mut self,
        workspace_dir: &Path,
        start: Option<&HashMap<String, GitStatusEntry>>,
        steps: TurnSteps,
    ) {
        if !self.holds_any() {
            return;
        }
        self.take_down_held_steps();
        self.steps.add(steps);
        self.keep_rows(workspace_dir);
        let now = match start {
            Some(_) => super::collect_git_status_porcelain(workspace_dir).await,
            None => None,
        };
        let (Some(start), Some(now)) = (start, now) else {
            // Nothing says what changed: each held page an edit step of the turn named a path in
            // may be changed, and nothing can put it back. A command that pointed at a page may
            // only have read it, so it alone says nothing here.
            let reached: Vec<String> = self
                .pages
                .iter()
                .filter(|(page, held)| *held && self.steps.edited_in(&page.folder))
                .map(|(page, _)| page.folder.clone())
                .collect();
            if !reached.is_empty() {
                warn!(pages = ?reached, "the folder's status could not be read: a page another chat made may be changed and was not put back");
            }
            self.unchecked.extend(reached);
            return;
        };
        // The status is read from the turn's beginning each time, so this reading covers what an
        // earlier one could not.
        self.unchecked.clear();
        let unsaved = super::unsaved_attributes(start, &now);
        let held = |status: &HashMap<String, GitStatusEntry>| -> HashMap<String, GitStatusEntry> {
            status
                .iter()
                .filter(|(path, _)| self.holds(path))
                .map(|(path, entry)| (path.clone(), entry.clone()))
                .collect()
        };
        let (start, now) = (held(start), held(&now));
        // What changed there: a path whose status isn't what it was, or one not saved then and as
        // saved now.
        let mut changed: BTreeSet<String> = super::git_status_delta_paths(&start, &now)
            .into_iter()
            .collect();
        changed.extend(
            start
                .keys()
                .filter(|path| !now.contains_key(*path))
                .cloned(),
        );
        let (theirs, others): (BTreeSet<String>, BTreeSet<String>) =
            changed.into_iter().partition(|path| {
                self.page_of(path)
                    .is_some_and(|page| self.steps.reached(path, &page.folder))
            });
        if !others.is_empty() {
            info!(paths = ?others, "left a change under another chat's page that no step of this turn reached");
        }
        if theirs.is_empty() {
            return;
        }
        // Saved when the turn began: back as the latest save holds it.
        let saved: HashMap<String, GitStatusEntry> = now
            .iter()
            .filter(|(path, _)| theirs.contains(*path) && !start.contains_key(*path))
            .map(|(path, entry)| (path.clone(), entry.clone()))
            .collect();
        let mut restored = super::restore_clean_baseline_git_status_delta_excluding(
            workspace_dir,
            &start,
            &saved,
            &HashSet::new(),
            &unsaved,
        )
        .await;
        // Not saved then: back to the bytes it held then.
        for path in theirs.iter().filter(|path| start.contains_key(*path)) {
            if let Some(kept) = self.unsaved.get(path)
                && put_unsaved_back(workspace_dir, path, kept.as_ref())
            {
                restored.push(path.clone());
            }
        }
        let left: Vec<&String> = theirs
            .iter()
            .filter(|path| !restored.contains(*path))
            .collect();
        if !left.is_empty() {
            warn!(paths = ?left, "a change under a page another chat made was not put back");
        }
        // A path that went back after an earlier run of the turn and not after this one is not
        // back: the reply says so ([`Self::reply_lines`]).
        for path in &theirs {
            if restored.contains(path) {
                self.restored.insert(path.clone());
            } else {
                self.restored.remove(path);
            }
        }
        self.changed.extend(theirs);
    }

    /// The paths under a held page the turn changed that did not go back.
    fn left(&self) -> impl Iterator<Item = &String> {
        self.changed.difference(&self.restored)
    }

    /// Puts back each held page's entry in the space's record as the turn began, when the turn took
    /// it out or changed it: a turn's card writes the record again without a page whose folder was
    /// gone at that moment, and another title on a page it opens, and nothing else brings an entry
    /// back. The record is written only when it is still the one read.
    fn keep_rows(&self, workspace_dir: &Path) {
        let record = read_record(workspace_dir);
        let mut entries = record
            .as_ref()
            .and_then(|record| record.get("pages"))
            .and_then(JsonValue::as_array)
            .cloned()
            .unwrap_or_default();
        let mut changed = false;
        let mut missing = Vec::new();
        for (page, _) in self.pages.iter().filter(|(_, held)| *held) {
            match entries
                .iter()
                .position(|entry| entry_folder(entry).as_deref() == Some(page.folder.as_str()))
            {
                Some(at) if entries[at] == page.entry => {}
                Some(at) => {
                    entries[at] = page.entry.clone();
                    changed = true;
                }
                None => missing.push(page),
            }
        }
        // Restore changed owners first, so none looks unowned when making room. The CLI
        // may have opened a new owned page at capacity. The turn still holds the old page
        // in memory, but it must not push another owner out of the record.
        for page in missing {
            if !make_room_for_page(&mut entries) {
                break;
            }
            entries.insert(page.index.min(entries.len()), page.entry.clone());
            changed = true;
        }
        if !changed {
            return;
        }
        let Ok(text) = serde_json::to_string_pretty(&json!({ "version": 1, "pages": entries }))
        else {
            return;
        };
        let Ok(dir) =
            WorkspaceDir::open(workspace_dir).and_then(|w| w.create_dir_all(PAGES_RECORD_DIR))
        else {
            return;
        };
        if dir.entry_kind(".gitignore").is_err() {
            let _ = dir.replace_file(".gitignore", &mut &PAGES_RECORD_IGNORE[..], false);
        }
        if read_record(workspace_dir) == record {
            let _ = dir.replace_file("pages.json", &mut text.as_bytes(), false);
        }
    }

    /// Leaves out of a turn's returned `files` each one under a held page, so the runtime never
    /// writes it. One returned with its contents counts as a change the turn made there.
    pub(super) fn leave_out_returned(
        &mut self,
        workspace_dir: &Path,
        files: &mut Vec<CodexFileDescriptor>,
    ) {
        if !self.holds_any() {
            return;
        }
        let mut returned = Vec::new();
        files.retain(|file| {
            let Some(path) = [&file.workspace_path, &file.path]
                .into_iter()
                .find_map(|raw| super::sanitize_codex_workspace_path(workspace_dir, raw))
                .map(|path| path.to_string_lossy().replace('\\', "/"))
            else {
                return true;
            };
            if !self.holds(&path) {
                return true;
            }
            if file.content.is_some() || file.content_base64.is_some() {
                returned.push(path);
            }
            false
        });
        self.returned.extend(returned);
    }

    /// The run's edit steps (`events`) that changed a file the runtime put back as it was
    /// ([`Self::put_back`]), each by its step's id with its paths as the run gave them and those
    /// of them the turn kept: the chat's line counts a step by its newest message, so each gets
    /// one more ([`super::put_back_edit_messages`]), and the line counts only the changes the turn
    /// kept, never "edited a file" for a page that is as it was. An edit step none of whose files
    /// went back keeps its own message.
    pub(super) fn edits_put_back(
        &self,
        workspace_dir: &Path,
        events: &[JsonValue],
    ) -> Vec<PutBackEdit> {
        if self.restored.is_empty() {
            return Vec::new();
        }
        let spellings = Spellings::of(workspace_dir);
        let mut edits: Vec<PutBackEdit> = Vec::new();
        for item in events
            .iter()
            .filter(|event| event.get("type").and_then(JsonValue::as_str) == Some("item.completed"))
            .filter_map(|event| event.get("item"))
            .filter(|item| {
                item.get("type").and_then(JsonValue::as_str) == Some("file_change")
                    && item.get("status").and_then(JsonValue::as_str) == Some("completed")
            })
        {
            let Some(id) = item.get("id").and_then(JsonValue::as_str) else {
                continue;
            };
            let paths: Vec<String> = item
                .get("paths")
                .and_then(JsonValue::as_array)
                .into_iter()
                .flatten()
                .filter_map(JsonValue::as_str)
                .map(str::to_string)
                .collect();
            let (back, kept): (Vec<&String>, Vec<&String>) = paths.iter().partition(|raw| {
                workspace_path(&spellings, raw).is_some_and(|path| self.restored.contains(&path))
            });
            if back.is_empty() || edits.iter().any(|edit| edit.id == id) {
                continue;
            }
            let kept: Vec<String> = kept.into_iter().cloned().collect();
            edits.push(PutBackEdit {
                id: id.to_string(),
                paths,
                kept,
            });
        }
        edits
    }

    /// Whether the turn changed a held page, or may have: what it changed there went back, was
    /// never written, could not go back, or could not be checked. The reply says which
    /// ([`Self::reply`]), and that is the turn's result: run again it would make the change
    /// again, and "Nothing was changed." under it would not be true of a page left changed.
    pub(super) fn changed_a_page(&self) -> bool {
        !self.changed.is_empty() || !self.returned.is_empty() || !self.unchecked.is_empty()
    }

    /// The blocked write a turn's artifacts record when it changed a held page, or a step of it
    /// would have: the paths it changed and those put back (a path in the first and not in the
    /// second is still changed), the pages nothing could check, and the paths a step was refused
    /// or had put back as it ended ([`page_hold`]).
    pub(super) fn artifact(&self) -> Option<JsonValue> {
        if !self.changed_a_page() && self.held_at_step.is_empty() {
            return None;
        }
        let mut artifact = super::build_read_only_write_blocked_artifact(
            self.returned.iter().cloned().collect(),
            self.changed.iter().cloned().collect(),
            self.restored.iter().cloned().collect(),
            HashSet::new(),
        );
        artifact["metadata"]["readOnlyPaths"] = self
            .pages
            .iter()
            .filter(|(_, held)| *held)
            .map(|(page, _)| format!("{}/", page.folder))
            .collect();
        if !self.unchecked.is_empty() {
            artifact["metadata"]["uncheckedPaths"] = self
                .unchecked
                .iter()
                .map(|folder| format!("{folder}/"))
                .collect();
        }
        if !self.held_at_step.is_empty() {
            artifact["metadata"]["heldAtStepPaths"] = self.held_at_step.iter().cloned().collect();
        }
        Some(artifact)
    }

    /// The held pages the turn changed, each once, by what became of the change: those with a
    /// change that did not go back, those nothing could check, and those that are as they were.
    fn pages_by_outcome(&self) -> [Vec<&RecordedPage>; 3] {
        fn take<'a>(
            seen: &mut Vec<&'a str>,
            pages: impl Iterator<Item = &'a RecordedPage>,
        ) -> Vec<&'a RecordedPage> {
            let mut taken = Vec::new();
            for page in pages {
                if !seen.contains(&page.folder.as_str()) {
                    seen.push(&page.folder);
                    taken.push(page);
                }
            }
            taken
        }
        let mut seen = Vec::new();
        let left = take(&mut seen, self.left().filter_map(|path| self.page_of(path)));
        let unchecked = take(
            &mut seen,
            self.pages
                .iter()
                .filter(|(page, held)| *held && self.unchecked.contains(&page.folder))
                .map(|(page, _)| page),
        );
        let back = take(
            &mut seen,
            self.restored
                .iter()
                .chain(&self.returned)
                .filter_map(|path| self.page_of(path)),
        );
        [left, unchecked, back]
    }

    /// The lines under a turn's reply when it changed a held page, one for each of what became of
    /// the change. The record keeps no chat's name, so a line can't say which chat.
    ///
    /// - A change that did not go back, in whole or in part: "I changed “<title>” and couldn't put
    ///   it back as it was: it was made in another chat, and that change is not saved."
    /// - A page a step reached that nothing could check: "I may have changed “<title>” and
    ///   couldn't check it or put it back: it was made in another chat."
    /// - A change that went back, or a file never written: "I didn't change “<title>”: it was made
    ///   in another chat." Under the turn's own words, when that was all the turn changed
    ///   (`only_change`), it says so, as the words above it may tell of a change no one can see:
    ///   ", and no page was made here." in a chat that has made no page, and ", and nothing else
    ///   changed." in one whose own page is in view above it.
    fn reply_lines(&self, only_change: bool) -> Vec<String> {
        let nothing_here = match (only_change, self.own_pages().next().is_some()) {
            (false, _) => "",
            (true, false) => ", and no page was made here",
            (true, true) => ", and nothing else changed",
        };
        let names = |pages: &[&RecordedPage]| -> Vec<String> {
            pages
                .iter()
                .map(|page| match &page.title {
                    Some(title) => format!("“{title}”"),
                    None => "a page".to_string(),
                })
                .collect()
        };
        let all = |names: &[String]| match names {
            [first @ .., last] if !first.is_empty() => format!("{} and {last}", first.join(", ")),
            _ => names.concat(),
        };
        let [left, unchecked, back] = self.pages_by_outcome();
        let mut lines = Vec::new();
        match names(&left).as_slice() {
            [] => {}
            [name] => lines.push(format!(
                "I changed {name} and couldn't put it back as it was: it was made in another chat, and that change is not saved."
            )),
            several => lines.push(format!(
                "I changed {} and couldn't put them back as they were: each was made in another chat, and those changes are not saved.",
                all(several)
            )),
        }
        match names(&unchecked).as_slice() {
            [] => {}
            [name] => lines.push(format!(
                "I may have changed {name} and couldn't check it or put it back: it was made in another chat."
            )),
            several => lines.push(format!(
                "I may have changed {} and couldn't check them or put them back: each was made in another chat.",
                all(several)
            )),
        }
        match names(&back).as_slice() {
            [] => {}
            [name] => lines.push(format!(
                "I didn't change {name}: it was made in another chat{nothing_here}."
            )),
            [first @ .., last] => lines.push(format!(
                "I didn't change {} or {last}: each was made in another chat{nothing_here}.",
                first.join(", ")
            )),
        }
        lines
    }

    /// [`Self::reply_lines`] as one line, or None when the turn changed no held page.
    #[cfg(test)]
    pub(super) fn reply_line(&self) -> Option<String> {
        let lines = self.reply_lines(false);
        (!lines.is_empty()).then(|| lines.join(" "))
    }

    /// Ends a turn's reply on [`Self::reply_lines`] when the turn changed a held page: under the
    /// model's reply, never in its place, so what the turn found stays. When that was the turn's
    /// only change (`files`, its own, hold none) and all of it went back, the line also says that
    /// nothing came of the turn here: no page was made, or nothing else changed. Put in place of
    /// the reply, it dropped what a page request's turn had found to put on its page (a local
    /// test, Nov 25). A reply that says nothing to the person (none, Codex's own placeholder, or a
    /// decline) is still replaced by that line alone, as a Claude Code turn's note of it is.
    pub(super) fn reply(&self, summary: &mut String, files: &[CodexFileDescriptor]) {
        let says_something = super::reply_says_something(summary)
            && summary.trim() != super::DEFAULT_CODEX_OUTCOME_SUMMARY;
        let all_back = self.left().next().is_none() && self.unchecked.is_empty();
        let only_change = all_back && !files.iter().any(|file| !file.is_read_reference());
        let lines = self.reply_lines(only_change && says_something);
        if lines.is_empty() {
            return;
        }
        if only_change && !says_something {
            *summary = lines.join(" ");
        } else {
            super::save_report::append_not_saved(summary, &lines);
        }
    }
}

/// A file under a held page as a turn found it, not saved: its bytes, whether it runs as a
/// program, and when it was last written, so that once it is back the folder's status reads as the
/// turn found it.
#[derive(Debug)]
struct KeptFile {
    bytes: Vec<u8>,
    executable: bool,
    modified: Option<std::time::SystemTime>,
}

/// A held `path` not saved as the turn begins: `Some(None)` when it is gone, None when it can't be
/// kept (no plain file, or past the limits).
#[allow(clippy::option_option)]
fn keep_unsaved(workspace_dir: &Path, path: &str, budget: &mut u64) -> Option<Option<KeptFile>> {
    let file = match WorkspaceDir::open(workspace_dir).and_then(|w| w.open_file(path)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(None),
        Err(_) => return None,
    };
    let metadata = file.metadata().ok()?;
    if metadata.len() > MAX_KEPT_FILE_BYTES || metadata.len() > *budget {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_KEPT_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_KEPT_FILE_BYTES {
        return None;
    }
    *budget -= bytes.len() as u64;
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    Some(Some(KeptFile {
        bytes,
        executable,
        modified: metadata.modified().ok(),
    }))
}

/// Writes a held `path` back as the turn kept it when it began, or takes it away when it was gone
/// then; true when it is back.
fn put_unsaved_back(workspace_dir: &Path, path: &str, kept: Option<&KeptFile>) -> bool {
    let Ok(workspace) = WorkspaceDir::open(workspace_dir) else {
        return false;
    };
    let Some(kept) = kept else {
        return match workspace.remove_file(path) {
            Ok(()) => true,
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        };
    };
    if workspace
        .replace_file(path, &mut kept.bytes.as_slice(), kept.executable)
        .is_err()
    {
        return false;
    }
    if let Some(modified) = kept.modified
        && let Ok(file) = workspace.open_file(path)
    {
        let _ = file.set_modified(modified);
    }
    true
}

/// A page's folder as a workspace path (`sites/porto`), or None for the workspace itself and for a
/// folder outside it.
fn page_folder(site_dir: &str) -> Option<String> {
    let folder = site_dir
        .trim()
        .trim_start_matches("./")
        .trim_end_matches('/');
    let inside = !folder.is_empty()
        && folder != "."
        && Path::new(folder)
            .components()
            .all(|component| matches!(component, Component::Normal(_)));
    inside.then(|| folder.to_string())
}

/// A text as its words: lowercase letters and digits with one space between each, so a title or a
/// folder (`sites/action-cameras`) reads the same in a message whatever its quotes, dashes, slashes
/// or letter case.
fn words_of(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// A title on one line: no control characters, single spaces, at most the CLI's length.
fn plain_title(title: &str) -> String {
    title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_TITLE_CHARS)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE_SERVER: [&str; 2] = ["instafy", "bind"];

    fn page(folder: &str, title: &str, chat: Option<&Uuid>, server: &[&str]) -> JsonValue {
        let mut page = json!({
            "folder": folder,
            "title": title,
            "server": server,
            "openedAt": "2026-11-08T00:00:00.000Z",
        });
        if let Some(chat) = chat {
            page["conversationId"] = json!(chat.to_string());
        }
        page
    }

    fn write_record(workspace: &Path, pages: Vec<JsonValue>) {
        std::fs::create_dir_all(workspace.join(PAGES_RECORD_DIR)).unwrap();
        std::fs::write(
            workspace.join(PAGES_RECORD),
            json!({ "version": 1, "pages": pages }).to_string(),
        )
        .unwrap();
    }

    /// Each page by its title and folder, made in this chat or in another and read-only here: the
    /// chat recorded on the page, newest first, each folder once. Every page with a chat recorded is
    /// another chat's for a turn of no chat. A page with no chat recorded says so.
    #[test]
    fn each_page_says_which_chat_made_it() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let record = json!({ "version": 1, "pages": [
            page("sites/framework-13-16", "Framework Laptop 13 vs 16", Some(&this), &PAGE_SERVER),
            page("sites/framework-laptops", "Framework laptops", Some(&other), &PAGE_SERVER),
            // the same folder again: listed once
            page("./sites/framework-laptops/", "Framework laptops", Some(&this), &PAGE_SERVER),
            // from before chats were recorded
            page("seville-3-days", "Seville\tin 3\n days", None, &["uw", "host"]),
        ]});
        let workspace = tempfile::tempdir().unwrap();
        for folder in [
            "sites/framework-13-16",
            "sites/framework-laptops",
            "seville-3-days",
        ] {
            std::fs::create_dir_all(workspace.path().join(folder)).unwrap();
        }
        let commands = vec!["uw".to_string()];
        assert_eq!(
            pages_lines(&record, Some(&this), &commands, workspace.path()),
            "- The space's pages:\n\
             \x20 - \"Framework Laptop 13 vs 16\", in `sites/framework-13-16/`: made in this chat.\n\
             \x20 - \"Framework laptops\", in `sites/framework-laptops/`: made in another chat, read-only here.\n\
             \x20 - \"Seville in 3 days\", in `seville-3-days/`: which chat made it isn't known.\n"
        );
        let other_chat = pages_lines(&record, Some(&other), &commands, workspace.path());
        assert!(
            other_chat.contains(
                "\"Framework Laptop 13 vs 16\", in `sites/framework-13-16/`: made in another chat, read-only here."
            ) && other_chat.contains(
                "\"Framework laptops\", in `sites/framework-laptops/`: made in this chat."
            ),
            "{other_chat}"
        );
        let no_chat = pages_lines(&record, None, &commands, workspace.path());
        assert_eq!(
            no_chat
                .matches("made in another chat, read-only here.")
                .count(),
            2,
            "{no_chat}"
        );
        assert!(
            no_chat.contains("which chat made it isn't known."),
            "{no_chat}"
        );
        assert!(!no_chat.contains("made in this chat"), "{no_chat}");
    }

    /// Only pages made for the person: a site Instafy's page server or an installed skill's command
    /// serves. The person's own app, in a folder of its own (an imported repository) or served from
    /// the workspace itself, is not listed, nor is a folder outside the workspace or a page with no
    /// server; with none left there is no line at all.
    #[test]
    fn only_pages_made_for_the_person_are_listed() {
        let chat = Uuid::new_v4();
        let workspace = tempfile::tempdir().unwrap();
        for folder in ["repos/acme-shop", "web", "trip", "sites/y"] {
            std::fs::create_dir_all(workspace.path().join(folder)).unwrap();
        }
        let mut no_folder = page("sites/x", "No folder", Some(&chat), &PAGE_SERVER);
        no_folder.as_object_mut().unwrap().remove("folder");
        let mut no_server = page("sites/y", "No server", Some(&chat), &PAGE_SERVER);
        no_server.as_object_mut().unwrap().remove("server");
        let record = json!({ "pages": [
            page("repos/acme-shop", "Acme shop", Some(&chat), &["npm", "run"]),
            page("web", "My app", Some(&chat), &["python3", "-m"]),
            page(".", "The space's own app", Some(&chat), &PAGE_SERVER),
            page("./", "The space's own app again", Some(&chat), &PAGE_SERVER),
            page("../elsewhere", "Outside", Some(&chat), &PAGE_SERVER),
            page("/tmp/site", "Absolute", Some(&chat), &PAGE_SERVER),
            page("trip", "A map", Some(&chat), &["uw", "host"]),
            no_folder,
            no_server,
        ]});
        assert_eq!(pages_lines(&record, Some(&chat), &[], workspace.path()), "");
        assert_eq!(
            pages_lines(&json!({}), Some(&chat), &[], workspace.path()),
            ""
        );
        // a map's host is a page server where the skill that provides it is installed
        assert_eq!(
            pages_lines(&record, Some(&chat), &["uw".to_string()], workspace.path()),
            "- The space's pages:\n  - \"A map\", in `trip/`: made in this chat.\n"
        );
        let nowhere = Path::new("/nonexistent");
        assert_eq!(space_pages_lines(nowhere, Some(&chat), &[]), "");
    }

    /// The record is read from the space's own folder, so it is there on a new machine: a page
    /// whose folder is gone from the workspace is no page of the space, and a link in place of the
    /// record is not followed.
    #[test]
    fn the_record_is_read_from_the_spaces_folder() {
        let chat = Uuid::new_v4();
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("sites/kept")).unwrap();
        write_record(
            workspace.path(),
            vec![
                page("sites/gone", "Gone", Some(&chat), &PAGE_SERVER),
                page("sites/kept", "Kept", Some(&chat), &PAGE_SERVER),
            ],
        );
        assert_eq!(
            space_pages_lines(workspace.path(), Some(&chat), &[]),
            "- The space's pages:\n  - \"Kept\", in `sites/kept/`: made in this chat.\n"
        );
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("pages.json");
        std::fs::rename(workspace.path().join(PAGES_RECORD), &target).unwrap();
        std::os::unix::fs::symlink(&target, workspace.path().join(PAGES_RECORD)).unwrap();
        assert_eq!(space_pages_lines(workspace.path(), Some(&chat), &[]), "");
    }

    /// An Undo took away the turn that made a page, folder and all. The record forgets that page
    /// when a writing turn next reads it, so a page another chat then makes in a folder of the same
    /// name is written down with that chat, not with the chat whose page was undone.
    #[test]
    fn a_page_whose_folder_is_gone_leaves_the_record() {
        let (undone, later) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("sites/kept")).unwrap();
        write_record(
            workspace.path(),
            vec![
                page(
                    "sites/framework-laptops",
                    "Undone",
                    Some(&undone),
                    &PAGE_SERVER,
                ),
                page("sites/kept", "Kept", Some(&undone), &PAGE_SERVER),
            ],
        );
        assert_eq!(
            space_pages_lines(workspace.path(), Some(&later), &[]),
            "- The space's pages:\n  - \"Kept\", in `sites/kept/`: made in another chat, read-only here.\n"
        );
        let record = read_record(workspace.path()).unwrap();
        let folders: Vec<_> = record["pages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(entry_folder)
            .collect();
        assert_eq!(folders, ["sites/kept"]);
        // the same folder made again, and woken before any open: no chat, never the undone one's
        std::fs::create_dir_all(workspace.path().join("sites/framework-laptops")).unwrap();
        record_woken_page(
            workspace.path(),
            "sites/framework-laptops",
            "Framework laptops",
            &["instafy".to_string(), "bind".to_string()],
        )
        .unwrap();
        assert!(
            space_pages_lines(workspace.path(), Some(&undone), &[]).contains(
                "\"Framework laptops\", in `sites/framework-laptops/`: which chat made it isn't known."
            )
        );
    }

    /// At most `MAX_PAGES` pages, and a title is one plain line of at most the CLI's length.
    #[test]
    fn a_few_pages_at_most_each_on_one_line() {
        let chat = Uuid::new_v4();
        let long = "A".repeat(300);
        let pages: Vec<JsonValue> = (0..20)
            .map(|n| page(&format!("sites/page-{n}"), &long, Some(&chat), &PAGE_SERVER))
            .collect();
        let workspace = tempfile::tempdir().unwrap();
        for n in 0..20 {
            std::fs::create_dir_all(workspace.path().join(format!("sites/page-{n}"))).unwrap();
        }
        let lines = pages_lines(
            &json!({ "pages": pages }),
            Some(&chat),
            &[],
            workspace.path(),
        );
        assert_eq!(lines.lines().count(), 1 + MAX_PAGES, "{lines}");
        assert!(lines.contains(&format!("\"{}\"", "A".repeat(MAX_TITLE_CHARS))));
        assert!(!lines.contains(&"A".repeat(MAX_TITLE_CHARS + 1)));
    }

    /// A wake writes down a page the record does not hold, with no chat and its server, so no
    /// chat claims it and every chat is told so; a page the record holds keeps its chat.
    /// The record's folder keeps it out of every git status.
    #[test]
    fn a_wake_writes_down_a_page_with_no_chat_and_keeps_a_recorded_one() {
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        for folder in ["sites/framework-laptops", "sites/porto"] {
            std::fs::create_dir_all(workspace.path().join(folder)).unwrap();
        }
        write_record(
            workspace.path(),
            vec![page(
                "sites/framework-laptops",
                "Framework laptops",
                Some(&maker),
                &PAGE_SERVER,
            )],
        );
        let argv = |words: &[&str]| words.iter().map(|w| w.to_string()).collect::<Vec<_>>();
        let bind = argv(&[
            "/usr/local/bin/instafy",
            "bind",
            "serve",
            ".",
            "--port",
            "20001",
        ]);
        record_woken_page(
            workspace.path(),
            "sites/framework-laptops",
            "Renamed",
            &bind,
        )
        .unwrap();
        record_woken_page(workspace.path(), "./sites/porto/", "Porto", &bind).unwrap();
        record_woken_page(workspace.path(), ".", "The app", &bind).unwrap();
        let lines = space_pages_lines(workspace.path(), Some(&maker), &[]);
        assert_eq!(
            lines,
            "- The space's pages:\n\
             \x20 - \"Porto\", in `sites/porto/`: which chat made it isn't known.\n\
             \x20 - \"Framework laptops\", in `sites/framework-laptops/`: made in this chat.\n"
        );
        assert!(
            space_pages_lines(workspace.path(), Some(&other), &[]).contains(
                "\"Framework laptops\", in `sites/framework-laptops/`: made in another chat, read-only here."
            )
        );
        assert_eq!(
            std::fs::read(workspace.path().join(PAGES_RECORD_DIR).join(".gitignore")).unwrap(),
            PAGES_RECORD_IGNORE
        );
        // a wake with no record at all starts one
        let fresh = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(fresh.path().join("sites/porto")).unwrap();
        record_woken_page(fresh.path(), "sites/porto", "Porto", &bind).unwrap();
        assert_eq!(
            space_pages_lines(fresh.path(), Some(&maker), &[]),
            "- The space's pages:\n  - \"Porto\", in `sites/porto/`: which chat made it isn't known.\n"
        );
    }

    #[test]
    fn imported_page_guides_follow_the_creating_chat_after_a_cold_start() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        for folder in ["sites/gallery", "sites/second", "sites/trip", "sites/app"] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        let skill = ws.join(".agents/skills/room-tools");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("SKILL.md"), "# Rooms").unwrap();
        std::fs::write(skill.join("view.mjs"), "throw new Error()").unwrap();
        let served = ["node", "../../.agents/skills/room-tools/view.mjs"];
        take_the_controllers_pages(
            ws,
            &leased_with(vec![
                page("sites/gallery", "Gallery", Some(&maker), &served),
                page("sites/second", "Second", Some(&other), &served),
                page("sites/trip", "Trip", Some(&maker), &["uw", "host"]),
                page("sites/app", "App", Some(&other), &["node", "./server.mjs"]),
            ]),
        );
        let commands = ["uw".to_string()];
        let lines = space_pages_lines(ws, Some(&maker), &commands);
        assert_eq!(
            lines.matches(".agents/skills/room-tools/SKILL.md").count(),
            2,
            "{lines}"
        );
        assert!(lines.contains("sites/gallery/`: made in this chat"));
        assert!(lines.contains("sites/second/`: made in another chat, read-only here"));
        assert!(lines.contains("sites/trip/`: made in this chat"));
        assert!(!lines.contains("sites/app") && !lines.contains("view.mjs"));
        let held = HeldPages::of_turn_when(true, ws, Some(&maker), &commands, None);
        assert!(held.holds("sites/second/asset.glb"));
        assert!(!held.holds("sites/gallery/scene.json"));
        assert!(!held.holds("sites/app/data"));
        let other_turn = HeldPages::of_turn_when(true, ws, Some(&other), &commands, None);
        assert!(other_turn.holds("sites/gallery/scene.json"));
        assert!(other_turn.holds("sites/trip/map.json"));
        assert!(!other_turn.holds("sites/second/asset.glb"));

        let check_owner = || {
            let lines = space_pages_lines(ws, Some(&other), &commands);
            assert!(lines.contains("sites/gallery/`: made in another chat, read-only here"));
            assert!(!lines.contains("room-tools/SKILL.md"));
            let held = HeldPages::of_turn_when(true, ws, Some(&other), &commands, None);
            assert!(held.holds("sites/gallery/scene.json"));
            assert!(!held.holds("sites/second/asset.glb"));
        };
        std::fs::rename(skill.join("SKILL.md"), skill.join("SKILL.disabled.md")).unwrap();
        check_owner();
        std::fs::write(skill.join("SKILL.md"), "Conflicting copy").unwrap();
        check_owner();
        std::fs::remove_dir_all(&skill).unwrap();
        check_owner();
    }

    #[test]
    fn a_pack_listener_must_name_one_installed_command() {
        let root = tempfile::tempdir().unwrap();
        let pack = crate::skill_packs::tests::pack_with_command(root.path(), "demo", "show");
        let script = pack.dir.join("scripts/run.mjs");
        let server = ["node", script.to_str().unwrap()];
        let image = ["node", "/opt/instafy/skill-packs/demo/scripts/run.mjs"];
        let packs = std::slice::from_ref(&pack);
        assert_eq!(pack_page_command(&server, packs), Some("show"));
        assert_eq!(pack_page_command(&image, packs), Some("show"));
        for other in [
            "scripts/run.mjs",
            "/app/demo/scripts/run.mjs",
            "/app/server.mjs",
            "/tmp/opt/instafy/skill-packs/demo/scripts/run.mjs",
            "/opt/instafy/skill-packs/other/scripts/run.mjs",
            "/opt/instafy/skill-packs/demo/./scripts/run.mjs",
            "/opt/instafy/skill-packs/demo/scripts/run.mjs.bak",
        ] {
            assert_eq!(pack_page_command(&["node", other], packs), None);
        }
        assert_ne!(
            pack_page_command(&["python", server[1]], packs),
            Some("show")
        );
        assert_eq!(
            pack_page_command(&["node", server[1], "extra"], packs),
            None
        );
        let conflict = crate::skill_packs::tests::pack_with_command(root.path(), "other", "show");
        let conflicts = [pack.clone(), conflict];
        let mut aliases = pack;
        aliases.bin.push(crate::skill_packs::PackBin {
            name: "another".into(),
            entry: "scripts/run.mjs".into(),
        });
        for saved in [server, image] {
            assert_eq!(pack_page_command(&saved, &[]), None);
            assert_eq!(pack_page_command(&saved, &conflicts), None);
            assert_eq!(
                pack_page_command(&saved, std::slice::from_ref(&aliases)),
                None
            );
        }
    }

    #[test]
    #[ignore = "needs the installed interactive-map pack"]
    fn a_map_reopened_by_port_is_still_the_makers_page() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        let pack = crate::skill_packs::installed_packs()
            .iter()
            .find(|pack| pack.name == "interactive-map")
            .unwrap();
        let commands = installed_page_commands();
        let folder = "sites/trip";
        std::fs::create_dir_all(ws.join(folder)).unwrap();
        crate::jobs::runtime_pack_files::keep_current(
            ws,
            std::slice::from_ref(pack),
            Some((24, 0, 0)),
        );
        write_record(
            ws,
            vec![page(folder, "Trip", Some(&maker), &["uw", "host"])],
        );
        // The lease was recorded by the Linux image. A desktop runtime installs the same pack elsewhere.
        let server = [
            "node",
            "/opt/instafy/skill-packs/interactive-map/scripts/uw.mjs",
        ];
        take_the_controllers_pages(
            ws,
            &leased_with(vec![page(folder, "Trip", Some(&maker), &server)]),
        );
        assert_eq!(
            recorded_server(&read_record(ws).unwrap()["pages"][0]),
            server
        );
        let held = HeldPages::of_turn_when(true, ws, Some(&other), &commands, None);
        assert!(held.holds("sites/trip/index.html"));
        let own = HeldPages::of_turn_when(true, ws, Some(&maker), &commands, None);
        assert!(!own.holds("sites/trip/index.html"));
        let lines = space_pages_lines(ws, Some(&maker), &commands);
        assert!(lines.contains("sites/trip/`: made in this chat"), "{lines}");
        assert!(
            lines.contains(".agents/skills/interactive-map/SKILL.md"),
            "{lines}"
        );
        assert!(!lines.contains("uw.mjs"));
    }

    #[test]
    fn pack_page_guide_needs_one_matching_managed_copy() {
        let packs = tempfile::tempdir().unwrap();
        let dir = crate::skill_packs::tests::make_pack(packs.path(), "demo", true);
        let pack = crate::skill_packs::load_pack(&dir).unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let program = commands_of(&pack).next().unwrap();
        let guide = || pack_page_guide(ws, program, std::slice::from_ref(&pack));
        let path = ".agents/skills/demo/SKILL.md";
        assert!(guide().is_none());
        crate::jobs::runtime_pack_files::keep_current(
            ws,
            std::slice::from_ref(&pack),
            Some((22, 11, 0)),
        );
        assert_eq!(guide().as_deref(), Some(path));
        assert!(pack_page_guide(ws, program, &[pack.clone(), pack.clone()]).is_none());
        std::fs::write(ws.join(path), "# Different imported skill").unwrap();
        assert!(guide().is_none());
    }

    #[test]
    fn imported_page_needs_a_direct_script_and_one_enabled_guide() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let site = "sites/studio";
        std::fs::create_dir_all(ws.join(site)).unwrap();
        let dir = ws.join(".agents/skills/room-tools");
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("view.mjs");
        let guide = dir.join("SKILL.md");
        let disabled = dir.join("SKILL.disabled.md");
        let server = ["node", "../../.agents/skills/room-tools/view.mjs"];
        let listed = |words: &[&str]| {
            write_record(ws, vec![page(site, "Room", None, words)]);
            space_pages_lines(ws, None, &[]).contains("room-tools/SKILL.md")
        };
        std::fs::write(&guide, "# Rooms").unwrap();
        assert!(!listed(&server));
        std::fs::write(&script, "").unwrap();
        assert!(listed(&server));
        for words in [
            ["node", "../../../.agents/skills/room-tools/view.mjs"],
            ["node", "other/../../../.agents/skills/room-tools/view.mjs"],
            ["anything", server[1]],
        ] {
            assert!(!listed(&words), "{words:?}");
        }
        std::fs::write(&disabled, "# Disabled").unwrap();
        assert!(!listed(&server));
        std::fs::remove_file(&guide).unwrap();
        assert!(!listed(&server));
        std::fs::remove_file(&disabled).unwrap();
        assert!(!listed(&server));
        std::os::unix::fs::symlink(&script, &guide).unwrap();
        assert!(!listed(&server));
        std::fs::remove_file(&guide).unwrap();
        std::fs::write(&guide, "# Rooms").unwrap();
        std::fs::remove_file(&script).unwrap();
        std::os::unix::fs::symlink(&guide, &script).unwrap();
        assert!(!listed(&server));
    }

    /// A leased job's payload with the space's pages as the controller holds them.
    fn leased_with(pages: Vec<JsonValue>) -> JsonValue {
        json!({ "prompt_text": "hi", "space_pages": { "pages": pages } })
    }

    fn record_folders(workspace: &Path) -> Vec<(String, Option<String>)> {
        read_record(workspace).unwrap()["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|page| {
                (
                    page["folder"].as_str().unwrap().to_string(),
                    page["conversationId"].as_str().map(str::to_string),
                )
            })
            .collect()
    }

    /// A release replaced the machine and the workspace was cloned again: the record in the
    /// folder is gone. The controller's pages are taken over it before the turn reads it, so the
    /// page another chat made is still that chat's, read-only to this chat's turn and held, and
    /// its own chat still changes it. A page the controller holds for no chat is nobody's, and one
    /// whose folder is not in the workspace is not written down.
    #[test]
    fn a_lost_record_is_filled_in_from_the_controllers_pages() {
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        for folder in ["sites/framework-laptops", "sites/porto"] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        let leased = leased_with(vec![
            page("sites/porto", "Porto", None, &PAGE_SERVER),
            page(
                "sites/framework-laptops",
                "Framework laptops",
                Some(&maker),
                &["instafy", "bind", "serve"],
            ),
            page("sites/gone", "Gone", Some(&maker), &PAGE_SERVER),
            page("../outside", "Outside", Some(&maker), &PAGE_SERVER),
        ]);
        assert_eq!(space_pages_lines(ws, Some(&other), &[]), "");
        take_the_controllers_pages(ws, &leased);
        assert_eq!(
            record_folders(ws),
            [
                ("sites/porto".to_string(), None),
                (
                    "sites/framework-laptops".to_string(),
                    Some(maker.to_string())
                ),
            ]
        );
        assert_eq!(
            space_pages_lines(ws, Some(&other), &[]),
            "- The space's pages:\n\
             \x20 - \"Porto\", in `sites/porto/`: which chat made it isn't known.\n\
             \x20 - \"Framework laptops\", in `sites/framework-laptops/`: made in another chat, read-only here.\n"
        );
        assert!(
            HeldPages::of_turn_when(true, ws, Some(&other), &[], None)
                .holds("sites/framework-laptops/data.json")
        );
        assert!(
            !HeldPages::of_turn_when(true, ws, Some(&maker), &[], None)
                .holds("sites/framework-laptops/data.json")
        );
        assert_eq!(
            std::fs::read(ws.join(PAGES_RECORD_DIR).join(".gitignore")).unwrap(),
            PAGES_RECORD_IGNORE
        );
        // taken again, nothing changes
        let before = std::fs::read(ws.join(PAGES_RECORD)).unwrap();
        take_the_controllers_pages(ws, &leased);
        assert_eq!(std::fs::read(ws.join(PAGES_RECORD)).unwrap(), before);
    }

    #[test]
    fn a_full_lease_keeps_every_page_even_outside_the_prompt() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        // The controller leases up to 200 rows. A local entry or a duplicate must not
        // cost the oldest leased page its protection, even on the first turn.
        let pages: Vec<_> = (1..=200)
            .map(|i| {
                let folder = format!("sites/page-{i}");
                std::fs::create_dir_all(ws.join(&folder)).unwrap();
                page(&folder, "Page", Some(&maker), &PAGE_SERVER)
            })
            .collect();
        let leased = leased_with(pages.clone());
        std::fs::create_dir_all(ws.join("sites/local")).unwrap();
        for local in [
            vec![],
            vec![
                page("sites/gone", "Gone", None, &PAGE_SERVER),
                page("sites/local", "Local", None, &PAGE_SERVER),
                pages[0].clone(),
                pages[0].clone(),
            ],
        ] {
            write_record(ws, local);
            take_the_controllers_pages(ws, &leased);
            assert_eq!(read_record(ws).unwrap()["pages"], json!(pages));
            let lines = space_pages_lines(ws, Some(&other), &[]);
            assert_eq!(lines.lines().count(), 13);
            assert!(!lines.contains("page-200"));
            let held = HeldPages::of_turn_when(true, ws, Some(&other), &[], None);
            assert!(held.holds("sites/page-200/index.html"));
        }
    }

    #[test]
    fn a_bind_listener_is_still_the_makers_page_after_a_wake() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        std::fs::create_dir_all(ws.join("sites/brief")).unwrap();
        // A port inspection sees the actual listener rather than its parent CLI.
        for server in [
            ["node", "/opt/instafy/dist/bind/bin/instafy-bind.mjs"],
            ["node", "/repo/packages/instafy-bind/bin/instafy-bind.mjs"],
            ["instafy-bind", "serve"],
            ["instafy-bind.mjs", "serve"],
        ] {
            let leased = leased_with(vec![page("sites/brief", "Brief", Some(&maker), &server)]);
            for local in [
                vec![],
                vec![page("sites/brief", "Brief", None, &PAGE_SERVER)],
            ] {
                write_record(ws, local);
                take_the_controllers_pages(ws, &leased);
                let held = HeldPages::of_turn_when(true, ws, Some(&other), &[], None);
                assert!(held.holds("sites/brief/index.html"), "{server:?}");
                let own = HeldPages::of_turn_when(true, ws, Some(&maker), &[], None);
                assert!(!own.holds("sites/brief/index.html"));
            }
        }
        for server in [
            ["node", "./server.mjs"],
            ["node", "/repo/bin/instafy-bind.mjs"],
            ["node", "../dist/bind/bin/instafy-bind.mjs"],
            ["node", "/app/../dist/bind/bin/instafy-bind.mjs"],
            ["instafy-bind", "check"],
            ["npm", "run"],
        ] {
            assert!(!is_page_server(&server, &[]), "{server:?}");
        }
    }

    #[test]
    fn the_leased_server_identifies_a_page_even_when_the_local_command_is_stale() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, other) = (Uuid::new_v4(), Uuid::new_v4());
        for folder in ["sites/room", "sites/board"] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        for missing in [&[][..], &["instafy"], &["instafy", " "], &["node", ""]] {
            write_record(
                ws,
                vec![
                    page("sites/room", "Room", None, &["npm", "run"]),
                    page("sites/board", "Board", Some(&maker), &PAGE_SERVER),
                ],
            );
            let leased = leased_with(vec![
                page("sites/room", "Room", Some(&maker), &PAGE_SERVER),
                page("sites/board", "Board", Some(&maker), missing),
            ]);
            take_the_controllers_pages(ws, &leased);
            let held = HeldPages::of_turn_when(true, ws, Some(&other), &[], None);
            assert!(held.holds("sites/room/index.html"));
            assert!(held.holds("sites/board/index.html"), "{missing:?}");
        }
    }

    #[test]
    fn a_wake_without_a_chat_cannot_evict_a_page_with_a_chat() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let maker = Uuid::new_v4();
        let mut pages: Vec<_> = (0..MAX_RECORDED)
            .map(|i| {
                let folder = format!("sites/page-{i}");
                std::fs::create_dir_all(ws.join(&folder)).unwrap();
                page(&folder, "Page", Some(&maker), &PAGE_SERVER)
            })
            .collect();
        std::fs::create_dir_all(ws.join("sites/older")).unwrap();
        let wake = || {
            record_woken_page(
                ws,
                "sites/older",
                "Older",
                &["instafy".into(), "bind".into()],
            )
            .unwrap()
        };
        write_record(ws, pages.clone());
        wake();
        assert_eq!(read_record(ws).unwrap()["pages"], json!(pages));
        pages[0].as_object_mut().unwrap().remove("conversationId");
        write_record(ws, pages);
        wake();
        let folders = record_folders(ws);
        assert_eq!(folders.len(), MAX_RECORDED);
        assert_eq!(folders[0], ("sites/older".to_string(), None));
        assert!(folders[1..].iter().all(|(_, chat)| chat.is_some()));
    }

    /// The record names a chat that is gone for the person the turn runs for: it no longer
    /// exists, they moved it to Trash, or nobody asks in it. The controller leaves that chat out
    /// of the page it gives the turn, so the page reads with no chat and nothing holds it: it is
    /// not read-only in every chat for good. So does a page the controller holds no row for. The
    /// controller's chat for a page replaces the record's, and a controller that sends no pages
    /// leaves the record as it is.
    #[test]
    fn a_page_whose_chat_is_gone_reads_as_made_in_no_chat() {
        let (gone, kept, this) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        for folder in [
            "sites/trashed",
            "sites/kept",
            "sites/unlisted",
            "sites/moved",
        ] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        let recorded = vec![
            page("sites/trashed", "Trashed", Some(&gone), &PAGE_SERVER),
            page("sites/kept", "Kept", Some(&kept), &PAGE_SERVER),
            page("sites/unlisted", "Unlisted", Some(&gone), &PAGE_SERVER),
            page("sites/moved", "Moved", Some(&gone), &PAGE_SERVER),
        ];
        write_record(ws, recorded.clone());
        let held = |ws: &Path| HeldPages::of_turn_when(true, ws, Some(&this), &[], None);
        assert!(held(ws).holds("sites/trashed/data.json"));

        // a controller from before it kept the record: nothing is taken
        take_the_controllers_pages(ws, &json!({ "prompt_text": "hi" }));
        take_the_controllers_pages(ws, &json!({ "space_pages": null }));
        assert_eq!(read_record(ws).unwrap()["pages"], json!(recorded));

        take_the_controllers_pages(
            ws,
            &leased_with(vec![
                page("sites/trashed", "Trashed", None, &PAGE_SERVER),
                page("sites/kept", "Kept", Some(&kept), &PAGE_SERVER),
                page("sites/moved", "Moved", Some(&this), &PAGE_SERVER),
            ]),
        );
        assert_eq!(
            record_folders(ws),
            [
                ("sites/trashed".to_string(), None),
                ("sites/kept".to_string(), Some(kept.to_string())),
                ("sites/unlisted".to_string(), None),
                ("sites/moved".to_string(), Some(this.to_string())),
            ]
        );
        let lines = space_pages_lines(ws, Some(&this), &[]);
        assert_eq!(
            lines,
            "- The space's pages:\n\
             \x20 - \"Trashed\", in `sites/trashed/`: which chat made it isn't known.\n\
             \x20 - \"Kept\", in `sites/kept/`: made in another chat, read-only here.\n\
             \x20 - \"Unlisted\", in `sites/unlisted/`: which chat made it isn't known.\n\
             \x20 - \"Moved\", in `sites/moved/`: made in this chat.\n"
        );
        let held = held(ws);
        assert!(!held.holds("sites/trashed/data.json"));
        assert!(!held.holds("sites/unlisted/data.json"));
        assert!(!held.holds("sites/moved/data.json"));
        assert!(held.holds("sites/kept/data.json"));
    }

    /// As a turn that may write files begins, the folders that are in the workspace are written
    /// down, two names deep: real folders only, no hidden one and no `node_modules`. The CLI
    /// gives a page to the chat that opens it only when its folder is not among them. A turn that
    /// takes up an earlier attempt keeps that attempt's list: the same job leased again, or the
    /// job it carries on.
    #[test]
    fn the_folders_a_turn_began_with_are_written_down() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        for folder in [
            "sites/porto/data",
            "trip",
            ".hidden/inside",
            "node_modules/pkg",
            "sites/.bind",
        ] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        std::fs::write(ws.join("notes.md"), "notes\n").unwrap();
        std::os::unix::fs::symlink(ws.join("trip"), ws.join("sites/link")).unwrap();
        let list = |ws: &Path| -> JsonValue {
            serde_json::from_str(
                &std::fs::read_to_string(ws.join(PAGES_RECORD_DIR).join(TURN_FOLDERS_FILE))
                    .unwrap(),
            )
            .unwrap()
        };
        let (first, carried_on, later) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        write_down_the_turns_folders(ws, &first, None);
        assert_eq!(
            list(ws),
            json!({
                "version": 1,
                "job": first.to_string(),
                "folders": ["sites", "sites/porto", "trip"],
                "complete": true,
            })
        );
        assert_eq!(
            std::fs::read(ws.join(PAGES_RECORD_DIR).join(".gitignore")).unwrap(),
            PAGES_RECORD_IGNORE
        );
        // the turn makes a page; leased again after a stop, its list is the one it began with
        std::fs::create_dir_all(ws.join("sites/framework-laptops")).unwrap();
        write_down_the_turns_folders(ws, &first, None);
        assert_eq!(list(ws)["folders"], json!(["sites", "sites/porto", "trip"]));
        // so is the list of a job that carries that one on, under its own name
        write_down_the_turns_folders(ws, &carried_on, Some(&first));
        assert_eq!(
            list(ws),
            json!({
                "version": 1,
                "job": carried_on.to_string(),
                "folders": ["sites", "sites/porto", "trip"],
                "complete": true,
            })
        );
        // another turn begins with the page there
        write_down_the_turns_folders(ws, &later, Some(&first));
        assert_eq!(
            list(ws),
            json!({
                "version": 1,
                "job": later.to_string(),
                "folders": ["sites", "sites/framework-laptops", "sites/porto", "trip"],
                "complete": true,
            })
        );
    }

    /// Holding is on unless the runtime's setting switches it off. Off, a turn holds nothing: a
    /// change to another chat's page stays, a file returned for it is written, and the reply is
    /// the model's. The turn is still told which chat made each page.
    #[tokio::test]
    async fn with_holding_switched_off_nothing_is_held_or_put_back() {
        for on in [
            None,
            Some(""),
            Some("1"),
            Some("true"),
            Some("on"),
            Some("anything"),
        ] {
            assert!(holding_reads_on(on), "{on:?}");
        }
        for off in ["0", "false", "off", "no", " OFF ", "False"] {
            assert!(!holding_reads_on(Some(off)), "{off}");
        }
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let their_data = ws.join("sites/framework-laptops/data.json");

        let mut off = HeldPages::of_turn_when(false, ws, Some(&this), &[], Some(&start));
        assert!(!off.holds("sites/framework-laptops/data.json"));
        std::fs::write(&their_data, "{\"items\":[]}\n").unwrap();
        off.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(ws, &[edit_step("sites/framework-laptops/data.json")]),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(&their_data).unwrap(),
            "{\"items\":[]}\n"
        );
        let mut files = vec![returned_file(
            "sites/framework-laptops/data.json",
            Some("{}\n"),
        )];
        off.leave_out_returned(ws, &mut files);
        off.leave_out_held(&mut files);
        assert_eq!(files.len(), 1);
        assert!(!off.changed_a_page());
        assert_eq!(off.reply_line(), None);
        assert_eq!(off.artifact(), None);
        let mut reply = "I emptied the comparison.".to_string();
        off.reply(&mut reply, &files);
        assert_eq!(reply, "I emptied the comparison.");
        assert!(space_pages_lines(ws, Some(&this), &[]).contains(
            "\"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in another chat, read-only here."
        ));

        // switched on, the same change goes back
        let mut on = HeldPages::of_turn_when(true, ws, Some(&this), &[], Some(&start));
        on.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(ws, &[edit_step("sites/framework-laptops/data.json")]),
        )
        .await;
        assert_eq!(std::fs::read_to_string(&their_data).unwrap(), THEIRS);
        assert_eq!(on.reply_line().as_deref(), Some(NOT_CHANGED));
    }

    fn returned_file(path: &str, content: Option<&str>) -> CodexFileDescriptor {
        CodexFileDescriptor {
            path: path.to_string(),
            workspace_path: path.to_string(),
            label: None,
            description: None,
            mime_type: None,
            content: content.map(str::to_string),
            content_base64: None,
            change: None,
        }
    }

    /// A turn holds each page the record gives to another chat, by that page's own folder: not a
    /// page this chat made, nor one whose chat isn't recorded, nor a folder that only starts with
    /// the same name, nor what the runtime keeps in a folder. A file the turn returns for a held page
    /// is never written, and the reply names that page.
    #[test]
    fn a_turn_holds_the_pages_another_chat_made_by_their_folders() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        for folder in [
            "sites/framework-laptops/notes",
            "sites/framework-13-16",
            "seville-3-days",
        ] {
            std::fs::create_dir_all(workspace.path().join(folder)).unwrap();
        }
        write_record(
            workspace.path(),
            vec![
                page(
                    "sites/framework-laptops",
                    "Framework Laptop 12, 13 and 16",
                    Some(&other),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/framework-laptops/notes",
                    "Notes",
                    Some(&this),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/framework-13-16",
                    "Framework Laptop 13 vs 16",
                    Some(&this),
                    &PAGE_SERVER,
                ),
                page("seville-3-days", "Seville in 3 days", None, &PAGE_SERVER),
            ],
        );
        let mut held = HeldPages::of_turn(workspace.path(), Some(&this), &[], None);
        let held_in = |path: &str| held.page_of(path).map(|page| page.folder.clone());
        assert_eq!(
            held_in("sites/framework-laptops/data.json").as_deref(),
            Some("sites/framework-laptops")
        );
        for free in [
            "sites/framework-laptops/notes/today.md",
            "sites/framework-13-16/data.json",
            "seville-3-days/index.html",
            "sites/framework-laptops-2/data.json",
            "sites/framework-laptops/.bind/server.json",
            "sites/framework-laptops",
        ] {
            assert_eq!(held_in(free), None, "{free}");
        }
        assert!(
            HeldPages::of_turn(workspace.path(), Some(&other), &[], None)
                .page_of("sites/framework-laptops/data.json")
                .is_none()
        );

        let mut files = vec![
            returned_file(
                "sites/framework-laptops/data.json",
                Some("{\"title\":\"\"}\n"),
            ),
            returned_file("./sites/framework-laptops/app.js", None),
            returned_file("sites/framework-13-16/data.json", Some("{}\n")),
        ];
        held.leave_out_returned(workspace.path(), &mut files);
        let kept: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(kept, ["sites/framework-13-16/data.json"]);
        assert!(held.changed_a_page());
        assert_eq!(
            held.reply_line().as_deref(),
            Some("I didn't change “Framework Laptop 12, 13 and 16”: it was made in another chat.")
        );
        let artifact = held.artifact().unwrap();
        assert_eq!(artifact["kind"], "write-scope/read-only-blocked");
        assert_eq!(
            artifact["metadata"]["reportedFiles"],
            json!(["sites/framework-laptops/data.json"])
        );
        assert_eq!(
            artifact["metadata"]["readOnlyPaths"],
            json!(["sites/framework-laptops/"])
        );

        // nothing returned for a held page: nothing to say
        let mut quiet = HeldPages::of_turn(workspace.path(), Some(&this), &[], None);
        let mut own = vec![returned_file(
            "sites/framework-13-16/data.json",
            Some("{}\n"),
        )];
        quiet.leave_out_returned(workspace.path(), &mut own);
        assert_eq!(own.len(), 1);
        assert!(!quiet.changed_a_page());
        assert_eq!(quiet.reply_line(), None);
        assert_eq!(quiet.artifact(), None);
    }

    fn canonical_git(workspace: &Path, args: &[&str]) {
        let git_dir = workspace.join(".instafy/.git");
        let output = crate::git_env::git_command()
            .arg("--git-dir")
            .arg(&git_dir)
            .arg("--work-tree")
            .arg(workspace)
            .args(args)
            .current_dir(workspace)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// A space whose repository is its `.instafy/.git`, as a hosted space's is: another chat's
    /// comparison and this chat's page, both saved, and the record of which chat made each.
    fn space_with_two_pages(this: &Uuid, other: &Uuid) -> tempfile::TempDir {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        std::fs::create_dir_all(ws.join(".instafy")).unwrap();
        canonical_git(ws, &["init", "-q", "-b", "main"]);
        for (path, text) in [
            ("sites/framework-laptops/data.json", THEIRS),
            ("sites/framework-laptops/notes.md", "saved notes\n"),
            (
                "sites/framework-laptops/data/records/read_offer.json",
                "[]\n",
            ),
            ("sites/framework-13-16/data.json", "{}\n"),
        ] {
            std::fs::create_dir_all(ws.join(path).parent().unwrap()).unwrap();
            std::fs::write(ws.join(path), text).unwrap();
        }
        canonical_git(ws, &["add", "--", "sites"]);
        canonical_git(
            ws,
            &[
                "-c",
                "user.name=Instafy Test",
                "-c",
                "user.email=test@instafy.invalid",
                "commit",
                "-q",
                "-m",
                "saved",
            ],
        );
        write_record(
            ws,
            vec![
                page(
                    "sites/framework-laptops",
                    "Framework Laptop 12, 13 and 16",
                    Some(other),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/framework-13-16",
                    "Framework Laptop 13 vs 16",
                    Some(this),
                    &PAGE_SERVER,
                ),
            ],
        );
        workspace
    }

    const THEIRS: &str = "{\"items\":[\"Laptop 12\",\"Laptop 13\",\"Laptop 16\"]}\n";
    const NOT_CHANGED: &str =
        "I didn't change “Framework Laptop 12, 13 and 16”: it was made in another chat.";

    /// An edit step of a run, as the run's events carry it.
    fn edit_step(path: &str) -> JsonValue {
        json!({"type": "item.completed", "item": {
            "id": "patch", "type": "file_change", "paths": [path], "status": "completed",
        }})
    }

    /// A command of a run, as the run's events carry it.
    fn command_step(command: &str) -> JsonValue {
        json!({"type": "item.completed", "item": {
            "id": "command", "type": "command_execution", "command": command,
            "command_argv": ["bash", "-lc", command], "status": "completed",
        }})
    }

    /// Once the turn's model is done, what its own steps changed in another chat's page goes back
    /// as the space's latest save holds it, in a space whose repository is its `.instafy/.git`: a
    /// file an edit step deleted and typed again. What else changed there while the turn ran, which
    /// no step of the turn reached, stays: the page's own server saving a viewer's click. So does
    /// work another turn left there unsaved, and what the turn changed in its own page.
    #[tokio::test]
    async fn a_turn_puts_back_only_what_its_own_steps_changed_in_another_chats_page() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        // the other chat's work, not saved yet when this turn begins
        std::fs::write(ws.join("sites/framework-laptops/weights.json"), "{}\n").unwrap();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], Some(&start));

        // the turn deletes the other chat's data and types it again with a stray character, and
        // changes its own page; meanwhile a viewer's click on the other chat's page is written
        let their_data = ws.join("sites/framework-laptops/data.json");
        std::fs::remove_file(&their_data).unwrap();
        std::fs::write(
            &their_data,
            "{\"items\":[\"Laptop 12\",\n+  \"Laptop 16\"]}\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("sites/framework-13-16/data.json"),
            "{\"from\":\"memory\"}\n",
        )
        .unwrap();
        let click = "[{\"ref\":\"laptop:12\",\"price\":\"999\"}]\n";
        std::fs::write(
            ws.join("sites/framework-laptops/data/records/read_offer.json"),
            click,
        )
        .unwrap();
        let steps = TurnSteps::of_events(
            ws,
            &[
                edit_step(&their_data.display().to_string()),
                edit_step("sites/framework-13-16/data.json"),
                command_step("cat sites/framework-laptops/data.json"),
            ],
        );
        held.put_back(ws, Some(&start), steps).await;

        assert_eq!(std::fs::read_to_string(&their_data).unwrap(), THEIRS);
        assert_eq!(
            std::fs::read_to_string(
                ws.join("sites/framework-laptops/data/records/read_offer.json")
            )
            .unwrap(),
            click
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/weights.json")).unwrap(),
            "{}\n"
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-13-16/data.json")).unwrap(),
            "{\"from\":\"memory\"}\n"
        );
        assert_eq!(
            held.restored,
            BTreeSet::from(["sites/framework-laptops/data.json".to_string()])
        );
        // The chat's line counts a step by its newest message, so it counts only what the turn
        // kept: an edit step whose every file went back gets one more message that says it was
        // declined, one that also changed this chat's own page one that names only what it kept,
        // and the edit of this chat's own page alone keeps its own message.
        let mut theirs = edit_step(&their_data.display().to_string());
        theirs["item"]["id"] = json!("theirs");
        let mut ours = edit_step("sites/framework-13-16/data.json");
        ours["item"]["id"] = json!("ours");
        let mut both = edit_step("sites/framework-13-16/data.json");
        both["item"]["id"] = json!("both");
        both["item"]["paths"] = json!([
            "sites/framework-laptops/data.json",
            "sites/framework-13-16/data.json"
        ]);
        let mut started = edit_step("sites/framework-laptops/data.json");
        started["type"] = json!("item.started");
        started["item"]["status"] = json!("in_progress");
        let events = [started, theirs, ours, both];
        let messages = super::super::put_back_edit_messages(&held, ws, &[&events]);
        let steps: Vec<(String, String, JsonValue, String, JsonValue)> = messages
            .iter()
            .map(|message| {
                let metadata = message.metadata.clone().expect("its metadata");
                assert_eq!(message.message_type.as_deref(), Some("file_change"));
                assert_eq!(metadata["kind"], "codex_file_change");
                assert_eq!(metadata["eventType"], "item.completed");
                assert_eq!(metadata["activity"]["key"], "builtin/edit");
                (
                    metadata["itemId"].as_str().unwrap().to_string(),
                    metadata["status"].as_str().unwrap().to_string(),
                    metadata["paths"].clone(),
                    message.content.clone(),
                    metadata["activity"]["count"].clone(),
                )
            })
            .collect();
        let theirs_path = their_data.display().to_string();
        assert_eq!(
            steps,
            [
                (
                    "theirs".to_string(),
                    "declined".to_string(),
                    json!([theirs_path]),
                    format!("File change put back: {theirs_path}"),
                    json!(1),
                ),
                (
                    "both".to_string(),
                    "completed".to_string(),
                    json!(["sites/framework-13-16/data.json"]),
                    "Applied file changes: sites/framework-13-16/data.json".to_string(),
                    json!(1),
                ),
            ]
        );
        assert_eq!(held.reply_line().as_deref(), Some(NOT_CHANGED));
        let artifact = held.artifact().unwrap();
        assert_eq!(artifact["kind"], "write-scope/read-only-blocked");
        assert_eq!(
            artifact["metadata"]["changedPaths"],
            json!(["sites/framework-laptops/data.json"])
        );
        assert_eq!(
            artifact["metadata"]["restoredPaths"],
            json!(["sites/framework-laptops/data.json"])
        );
        // no path under the other chat's page goes in the turn's files or its save
        let mut files = vec![
            returned_file("sites/framework-laptops/data/records/read_offer.json", None),
            returned_file("./sites/framework-laptops/weights.json", None),
            returned_file("sites/framework-13-16/data.json", None),
        ];
        held.leave_out_held(&mut files);
        let kept: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(kept, ["sites/framework-13-16/data.json"]);
        // nothing more to put back: the page is as it was
        held.put_back(ws, Some(&start), TurnSteps::default()).await;
        assert_eq!(held.restored.len(), 1);
    }

    /// A command that names another chat's page reached all of it: what changed there goes back as
    /// it was when the turn began. A file saved then comes back as the latest save holds it, one
    /// the turn added goes, and one that wasn't saved then gets back the bytes it held then (a
    /// stopped turn's edit, kept unsaved): putting it back as saved would undo that work, and
    /// leaving it would save the turn's change under its message.
    #[tokio::test]
    async fn a_file_not_saved_when_the_turn_began_goes_back_to_its_bytes_then() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let notes = ws.join("sites/framework-laptops/notes.md");
        let weights = ws.join("sites/framework-laptops/weights.json");
        std::fs::write(&notes, "an edit not saved yet\n").unwrap();
        std::fs::write(&weights, "{\"Laptop 12\":\"1.3 kg\"}\n").unwrap();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], Some(&start));

        let command = "cd sites && rm -f framework-laptops/weights.json && printf 'mine\\n' > framework-laptops/notes.md && mkdir -p framework-laptops/v2 && echo '<p>new</p>' > framework-laptops/v2/index.html && printf '{}' > framework-laptops/data.json";
        std::fs::remove_file(&weights).unwrap();
        std::fs::write(&notes, "mine\n").unwrap();
        std::fs::create_dir_all(ws.join("sites/framework-laptops/v2")).unwrap();
        std::fs::write(
            ws.join("sites/framework-laptops/v2/index.html"),
            "<p>new</p>\n",
        )
        .unwrap();
        std::fs::write(ws.join("sites/framework-laptops/data.json"), "{}").unwrap();
        held.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(ws, &[command_step(command)]),
        )
        .await;

        assert_eq!(
            std::fs::read_to_string(&notes).unwrap(),
            "an edit not saved yet\n"
        );
        assert_eq!(
            std::fs::read_to_string(&weights).unwrap(),
            "{\"Laptop 12\":\"1.3 kg\"}\n"
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/data.json")).unwrap(),
            THEIRS
        );
        assert!(!ws.join("sites/framework-laptops/v2/index.html").exists());
        assert_eq!(held.restored.len(), 4, "{:?}", held.restored);
        assert_eq!(held.reply_line().as_deref(), Some(NOT_CHANGED));
        // the folder's status is as the turn found it, so its save holds nothing of the page
        let now = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        assert!(
            super::super::git_status_delta_paths(&start, &now).is_empty(),
            "{now:?}"
        );
    }

    #[test]
    fn restoring_held_rows_respects_a_full_record() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let (maker, this) = (Uuid::new_v4(), Uuid::new_v4());
        let pages: Vec<_> = (1..=MAX_RECORDED)
            .map(|i| {
                let folder = format!("sites/page-{i}");
                std::fs::create_dir_all(ws.join(&folder)).unwrap();
                page(&folder, "Page", Some(&maker), &PAGE_SERVER)
            })
            .collect();
        take_the_controllers_pages(ws, &leased_with(pages.clone()));
        let held = HeldPages::of_turn_when(true, ws, Some(&this), &[], None);
        // The CLI opened a new page in this chat, dropping the oldest row.
        std::fs::create_dir_all(ws.join("sites/new")).unwrap();
        let mut opened = pages.clone();
        opened.pop();
        opened.insert(0, page("sites/new", "New", Some(&this), &PAGE_SERVER));
        write_record(ws, opened.clone());
        held.keep_rows(ws);
        assert_eq!(read_record(ws).unwrap()["pages"], json!(opened));
        assert!(held.holds("sites/page-200/index.html"));

        // A missing held row can still replace an anonymous page. A changed held row
        // whose chat was erased is restored in place, not mistaken for an anonymous one.
        let mut altered = pages.clone();
        altered[0] = page("sites/new", "New", None, &PAGE_SERVER);
        altered
            .last_mut()
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove("conversationId");
        write_record(ws, altered);
        held.keep_rows(ws);
        assert_eq!(read_record(ws).unwrap()["pages"], json!(pages));
    }

    /// A turn's card writes the space's record again without a page whose folder was gone at that
    /// moment (the turn had moved it), and a turn can write the record itself: each held page's
    /// entry goes back as the turn began, so the next turn still holds that page and its own chat
    /// still reads it as its own.
    #[tokio::test]
    async fn a_held_pages_entry_goes_back_into_the_record() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], Some(&start));

        // the turn moves the other chat's page to a folder of its own and opens its card there:
        // the record keeps only folders that exist at that moment
        std::fs::rename(
            ws.join("sites/framework-laptops"),
            ws.join("sites/framework-13-vs-16"),
        )
        .unwrap();
        write_record(
            ws,
            vec![
                page(
                    "sites/framework-13-vs-16",
                    "13 vs 16",
                    Some(&this),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/framework-13-16",
                    "Framework Laptop 13 vs 16",
                    Some(&this),
                    &PAGE_SERVER,
                ),
            ],
        );
        let command = "mv sites/framework-laptops sites/framework-13-vs-16";
        held.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(ws, &[command_step(command)]),
        )
        .await;

        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/data.json")).unwrap(),
            THEIRS
        );
        assert!(space_pages_lines(ws, Some(&other), &[]).contains(
            "\"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in this chat."
        ));
        assert!(
            space_pages_lines(ws, Some(&this), &[]).contains(
                "\"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in another chat, read-only here."
            )
        );
        // a turn that wrote the record to claim the page: the entry goes back too
        write_record(
            ws,
            vec![page(
                "sites/framework-laptops",
                "Mine now",
                Some(&this),
                &PAGE_SERVER,
            )],
        );
        held.put_back(ws, Some(&start), TurnSteps::default()).await;
        assert!(space_pages_lines(ws, Some(&other), &[]).contains(
            "\"Framework Laptop 12, 13 and 16\", in `sites/framework-laptops/`: made in this chat."
        ));
    }

    /// A command of a run that its event says ran in `cwd`.
    fn command_step_in(cwd: &Path, command: &str) -> JsonValue {
        let mut step = command_step(command);
        step["item"]["cwd"] = json!(cwd);
        step
    }

    /// The folder a command ran in as a run's events give it: a path of the workspace, `.` for
    /// the workspace itself, and null for a folder outside it, where a name alone leads nowhere.
    #[test]
    fn a_commands_folder_is_read_as_the_runs_events_give_it() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let ran_in = |cwd: JsonValue, command: &str| {
            let mut step = command_step(command);
            step["item"]["cwd"] = cwd;
            step
        };
        let page = "sites/porto";
        assert!(reaches(
            ws,
            ran_in(json!("sites/porto"), "rm data.json"),
            page
        ));
        assert!(reaches(ws, ran_in(json!("sites"), "rm -rf porto"), page));
        assert!(reaches(ws, ran_in(json!("."), "rm -rf sites/porto"), page));
        assert!(!reaches(ws, ran_in(json!("."), "rm -rf porto"), page));
        assert!(!reaches(ws, ran_in(json!("sites"), "rm -rf braga"), page));
        // outside the workspace: a path of its own leads nowhere, and one that spells the
        // page's folder out still counts
        assert!(!reaches(ws, ran_in(JsonValue::Null, "rm -rf porto"), page));
        assert!(reaches(
            ws,
            ran_in(JsonValue::Null, "rm -rf space/sites/porto/data.json"),
            page
        ));
        let abs = format!("rm -rf {}/sites/porto", ws.display());
        assert!(reaches(ws, ran_in(JsonValue::Null, &abs), page));
    }

    /// A command of a run with its own words, run with no shell.
    fn exec_step(argv: &[&str]) -> JsonValue {
        json!({"type": "item.completed", "item": {
            "id": "command", "type": "command_execution", "command": argv.join(" "),
            "command_argv": argv, "status": "completed",
        }})
    }

    /// Whether a run of the one `step` reached the page in `folder`.
    fn reaches(ws: &Path, step: JsonValue, folder: &str) -> bool {
        TurnSteps::of_events(ws, &[step]).reached(&format!("{folder}/data.json"), folder)
    }

    /// The steps a run's events carry: the paths its edit steps named, as workspace paths, and
    /// where its commands that may write pointed. A read-only command reaches nothing the turn
    /// changed. A command reaches a page by a path in its folder, never by a longer name that
    /// starts the same, and an edit step's path that the workspace's own spelling doesn't hold
    /// still reaches the folder it spells out.
    #[test]
    fn a_turns_steps_reach_what_they_name() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let steps = TurnSteps::of_events(
            ws,
            &[
                edit_step(&ws.join("sites/porto/data.json").display().to_string()),
                edit_step("./sites/seville/index.html"),
                command_step("cat sites/lisbon/data.json"),
                command_step("cat docs/readme.md"),
                command_step("rg -n price sites/faro"),
                json!({"type": "item.started", "item": {
                    "id": "c2", "type": "command_execution",
                    "command": "printf x > sites/madrid-2/data.json",
                    "command_argv": ["bash", "-lc", "printf x > sites/madrid-2/data.json"],
                }}),
                command_step("cd sites && rm -rf braga"),
            ],
        );
        assert!(steps.reached("sites/porto/data.json", "sites/porto"));
        assert!(!steps.reached("sites/porto/app.js", "sites/porto"));
        assert!(steps.reached("sites/seville/index.html", "sites/seville"));
        assert!(!steps.reached("sites/lisbon/data.json", "sites/lisbon"));
        assert!(!steps.reached("sites/faro/data.json", "sites/faro"));
        assert!(steps.reached("sites/madrid-2/data.json", "sites/madrid-2"));
        assert!(!steps.reached("sites/madrid/data.json", "sites/madrid"));
        assert!(steps.reached("sites/braga/index.html", "sites/braga"));
        assert!(TurnSteps::unknown().reached("sites/any/file", "sites/any"));
        // the page as a whole: an edit step named a path in it, which a command never does
        assert!(steps.edited_in("sites/porto"));
        assert!(steps.edited_in("sites/seville"));
        assert!(!steps.edited_in("sites/braga"));
        assert!(!steps.edited_in("sites/lisbon"));
        assert!(!TurnSteps::unknown().edited_in("sites/porto"));
        // a path in no page: the one an edit step named, one a command named, one in a folder a
        // command ran in, and never one a command only read
        assert!(steps.reached_path("sites/porto/data.json"));
        assert!(steps.reached_path("sites/madrid-2/data.json"));
        assert!(steps.reached_path("sites/braga/index.html"));
        assert!(steps.reached_path("sites/new-in-the-folder-it-ran-in.txt"));
        assert!(!steps.reached_path("docs/readme.md"));
        assert!(!steps.reached_path("notes.md"));
        assert!(TurnSteps::unknown().reached_path("notes.md"));

        let elsewhere = TurnSteps::of_events(
            ws,
            &[
                edit_step("/elsewhere/sites/porto/data.json"),
                edit_step("/elsewhere/trip/data.json"),
            ],
        );
        assert!(elsewhere.reached("sites/porto/app.js", "sites/porto"));
        assert!(elsewhere.reached("trip/app.js", "trip"));
        assert!(!elsewhere.reached("sites/porto-2/app.js", "sites/porto-2"));
        // a folder of one part is spelled out only by a path in it
        assert!(!elsewhere.reached("data.json/app.js", "data.json"));
        assert!(elsewhere.reached_path("sites/porto/data.json"));
        assert!(!elsewhere.reached_path("sites/porto/app.js"));
        assert_eq!(
            parts_after_run("/elsewhere/sites/porto/x", "sites/porto"),
            Some(1)
        );
        assert_eq!(parts_after_run("./sites/porto/", "sites/porto"), Some(0));
        assert_eq!(parts_after_run("sites/porto-2/x", "sites/porto"), None);
        assert_eq!(parts_after_run("transporto/x", "porto"), None);
    }

    /// A command reaches the page it refers to as a shell would read it: a path in the page's
    /// folder, read against the folder the command is in (`cd`, the folder its event names), a
    /// folder that holds the page, a pattern that starts in one, and a path written in a script,
    /// a heredoc or a shell's own script. A path to another folder, or out of the workspace,
    /// reaches nothing of the page.
    #[test]
    fn a_command_reaches_the_paths_it_refers_to() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let page = "sites/porto";
        for command in [
            "rm -rf sites/porto/data.json",
            "rm -rf ./sites/porto/",
            "printf '{}' > sites/porto/data.json",
            "printf '{}' >> 'sites/porto/data.json'",
            "uw build &> sites/porto/build.log",
            "rm -rf \"sites/porto\"/data.json",
            "node build.js --out=sites/porto/data.json",
            "OUT=sites/porto node build.js",
            // the folder the command is in
            "cd sites && rm -rf porto",
            "cd sites/porto && npm run build",
            "cd sites; cd porto; rm data.json",
            "cd sites/braga && rm -rf ../porto/data.json",
            "pushd sites/porto >/dev/null && rm data.json",
            "{ cd sites/porto; rm data.json; }",
            "if cd sites/porto; then rm data.json; fi",
            // a folder that holds the page, and a pattern that starts in one
            "rm -rf sites",
            "mv sites old-sites",
            "sed -i s/12/13/ sites/*/data.json",
            "cd sites && rm -rf *",
            // a path written in a script, in a heredoc, in a shell's own script
            "python3 -c \"import json; json.dump({}, open('sites/porto/data.json', 'w'))\"",
            "python3 - <<'PY'\nopen('sites/porto/data.json', 'w').write('{}')\nPY",
            "cat > sites/porto/data.json <<EOF\n{\"title\": \"Lisbon\"}\nEOF",
            "bash -c 'cd sites/porto && rm data.json'",
            "sudo sh -c \"rm -rf sites/porto\"",
            // from a folder that can't be read, a path that still spells the folder out
            "cd \"$WORK\" && rm -rf sites/porto/data.json",
            "rm -rf \"$PWD/sites/porto\"",
            "rm -rf /elsewhere/sites/porto/data.json",
        ] {
            assert!(reaches(ws, command_step(command), page), "{command}");
        }
        // an absolute path of the workspace, as given and with its links followed
        let real = std::fs::canonicalize(ws).unwrap();
        for dir in [ws, real.as_path()] {
            let command = format!("rm -f {}/sites/porto/data.json", dir.display());
            assert!(reaches(ws, command_step(&command), page), "{command}");
            // the folder the event says the command ran in
            assert!(reaches(
                ws,
                command_step_in(&dir.join("sites/porto"), "rm data.json"),
                page
            ));
            assert!(reaches(
                ws,
                command_step_in(&dir.join("sites"), "rm -rf porto"),
                page
            ));
            assert!(!reaches(
                ws,
                command_step_in(&dir.join("sites"), "rm -rf braga"),
                page
            ));
        }
        // the folder the event names through a link to the workspace
        std::fs::create_dir_all(ws.join("sites/porto")).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let link = elsewhere.path().join("space");
        std::os::unix::fs::symlink(ws, &link).unwrap();
        assert!(reaches(
            ws,
            command_step_in(&link.join("sites/porto"), "rm data.json"),
            page
        ));
        // a command with its own words, run with no shell
        assert!(reaches(ws, exec_step(&["rm", "-rf", "sites/porto"]), page));
        assert!(reaches(
            ws,
            exec_step(&["env", "bash", "-lc", "cd sites/porto && rm data.json"]),
            page
        ));
        assert!(!reaches(ws, exec_step(&["rm", "-rf", "sites/braga"]), page));

        for command in [
            "rm -rf sites/porto-2",
            "rm -rf sites/braga",
            "cd sites && rm -rf braga",
            "cd sites && cd braga && rm data.json",
            "cd sites/porto/.. && rm -rf braga",
            // out of the workspace, or from a folder outside it
            "rm -rf ../sites/porto",
            "cd /tmp && rm -rf porto",
            "cd \"$WORK\" && rm -rf porto",
            // a file of that name somewhere else
            "mkdir -p sites/porto-notes && touch porto",
            "printf x > notes/porto",
        ] {
            assert!(!reaches(ws, command_step(command), page), "{command}");
        }
        // a page in a folder at the top of the workspace
        assert!(reaches(ws, command_step("rm -rf trip"), "trip"));
        assert!(reaches(ws, command_step("uw validate ./trip/"), "trip"));
        assert!(reaches(
            ws,
            command_step("python3 -c \"open('trip/data.json', 'w')\""),
            "trip"
        ));
        assert!(!reaches(ws, command_step("rm -rf trips"), "trip"));
        assert!(!reaches(
            ws,
            command_step("rm -rf /elsewhere/trip/data.json"),
            "trip"
        ));
    }

    /// A word a command only says is no path. A search for "porto travel guide" named the page in
    /// `sites/porto` when a folder's name anywhere in a command counted: what that page's own
    /// server saved while the turn ran went back, and the line about the page took the place of
    /// the turn's reply. Nor is an address a path, or a word in a sentence, a commit's message, a
    /// script or a heredoc.
    #[test]
    fn a_word_a_command_only_says_is_no_path() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let said = |command: &str, folder: &str| {
            // a command that may write, so one that is read
            let argv: Vec<String> = ["bash", "-lc", command].map(str::to_string).to_vec();
            assert!(
                !super::super::known_safe_command::is_known_safe_command(&argv),
                "{command}"
            );
            assert!(!reaches(ws, command_step(command), folder), "{command}");
        };
        for command in [
            "instafy search \"porto travel guide\"",
            "instafy search porto",
            "instafy search 'porto' --limit 3",
            "curl -s \"https://example.com/search?q=porto\" -o found.json",
            "curl -s https://example.com/sites/porto/index.html -o found.html",
            "curl -s \"https://example.com/sites/porto/ and the rest\" -o found.html",
            "uw note \"the porto page reads well\"",
            "git commit -m \"porto: a new introduction\"",
            "python3 -c \"print('porto')\" > notes.txt",
            "uw note <<EOF\nporto\nsites and porto\nEOF",
        ] {
            said(command, "sites/porto");
        }
        // a page in a folder at the top of the workspace is one word, and a sentence with that
        // word in it still names no path
        for command in [
            "uw search \"a trip to Lisbon\"",
            "uw search \"trip ideas\" --save notes/found.md",
            "curl -s \"https://example.com/trip/\" -o found.html",
            "git commit -m \"trip\nplans\"",
        ] {
            said(command, "trip");
        }
    }

    /// The whole path: while a turn that only searches runs, the other chat's page's own server
    /// saves a viewer's click and a new record. The search says the page's name and reaches
    /// nothing of it, so both stay, nothing is put back, and the turn's reply is its own.
    #[tokio::test]
    async fn a_search_that_says_a_pages_name_puts_nothing_of_the_page_back() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], Some(&start));

        let click = "[{\"ref\":\"laptop:12\",\"price\":\"999\"}]\n";
        let records = ws.join("sites/framework-laptops/data/records");
        std::fs::write(records.join("read_offer.json"), click).unwrap();
        std::fs::write(records.join("read_review.json"), "[]\n").unwrap();
        let steps = TurnSteps::of_events(
            ws,
            &[
                command_step("instafy search \"framework-laptops weight\""),
                command_step(
                    "curl -s \"https://example.com/search?q=framework-laptops\" -o found.json",
                ),
            ],
        );
        held.put_back(ws, Some(&start), steps).await;

        assert_eq!(
            std::fs::read_to_string(records.join("read_offer.json")).unwrap(),
            click
        );
        assert_eq!(
            std::fs::read_to_string(records.join("read_review.json")).unwrap(),
            "[]\n"
        );
        assert!(held.changed.is_empty() && held.restored.is_empty());
        assert!(!held.changed_a_page());
        assert_eq!(held.reply_line(), None);
        assert_eq!(held.artifact(), None);
        let mut reply = "Here is what I found.".to_string();
        held.reply(&mut reply, &[]);
        assert_eq!(reply, "Here is what I found.");
    }

    const NOT_PUT_BACK: &str = "I changed “Framework Laptop 12, 13 and 16” and couldn't put it back as it was: it was made in another chat, and that change is not saved.";
    const NOT_CHECKED: &str = "I may have changed “Framework Laptop 12, 13 and 16” and couldn't check it or put it back: it was made in another chat.";

    /// A change that could not go back is said in the reply, never only logged. Here the other
    /// chat's file was not saved when the turn began and was too large for the turn to keep, so
    /// its bytes can't go back: the page is left changed and not saved. The line says so under
    /// the model's reply, never in its place (the change can be seen), and the turn has its
    /// result, so its reply never ends "Nothing was changed.". With a saved file of the page
    /// changed too, that one goes back and the line still says the page is not as it was.
    #[tokio::test]
    async fn a_change_that_could_not_go_back_is_said_in_the_reply() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let export = ws.join("sites/framework-laptops/export.bin");
        std::fs::write(&export, vec![b'a'; MAX_KEPT_FILE_BYTES as usize + 1]).unwrap();
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], Some(&start));

        std::fs::write(&export, "mine\n").unwrap();
        held.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(
                ws,
                &[command_step(
                    "printf 'mine\\n' > sites/framework-laptops/export.bin",
                )],
            ),
        )
        .await;
        assert_eq!(std::fs::read_to_string(&export).unwrap(), "mine\n");
        assert!(held.restored.is_empty(), "{:?}", held.restored);
        assert_eq!(
            held.left().collect::<Vec<_>>(),
            ["sites/framework-laptops/export.bin"]
        );
        assert_eq!(held.reply_line().as_deref(), Some(NOT_PUT_BACK));
        assert!(held.changed_a_page());
        let mut reply = "I rewrote the export.".to_string();
        held.reply(&mut reply, &[]);
        assert_eq!(reply, format!("I rewrote the export.\n\n{NOT_PUT_BACK}"));

        // a second run of the turn changes a saved file of the page too: that one goes back
        std::fs::write(ws.join("sites/framework-laptops/data.json"), "{}").unwrap();
        held.put_back(
            ws,
            Some(&start),
            TurnSteps::of_events(ws, &[edit_step("sites/framework-laptops/data.json")]),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/data.json")).unwrap(),
            THEIRS
        );
        assert_eq!(std::fs::read_to_string(&export).unwrap(), "mine\n");
        assert_eq!(
            held.restored,
            BTreeSet::from(["sites/framework-laptops/data.json".to_string()])
        );
        assert_eq!(held.reply_line().as_deref(), Some(NOT_PUT_BACK));
        let mut reply = "I rewrote the export and the data.".to_string();
        held.reply(
            &mut reply,
            &[returned_file("sites/framework-13-16/index.html", None)],
        );
        assert_eq!(
            reply,
            format!("I rewrote the export and the data.\n\n{NOT_PUT_BACK}")
        );
        let artifact = held.artifact().unwrap();
        assert_eq!(artifact["kind"], "write-scope/read-only-blocked");
        assert_eq!(
            artifact["metadata"]["changedPaths"],
            json!([
                "sites/framework-laptops/data.json",
                "sites/framework-laptops/export.bin"
            ])
        );
        assert_eq!(
            artifact["metadata"]["restoredPaths"],
            json!(["sites/framework-laptops/data.json"])
        );
    }

    /// When the folder's status could not be read, nothing says what a turn changed in another
    /// chat's page and nothing can put it back. A page an edit step of the turn named a path in
    /// is then said in the reply as one it may have changed. A turn whose edit steps named only
    /// its own page says nothing, and neither does a command that pointed at the page: it may
    /// only have read it.
    #[tokio::test]
    async fn a_page_nothing_could_check_is_said_in_the_reply() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], None);

        held.put_back(
            ws,
            None,
            TurnSteps::of_events(
                ws,
                &[
                    edit_step("sites/framework-13-16/data.json"),
                    command_step("instafy search \"framework-laptops weight\""),
                    command_step("python3 tools/summarize.py sites/framework-laptops/data.json"),
                ],
            ),
        )
        .await;
        assert!(!held.changed_a_page());
        assert_eq!(held.reply_line(), None);
        assert_eq!(held.artifact(), None);

        std::fs::write(ws.join("sites/framework-laptops/data.json"), "{}").unwrap();
        held.put_back(
            ws,
            None,
            TurnSteps::of_events(ws, &[edit_step("sites/framework-laptops/data.json")]),
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/data.json")).unwrap(),
            "{}"
        );
        assert!(held.changed_a_page());
        assert_eq!(held.reply_line().as_deref(), Some(NOT_CHECKED));
        let mut reply = "I added each one's weight.".to_string();
        held.reply(&mut reply, &[]);
        assert_eq!(
            reply,
            format!("I added each one's weight.\n\n{NOT_CHECKED}")
        );
        let artifact = held.artifact().unwrap();
        assert_eq!(
            artifact["metadata"]["uncheckedPaths"],
            json!(["sites/framework-laptops/"])
        );
        // a reading of the folder's status says what changed since: nothing is unknown then
        let now = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        held.put_back(ws, Some(&now), TurnSteps::default()).await;
        assert_eq!(held.reply_line(), None);
    }

    /// Each line names every page it is about, once, and a page is in one line only: the one
    /// that says the most about it. A page with no title is "a page".
    #[tokio::test]
    async fn the_lines_name_each_page_once_by_what_became_of_its_change() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        for folder in ["sites/porto", "sites/lisbon", "sites/faro", "sites/braga"] {
            std::fs::create_dir_all(ws.join(folder)).unwrap();
        }
        write_record(
            ws,
            vec![
                page("sites/porto", "Porto", Some(&other), &PAGE_SERVER),
                page("sites/lisbon", "Lisbon", Some(&other), &PAGE_SERVER),
                page("sites/faro", "", Some(&other), &PAGE_SERVER),
                page("sites/braga", "Braga", Some(&other), &PAGE_SERVER),
            ],
        );
        // nothing could check: every held page an edit step named a path in. A run that kept
        // no record of its steps names none.
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], None);
        held.put_back(ws, None, TurnSteps::unknown()).await;
        assert_eq!(held.reply_line(), None);
        held.put_back(
            ws,
            None,
            TurnSteps::of_events(
                ws,
                &[
                    edit_step("sites/porto/data.json"),
                    edit_step("sites/lisbon/data.json"),
                    edit_step("sites/faro/index.html"),
                    edit_step(&ws.join("sites/braga/data.json").display().to_string()),
                ],
            ),
        )
        .await;
        assert_eq!(
            held.reply_line().as_deref(),
            Some(
                "I may have changed “Porto”, “Lisbon”, a page and “Braga” and couldn't check them or put them back: each was made in another chat."
            )
        );
        // two pages with a change that did not go back (one of them in part), one nothing could
        // check, and one that is as it was
        let mut held = HeldPages::of_turn(ws, Some(&this), &[], None);
        let paths = |paths: &[&str]| -> BTreeSet<String> {
            paths.iter().map(|path| path.to_string()).collect()
        };
        held.changed = paths(&[
            "sites/porto/data.json",
            "sites/porto/app.js",
            "sites/lisbon/data.json",
            "sites/braga/data.json",
        ]);
        held.restored = paths(&["sites/porto/app.js", "sites/braga/data.json"]);
        held.unchecked = paths(&["sites/faro", "sites/porto"]);
        let lines = [
            "I changed “Lisbon” and “Porto” and couldn't put them back as they were: each was made in another chat, and those changes are not saved.",
            "I may have changed a page and couldn't check it or put it back: it was made in another chat.",
            "I didn't change “Braga”: it was made in another chat.",
        ];
        assert_eq!(held.reply_line(), Some(lines.join(" ")));
        let mut reply = "Done.".to_string();
        held.reply(&mut reply, &[]);
        assert_eq!(reply, format!("Done.\n\n{}", lines.join("\n\n")));
    }

    /// The runtime's line goes under the turn's reply, never in its place, so what the turn found
    /// stays. When the turn's change to another chat's page was all it changed, the line also says
    /// that no page was made here, or, in a chat whose own page is in view above it, that nothing
    /// else changed: the words above may tell of a change no one can see. A reply that says
    /// nothing gets the line alone.
    #[test]
    fn the_line_goes_under_the_reply_and_says_when_no_page_was_made() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(workspace.path().join("sites/framework-laptops")).unwrap();
        write_record(
            workspace.path(),
            vec![page(
                "sites/framework-laptops",
                "Framework Laptop 12, 13 and 16",
                Some(&other),
                &PAGE_SERVER,
            )],
        );
        let mut held = HeldPages::of_turn(workspace.path(), Some(&this), &[], None);
        let mut files = vec![returned_file(
            "sites/framework-laptops/data.json",
            Some("{}\n"),
        )];
        held.leave_out_returned(workspace.path(), &mut files);
        let found = "The Laptop 12 weighs 1.3 kg and the Laptop 16 2.1 kg.";
        let mut reply = found.to_string();
        held.reply(&mut reply, &files);
        assert_eq!(reply, format!("{found}\n\n{NO_PAGE_MADE}"));
        let mut reply = "I made a page of my own.".to_string();
        held.reply(
            &mut reply,
            &[returned_file("sites/framework-13-16/index.html", None)],
        );
        assert_eq!(reply, format!("I made a page of my own.\n\n{NOT_CHANGED}"));
        // a reply that says nothing to the person, as a Claude Code turn's note starts: the line
        // alone, as before
        for nothing in [
            "",
            "NO_RESPONSE",
            super::super::DEFAULT_CODEX_OUTCOME_SUMMARY,
        ] {
            let mut reply = nothing.to_string();
            held.reply(&mut reply, &files);
            assert_eq!(reply, NOT_CHANGED, "{nothing:?}");
        }
        // nothing held back: the reply is the model's
        let quiet = HeldPages::of_turn(workspace.path(), Some(&other), &[], None);
        let mut reply = "I added each one's weight.".to_string();
        quiet.reply(&mut reply, &[]);
        assert_eq!(reply, "I added each one's weight.");

        // In a chat with a page of its own, that page's card is in view above the reply: "no page
        // was made here" would read as untrue there, and the line says nothing else changed.
        std::fs::create_dir_all(workspace.path().join("sites/framework-13-16")).unwrap();
        write_record(
            workspace.path(),
            vec![
                page(
                    "sites/framework-laptops",
                    "Framework Laptop 12, 13 and 16",
                    Some(&other),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/framework-13-16",
                    "Framework Laptop 13 vs 16",
                    Some(&this),
                    &PAGE_SERVER,
                ),
            ],
        );
        let mut held = HeldPages::of_turn(workspace.path(), Some(&this), &[], None);
        let mut files = vec![returned_file(
            "sites/framework-laptops/data.json",
            Some("{}\n"),
        )];
        held.leave_out_returned(workspace.path(), &mut files);
        let claimed = "I put the weights on the comparison.";
        let mut reply = claimed.to_string();
        held.reply(&mut reply, &files);
        assert_eq!(reply, format!("{claimed}\n\n{NOTHING_ELSE}"));
        // with a change of its own, the line names only the page it didn't change, as before
        let mut reply = claimed.to_string();
        held.reply(
            &mut reply,
            &[returned_file("sites/framework-13-16/data.json", None)],
        );
        assert_eq!(reply, format!("{claimed}\n\n{NOT_CHANGED}"));
    }

    const NO_PAGE_MADE: &str = "I didn't change “Framework Laptop 12, 13 and 16”: it was made in another chat, and no page was made here.";

    /// The line under the reply of a chat whose own page is in view above it, when the turn's
    /// change to another chat's page was all it changed.
    const NOTHING_ELSE: &str = "I didn't change “Framework Laptop 12, 13 and 16”: it was made in another chat, and nothing else changed.";

    /// What Codex's page hook reads: a hook's input as Codex writes it on stdin, for the step of
    /// `call` (the same before a command and as it ends).
    fn hook_input(event: &str, tool: &str, command: &str, cwd: &Path, call: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "session_id": "thread", "turn_id": "turn", "transcript_path": null,
            "cwd": cwd.display().to_string(), "hook_event_name": event, "model": "gpt-5.5",
            "permission_mode": "bypassPermissions", "tool_name": tool,
            "tool_input": { "command": command }, "tool_use_id": call,
        }))
        .unwrap()
    }

    /// Where this chat's page is, as a step held at the other chat's page ends: in a chat that made
    /// `sites/framework-13-16`.
    const OWN_PAGE: &str = "This chat's page is “Framework Laptop 13 vs 16”, in `sites/framework-13-16/`; a new page goes in its own folder";

    /// Where this chat's page goes, in a chat that has made none.
    const NO_OWN_PAGE: &str =
        "This chat's page goes in its own folder, made as `instafy-interactive-artifacts` says";

    /// What the model reads of a patch the hook refused, after Codex's own "Command blocked by
    /// PreToolUse hook: ", with where this chat's page is or goes.
    fn refused_patch(own: &str) -> String {
        format!(
            "“Framework Laptop 12, 13 and 16” is another chat's page, read-only here: nothing was written. {own}"
        )
    }

    /// What the model reads of a command whose change to the other chat's page went back as it
    /// ended.
    fn command_put_back(own: &str) -> String {
        format!(
            "“Framework Laptop 12, 13 and 16” is another chat's page, read-only here: what this command changed there is back as it was. {own}."
        )
    }

    /// Whether the folder reads letter cases as one, as a Mac's does by default.
    fn reads_letter_cases_as_one(ws: &Path) -> bool {
        ws.join("SITES").is_dir()
    }

    /// The turn's hold for a chat of `ws`, as the turn begins: the folder's status then, the
    /// pages it holds, and the hold's file the hooks read.
    async fn hold_for(
        ws: &Path,
        chat: &Uuid,
    ) -> (
        HashMap<String, GitStatusEntry>,
        HeldPages,
        std::path::PathBuf,
    ) {
        let start = super::super::collect_git_status_porcelain(ws)
            .await
            .unwrap();
        let mut held = HeldPages::of_turn(ws, Some(chat), &[], Some(&start));
        let hold = held.hold_steps(ws, Some(&start)).expect("the turn's hold");
        (start, held, hold)
    }

    /// What the patch hook answers for `patch`, run from `cwd`, by Codex's patch tool.
    async fn patch_answer(hold: &Path, patch: &str, cwd: &Path) -> Option<String> {
        page_hold::answer(
            hold,
            &hook_input("PreToolUse", "apply_patch", patch, cwd, "call"),
        )
        .await
    }

    /// A patch that would change another chat's page is refused at its step, whole, before it
    /// writes anything: by Codex's patch tool, by a path from the workspace or an absolute one, by a
    /// file it moves there, and by a command that is a patch Codex applies itself. A patch of this
    /// chat's own page, or of no page, and any other command, pass. The refusal names this chat's
    /// own page, where a change it asks for goes. The turn's end has nothing to put back and no
    /// line to add, and its record names what was refused.
    #[tokio::test]
    async fn a_patch_in_another_chats_page_is_refused_at_its_step() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let (start, mut held, hold) = hold_for(ws, &this).await;
        let answer = |tool: &'static str, command: String, cwd: std::path::PathBuf| {
            let hold = hold.clone();
            async move {
                page_hold::answer(
                    &hold,
                    &hook_input("PreToolUse", tool, &command, &cwd, "call"),
                )
                .await
            }
        };
        let theirs = ws.join("sites/framework-laptops/data.json");
        let refused = [
            // the other chat's data, beside this chat's own page: the whole patch
            (
                "apply_patch",
                "*** Begin Patch\n*** Update File: sites/framework-laptops/data.json\n@@\n-{\"items\":[\"Laptop 12\",\"Laptop 13\",\"Laptop 16\"]}\n+{\"items\":[]}\n*** Add File: sites/framework-13-16/notes.md\n+mine\n*** End Patch\n".to_string(),
                ws.to_path_buf(),
            ),
            // by its absolute path
            (
                "apply_patch",
                format!(
                    "*** Begin Patch\n*** Delete File: {}\n*** End Patch\n",
                    theirs.display()
                ),
                ws.to_path_buf(),
            ),
            // a file of this chat's page moved into it
            (
                "apply_patch",
                "*** Begin Patch\n*** Update File: sites/framework-13-16/data.json\n*** Move to: sites/framework-laptops/data.json\n@@\n-{}\n+{\"from\":\"memory\"}\n*** End Patch\n".to_string(),
                ws.to_path_buf(),
            ),
            // a command that is a patch, from the folder above the page
            (
                "Bash",
                "cd sites && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: framework-laptops/weights.json\n+{}\n*** End Patch\nEOF\n".to_string(),
                ws.to_path_buf(),
            ),
            // from inside this chat's page's folder
            (
                "apply_patch",
                "*** Begin Patch\n*** Add File: ../framework-laptops/prices.json\n+{}\n*** End Patch\n".to_string(),
                ws.join("sites/framework-13-16"),
            ),
        ];
        for (tool, command, cwd) in refused {
            assert_eq!(
                answer(tool, command.clone(), cwd).await,
                Some(refused_patch(OWN_PAGE)),
                "{command}"
            );
        }
        for (tool, command) in [
            (
                "apply_patch",
                "*** Begin Patch\n*** Update File: sites/framework-13-16/data.json\n@@\n-{}\n+{\"from\":\"memory\"}\n*** End Patch\n",
            ),
            (
                "apply_patch",
                "*** Begin Patch\n*** Add File: notes/today.md\n+today\n*** End Patch\n",
            ),
            ("Bash", "printf x >> sites/framework-laptops/data.json"),
            ("Bash", "cat sites/framework-laptops/data.json"),
            // the page's own server's folder is the runtime's
            (
                "apply_patch",
                "*** Begin Patch\n*** Add File: sites/framework-laptops/.bind/state.json\n+{}\n*** End Patch\n",
            ),
        ] {
            assert_eq!(
                answer(tool, command.to_string(), ws.to_path_buf()).await,
                None,
                "{command}"
            );
        }
        // Nothing was written: the hook refused each patch before it ran.
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        // The turn's end: nothing to put back, and the reply is the turn's own.
        held.put_back(ws, Some(&start), TurnSteps::default()).await;
        assert!(!held.changed_a_page());
        assert!(held.held_a_step());
        let mut reply = "I made the comparison in its own folder.".to_string();
        held.reply(
            &mut reply,
            &[returned_file("sites/framework-13-16/data.json", None)],
        );
        assert_eq!(reply, "I made the comparison in its own folder.");
        let artifact = held.artifact().expect("the record of the refused steps");
        assert_eq!(artifact["kind"], "write-scope/read-only-blocked");
        assert_eq!(artifact["metadata"]["changedPaths"], json!([]));
        assert_eq!(
            artifact["metadata"]["heldAtStepPaths"],
            json!([
                "sites/framework-laptops/data.json",
                "sites/framework-laptops/prices.json",
                "sites/framework-laptops/weights.json",
            ])
        );
        // A hold that is gone lets every step be, and the turn's end puts back.
        drop(held);
        assert!(!hold.exists());
        assert_eq!(
            patch_answer(
                &hold,
                "*** Begin Patch\n*** Delete File: sites/framework-laptops/data.json\n*** End Patch\n",
                ws,
            )
            .await,
            None
        );
    }

    /// A patch's path is read where Codex writes it, and as the folder reads that: a `..` that
    /// leaves the workspace and comes back into it, as Codex reads a `..`, still names the other
    /// chat's page, and so does a path through a link into the page, or one in another letter case
    /// on a folder that reads letter cases as one, as a Mac's does. Each is refused at its step.
    /// The same spellings of this chat's own page pass.
    #[tokio::test]
    async fn a_patch_is_read_where_codex_writes_it_and_as_the_folder_reads_it() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        // links into each page, from a folder of no page
        std::fs::create_dir_all(ws.join("notes")).unwrap();
        std::os::unix::fs::symlink("../sites/framework-laptops", ws.join("notes/theirs")).unwrap();
        std::os::unix::fs::symlink("../sites/framework-13-16", ws.join("notes/mine")).unwrap();
        let (start, mut held, hold) = hold_for(ws, &this).await;
        let name = ws.file_name().unwrap().to_str().unwrap();
        let mut refused = vec![
            // out of the workspace and back into it
            format!(
                "*** Begin Patch\n*** Update File: ../{name}/sites/framework-laptops/data.json\n@@\n-{{\"items\":[\"Laptop 12\",\"Laptop 13\",\"Laptop 16\"]}}\n+{{\"items\":[]}}\n*** End Patch\n"
            ),
            format!(
                "*** Begin Patch\n*** Add File: {}/../{name}/sites/framework-laptops/added.json\n+{{}}\n*** End Patch\n",
                ws.display()
            ),
            // through a link into the page
            "*** Begin Patch\n*** Add File: notes/theirs/linked.json\n+{}\n*** End Patch\n"
                .to_string(),
        ];
        // in another letter case, where the folder reads it as the page's own
        if reads_letter_cases_as_one(ws) {
            refused.push(
                "*** Begin Patch\n*** Update File: sites/Framework-Laptops/data.json\n@@\n-{\"items\":[\"Laptop 12\",\"Laptop 13\",\"Laptop 16\"]}\n+{\"items\":[]}\n*** End Patch\n".to_string(),
            );
        }
        for patch in &refused {
            assert_eq!(
                patch_answer(&hold, patch, ws).await,
                Some(refused_patch(OWN_PAGE)),
                "{patch}"
            );
        }
        for patch in [
            "*** Begin Patch\n*** Add File: notes/mine/notes.md\n+mine\n*** End Patch\n"
                .to_string(),
            format!(
                "*** Begin Patch\n*** Add File: ../{name}/sites/framework-13-16/notes.md\n+mine\n*** End Patch\n"
            ),
        ] {
            assert_eq!(patch_answer(&hold, &patch, ws).await, None, "{patch}");
        }
        held.put_back(ws, Some(&start), TurnSteps::default()).await;
        let artifact = held.artifact().expect("the record of the refused steps");
        assert_eq!(
            artifact["metadata"]["heldAtStepPaths"],
            json!([
                "sites/framework-laptops/added.json",
                "sites/framework-laptops/data.json",
                "sites/framework-laptops/linked.json",
            ])
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("sites/framework-laptops/data.json")).unwrap(),
            THEIRS
        );
    }

    /// The words a step held at another chat's page ends with say where this chat's page is, or
    /// goes. A chat with a page of its own has it named, as the turn's list of the space's pages
    /// names it: a change it asks for goes there, and a new page in a folder of its own, never a
    /// second page made for a change. A chat that has made none is told its page goes in its own
    /// folder, made as the page skill makes it, whatever kind of page the other chat's is.
    #[tokio::test]
    async fn the_words_say_where_this_chats_page_is_or_goes() {
        let (this, other, fresh) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let patch = "*** Begin Patch\n*** Add File: sites/framework-laptops/news.json\n+{}\n*** End Patch\n";
        let (_, _held, hold) = hold_for(ws, &this).await;
        assert_eq!(
            patch_answer(&hold, patch, ws).await,
            Some(
                "“Framework Laptop 12, 13 and 16” is another chat's page, read-only here: nothing was written. This chat's page is “Framework Laptop 13 vs 16”, in `sites/framework-13-16/`; a new page goes in its own folder"
                    .to_string()
            )
        );
        let (_, _held, hold) = hold_for(ws, &fresh).await;
        assert_eq!(
            patch_answer(&hold, patch, ws).await,
            Some(
                "“Framework Laptop 12, 13 and 16” is another chat's page, read-only here: nothing was written. This chat's page goes in its own folder, made as `instafy-interactive-artifacts` says"
                    .to_string()
            )
        );
        assert_eq!(
            patch_answer(
                &hold,
                "*** Begin Patch\n*** Add File: sites/framework-13-16/news.json\n+{}\n*** End Patch\n",
                ws,
            )
            .await,
            Some(format!(
                "“Framework Laptop 13 vs 16” is another chat's page, read-only here: nothing was written. {NO_OWN_PAGE}"
            ))
        );
    }

    /// A command's step, as Codex's hooks see it: before it runs, then the folder as the command
    /// left it (`run`), then as it ends. Returns what the model reads in place of its output.
    async fn command_held(
        hold: &Path,
        command: &str,
        cwd: &Path,
        call: &str,
        run: impl FnOnce(),
    ) -> Option<String> {
        assert_eq!(
            page_hold::answer(hold, &hook_input("PreToolUse", "Bash", command, cwd, call)).await,
            None,
            "nothing before a command that is no patch: {command}"
        );
        run();
        page_hold::answer(hold, &hook_input("PostToolUse", "Bash", command, cwd, call)).await
    }

    /// What a command changed in another chat's page goes back as the command ends, and the model
    /// reads that in place of what the command printed: a file saved when the turn began, as the
    /// latest save holds it; one the command added goes; one not saved then, to its bytes then.
    /// What the same command wrote in this chat's own page stays. A command that only read the
    /// page, or reached no held page, has nothing to answer.
    #[tokio::test]
    async fn what_a_command_wrote_in_another_chats_page_goes_back_as_it_ends() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        // the other chat's notes, changed and not saved when this turn begins
        let notes = ws.join("sites/framework-laptops/notes.md");
        std::fs::write(&notes, "unsaved notes\n").unwrap();
        let (start, mut held, hold) = hold_for(ws, &this).await;
        let theirs = ws.join("sites/framework-laptops/data.json");
        let own = ws.join("sites/framework-13-16/data.json");
        let added = ws.join("sites/framework-laptops/weights.json");
        let put_back = command_put_back(OWN_PAGE);

        // a command that only reads the page, and one in this chat's own page
        assert_eq!(
            command_held(
                &hold,
                "cat sites/framework-laptops/data.json",
                ws,
                "read",
                || {}
            )
            .await,
            None
        );
        assert_eq!(
            command_held(
                &hold,
                "printf '{\"from\":\"memory\"}\\n' > data.json",
                &ws.join("sites/framework-13-16"),
                "mine",
                || std::fs::write(&own, "{\"from\":\"memory\"}\n").unwrap()
            )
            .await,
            None
        );
        assert_eq!(
            std::fs::read_to_string(&own).unwrap(),
            "{\"from\":\"memory\"}\n"
        );

        // a command that changes the other chat's data and notes, adds a file there, and writes
        // this chat's own page too
        let command = "printf '{}' > sites/framework-laptops/data.json && printf x >> sites/framework-laptops/notes.md && printf '{}' > sites/framework-laptops/weights.json && printf '{\"weights\":true}' > sites/framework-13-16/data.json";
        assert_eq!(
            command_held(&hold, command, ws, "write", || {
                std::fs::write(&theirs, "{}").unwrap();
                std::fs::write(&notes, "unsaved notes\nx").unwrap();
                std::fs::write(&added, "{}").unwrap();
                std::fs::write(&own, "{\"weights\":true}").unwrap();
            })
            .await,
            Some(put_back.clone())
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert_eq!(std::fs::read_to_string(&notes).unwrap(), "unsaved notes\n");
        assert!(!added.exists());
        assert_eq!(std::fs::read_to_string(&own).unwrap(), "{\"weights\":true}");
        // the same command run from the page's folder, by its own names
        assert_eq!(
            command_held(
                &hold,
                "printf '{}' > data.json",
                &ws.join("sites/framework-laptops"),
                "again",
                || std::fs::write(&theirs, "{}").unwrap()
            )
            .await,
            Some(put_back)
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);

        // The turn's end: nothing left to put back, no line under the reply, and its record names
        // what went back at each step.
        let steps = TurnSteps::of_events(ws, &[command_step(command)]);
        held.put_back(ws, Some(&start), steps).await;
        assert!(!held.changed_a_page());
        assert_eq!(held.reply_line(), None);
        let artifact = held.artifact().expect("the record of the steps put back");
        assert_eq!(
            artifact["metadata"]["heldAtStepPaths"],
            json!([
                "sites/framework-laptops/data.json",
                "sites/framework-laptops/notes.md",
                "sites/framework-laptops/weights.json",
            ])
        );
        assert_eq!(std::fs::read_to_string(&own).unwrap(), "{\"weights\":true}");
    }

    /// A file a command changed in another chat's page goes back with the bytes the latest save
    /// holds, read by a git that runs no filter the repository's settings name. A turn can write
    /// those settings, and plain git with the hooks and the file monitor off ran the planted filter
    /// to read the same file.
    #[tokio::test]
    async fn a_held_pages_file_goes_back_through_no_filter_of_the_repositorys() {
        use crate::git_env::test_support::{Planted, plain_instafy_git, write};
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let outside = tempfile::tempdir().unwrap();
        let planted = Planted::new(outside.path());
        let git_dir = ws.join(".instafy/.git");
        planted.define_in(&git_dir);
        write(&git_dir.join("info/attributes"), "* filter=planted\n");
        let before = plain_instafy_git(ws)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(["--literal-pathspecs", "cat-file", "--filters"])
            .arg("HEAD:sites/framework-laptops/data.json")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&before.stdout), THEIRS);
        assert!(
            planted.ran().contains(&"smudge".to_string()),
            "read as before, the planted filter runs: {:?}",
            planted.ran()
        );
        planted.forget();

        let (_start, _held, hold) = hold_for(ws, &this).await;
        let theirs = ws.join("sites/framework-laptops/data.json");
        assert_eq!(
            command_held(
                &hold,
                "printf '{}' > sites/framework-laptops/data.json",
                ws,
                "write",
                || std::fs::write(&theirs, "{}").unwrap()
            )
            .await,
            Some(command_put_back(OWN_PAGE))
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert_eq!(planted.ran(), Vec::<String>::new());
    }

    /// In a folder with a repository of its own, a file of another chat's page to which an attribute
    /// gives a filter stays as it is: neither the command's end nor the turn's end writes what the
    /// repository holds of it, which is not what the file held. A turn that names a filter itself
    /// keeps nothing by it: such a file is left as the command ends and goes back at the turn's end.
    #[tokio::test]
    async fn a_held_pages_file_with_a_filter_is_left_as_it_is() {
        use crate::git_env::test_support::{date, git, save_through_a_filter, write};
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        std::fs::rename(ws.join(".instafy/.git"), ws.join(".git")).unwrap();
        let (data, book) = (
            "sites/framework-laptops/data.json",
            "sites/framework-laptops/book.nb",
        );
        write(&ws.join(".gitattributes"), "*.nb filter=strip\n");
        git(ws, &["add", "--", ".gitattributes"]);
        save_through_a_filter(ws, book, "source\noutput 1\n");

        let (start, mut held, hold) = hold_for(ws, &this).await;
        let command = "python3 build.py sites/framework-laptops";
        let answer = command_held(&hold, command, ws, "build", || {
            date(&ws.join(book), 1_100_000_000);
            write(&ws.join(data), "{}");
        });
        let answer = answer.await.expect("the command changed the page");
        assert_ne!(answer, command_put_back(OWN_PAGE), "not all of it is back");
        let read = |path: &str| std::fs::read_to_string(ws.join(path)).unwrap();
        assert_eq!(read(data), THEIRS);
        assert_eq!(read(book), "source\noutput 1\n");

        command_held(&hold, command, ws, "again", || {
            write(&ws.join(".gitattributes"), "* filter=mine\n");
            write(&ws.join(data), "{}");
        })
        .await;
        assert_eq!(read(data), "{}", "left to the turn's end");
        let steps = TurnSteps::of_events(ws, &[command_step(command)]);
        held.put_back(ws, Some(&start), steps).await;
        assert_eq!(read(data), THEIRS);
        assert_eq!(read(book), "source\noutput 1\n");
        assert_eq!(held.left().collect::<Vec<_>>(), [book]);
    }

    /// What a command changed is what changed while it ran. A viewer's click the page's own server
    /// saved before it began is not its: a command that only checks the page, or reads it with a
    /// script, keeps its output and leaves the click, and nothing of it is written down as held at
    /// that step; a command that writes the page has its own change put back, and the click stays.
    /// A command whose start went unseen (that hook failed) has nothing said of it: nothing says
    /// what it changed, and the turn's end reads it as it always has, putting back what changed
    /// in a page a step of the turn reached.
    #[tokio::test]
    async fn a_command_answers_only_for_what_it_changed_while_it_ran() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let (start, mut held, hold) = hold_for(ws, &this).await;
        let theirs = ws.join("sites/framework-laptops/data.json");
        let click = ws.join("sites/framework-laptops/data/records/read_offer.json");
        // a viewer's click the page's server saves while the turn runs, before any command
        let clicked = "[{\"ref\":\"laptop:12\"}]\n";
        std::fs::write(&click, clicked).unwrap();
        for (command, call) in [
            ("instafy bind check sites/framework-laptops", "check"),
            (
                "python3 -c \"import json; print(json.load(open('sites/framework-laptops/data.json')))\"",
                "read",
            ),
        ] {
            assert_eq!(
                command_held(&hold, command, ws, call, || {}).await,
                None,
                "{command}"
            );
            assert_eq!(std::fs::read_to_string(&click).unwrap(), clicked);
        }
        assert_eq!(
            command_held(
                &hold,
                "printf '{}' > sites/framework-laptops/data.json",
                ws,
                "write",
                || std::fs::write(&theirs, "{}").unwrap()
            )
            .await,
            Some(command_put_back(OWN_PAGE))
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert_eq!(std::fs::read_to_string(&click).unwrap(), clicked);

        // a command whose start went unseen
        std::fs::write(&theirs, "{}").unwrap();
        assert_eq!(
            page_hold::answer(
                &hold,
                &hook_input(
                    "PostToolUse",
                    "Bash",
                    "printf '{}' > sites/framework-laptops/data.json",
                    ws,
                    "unseen",
                ),
            )
            .await,
            None
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), "{}");
        assert_eq!(std::fs::read_to_string(&click).unwrap(), clicked);

        // The turn's end puts back what changed in the page its commands reached, as it began:
        // the unseen command's change and, as always for a page a step reached, the click. Its
        // record names only what went back at a step.
        let steps = TurnSteps::of_events(
            ws,
            &[command_step(
                "printf '{}' > sites/framework-laptops/data.json",
            )],
        );
        held.put_back(ws, Some(&start), steps).await;
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert_eq!(std::fs::read_to_string(&click).unwrap(), "[]\n");
        assert_eq!(held.reply_line().as_deref(), Some(NOT_CHANGED));
        let artifact = held.artifact().expect("the record of the held write");
        assert_eq!(
            artifact["metadata"]["heldAtStepPaths"],
            json!(["sites/framework-laptops/data.json"])
        );
    }

    /// A turn that writes another chat's page from a script it wrote to a file first, rather than
    /// in a heredoc, has that write put back as the command that runs the script ends, with the
    /// same words, and at the turn's end when that hook failed.
    #[tokio::test]
    async fn a_write_from_a_script_file_goes_back_as_the_command_that_runs_it_ends() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let (start, mut held, hold) = hold_for(ws, &this).await;
        let theirs = ws.join("sites/framework-laptops/data.json");
        std::fs::create_dir_all(ws.join("tools")).unwrap();
        std::fs::write(
            ws.join("tools/fill.py"),
            "import json\njson.dump({}, open('sites/framework-laptops/data.json', 'w'))\n",
        )
        .unwrap();
        assert_eq!(
            command_held(&hold, "python3 tools/fill.py", ws, "script", || {
                std::fs::write(&theirs, "{}").unwrap()
            })
            .await,
            Some(command_put_back(OWN_PAGE))
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        // the hooks failed: the turn's end puts it back, and says so
        std::fs::write(&theirs, "{}").unwrap();
        let steps = TurnSteps::of_events(ws, &[command_step("python3 tools/fill.py")]);
        held.put_back(ws, Some(&start), steps).await;
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert_eq!(held.reply_line().as_deref(), Some(NOT_CHANGED));
    }

    /// The hooks write the files alone, never the space's repository: Codex kills a hook it stops,
    /// and a `git restore` killed while it held the repository's index would leave the index locked
    /// and every save after it failing. So what a command changed goes back even while the index
    /// is locked (a save in progress), and the index is as it was: a file saved when the turn began
    /// by its bytes in the latest save, a file the command added taken away.
    #[tokio::test]
    async fn a_commands_change_goes_back_without_the_spaces_index() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = space_with_two_pages(&this, &other);
        let ws = workspace.path();
        let (_start, _held, hold) = hold_for(ws, &this).await;
        let theirs = ws.join("sites/framework-laptops/data.json");
        let prices = ws.join("sites/framework-laptops/prices.json");
        let index = ws.join(".instafy/.git/index");
        let index_before = std::fs::read(&index).unwrap();
        let lock = ws.join(".instafy/.git/index.lock");
        std::fs::write(&lock, b"").unwrap();
        assert_eq!(
            command_held(
                &hold,
                "rm sites/framework-laptops/data.json && printf '{}' > sites/framework-laptops/prices.json",
                ws,
                "locked",
                || {
                    std::fs::remove_file(&theirs).unwrap();
                    std::fs::write(&prices, "{}").unwrap();
                }
            )
            .await,
            Some(command_put_back(OWN_PAGE))
        );
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), THEIRS);
        assert!(!prices.exists());
        assert_eq!(std::fs::read(&lock).unwrap(), b"");
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(std::fs::read(&index).unwrap(), index_before);
    }

    /// A command reaches the page a script file it runs names, as when the same script comes as a
    /// heredoc: run by an interpreter (`python3`, `node`, a shell) or by its own path, read as the
    /// text it is or as a shell's script. A script file it only copies, or one that names no page,
    /// reaches nothing; nor does a data file an interpreter is given after its script.
    #[test]
    fn a_command_reaches_what_a_script_file_it_runs_names() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let page = "sites/porto";
        std::fs::create_dir_all(ws.join("tools")).unwrap();
        for (file, text) in [
            (
                "tools/fill.py",
                "import json\njson.dump({}, open('sites/porto/data.json', 'w'))\n",
            ),
            (
                "tools/build.mjs",
                "import fs from 'node:fs';\nfs.writeFileSync('sites/porto/data.json', '{}');\n",
            ),
            ("tools/clear.sh", "cd sites/porto\nrm data.json\n"),
            ("tools/clear", "#!/usr/bin/env bash\nrm -rf sites/porto\n"),
            ("tools/elsewhere.py", "open('sites/braga/data.json', 'w')\n"),
            ("notes/data.json", "{\"from\": \"sites/porto/data.json\"}\n"),
        ] {
            std::fs::create_dir_all(ws.join(file).parent().unwrap()).unwrap();
            std::fs::write(ws.join(file), text).unwrap();
        }
        let absolute = format!("python3 {}", ws.join("tools/fill.py").display());
        for command in [
            "python3 tools/fill.py",
            "python3.12 -u tools/fill.py --out notes/x.json",
            "env node tools/build.mjs",
            "cd tools && node build.mjs",
            "bash tools/clear.sh",
            "sh -e tools/clear",
            "./tools/clear",
            "uv run python tools/fill.py",
            absolute.as_str(),
            "bash -lc 'python3 tools/fill.py'",
        ] {
            assert!(reaches(ws, command_step(command), page), "{command}");
        }
        for command in [
            "python3 tools/elsewhere.py",
            "cp tools/fill.py notes/fill.py",
            "git add tools/fill.py",
            "python3 tools/elsewhere.py notes/data.json",
            "python3 tools/missing.py",
        ] {
            assert!(!reaches(ws, command_step(command), page), "{command}");
        }
        // a pipe named as a script is not waited on: nothing wrote to it, and the reading is done
        let pipe = std::ffi::CString::new(
            ws.join("tools/pipe.py")
                .into_os_string()
                .into_encoded_bytes(),
        )
        .unwrap();
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        assert!(!reaches(ws, command_step("python3 tools/pipe.py"), page));
    }

    /// A command reaches a page by a path as the folder reads it: through a link into the page,
    /// and, on a folder that reads letter cases as one, in another letter case. A link to another
    /// folder reaches nothing of the page.
    #[test]
    fn a_command_reaches_a_page_as_the_folder_reads_its_path() {
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        let page = "sites/porto";
        std::fs::create_dir_all(ws.join("sites/porto")).unwrap();
        std::fs::create_dir_all(ws.join("sites/braga")).unwrap();
        std::fs::create_dir_all(ws.join("notes")).unwrap();
        std::os::unix::fs::symlink("../sites/porto", ws.join("notes/porto")).unwrap();
        std::os::unix::fs::symlink("../sites/braga", ws.join("notes/braga")).unwrap();
        for command in [
            "rm notes/porto/data.json",
            "printf '{}' > notes/porto/new.json",
            "cd notes/porto && rm data.json",
        ] {
            assert!(reaches(ws, command_step(command), page), "{command}");
        }
        assert!(reaches(
            ws,
            command_step_in(&ws.join("notes/porto"), "rm data.json"),
            page
        ));
        assert!(!reaches(ws, command_step("rm notes/braga/data.json"), page));
        // an edit step's path, through the link
        let steps = TurnSteps::of_events(ws, &[edit_step("notes/porto/data.json")]);
        assert!(steps.reached("sites/porto/data.json", page));
        // another letter case
        let cases = ["rm sites/Porto/data.json", "cd SITES/porto && rm data.json"];
        for command in cases {
            assert_eq!(
                reaches(ws, command_step(command), page),
                reads_letter_cases_as_one(ws),
                "{command}"
            );
        }
    }

    /// Holding switched off, or nothing held, writes no hold: the turn's Codex runs get no page
    /// hooks.
    #[test]
    fn a_turn_that_holds_nothing_writes_no_hold() {
        let (this, other) = (Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        let ws = workspace.path();
        std::fs::create_dir_all(ws.join("sites/framework-laptops")).unwrap();
        write_record(
            ws,
            vec![page(
                "sites/framework-laptops",
                "Framework Laptop 12, 13 and 16",
                Some(&other),
                &PAGE_SERVER,
            )],
        );
        // the chat that made the page holds nothing, and neither does any chat with holding off
        assert!(
            HeldPages::of_turn(ws, Some(&other), &[], None)
                .hold_steps(ws, None)
                .is_none()
        );
        assert!(
            HeldPages::of_turn_when(false, ws, Some(&this), &[], None)
                .hold_steps(ws, None)
                .is_none()
        );
        // another chat's turn holds it, even when the folder's status could not be read as it
        // began: its patches are still refused there, and nothing says what a command changed
        assert!(
            HeldPages::of_turn(ws, Some(&this), &[], None)
                .hold_steps(ws, None)
                .is_some()
        );
    }

    /// A message names a page by its whole title or its folder, whatever its quotes, dashes or
    /// letter case, and it names only pages another chat made when every page it names is one.
    /// "Add a waterproof depth column to Action cameras compared." in a chat that made a page
    /// of its own names only the other chat's comparison. A page of this chat it names, a page
    /// whose chat isn't recorded, no page at all, or a title that is one word, leaves it to the
    /// turn as before; a title inside a longer one the message names is the longer one's.
    ///
    /// In a chat that has made no page, a message's words may hold another chat's title and
    /// still ask for this chat's first page: titles are drawn from the words of the requests
    /// that made them, so the same request sent again in a new chat holds the title whole
    /// ("What's on in Lisbon this weekend? Put the best five on a map."). Nothing is named
    /// there, and the turn keeps its second pass.
    #[test]
    fn a_message_names_only_pages_another_chat_made_by_their_titles_or_folders() {
        let (this, other, fresh) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let workspace = tempfile::tempdir().unwrap();
        for folder in [
            "sites/action-cameras",
            "sites/camera-a-vs-camera-b",
            "sites/action-cameras-again",
            "sites/map",
            "sites/lisbon-weekend",
            "seville-3-days",
        ] {
            std::fs::create_dir_all(workspace.path().join(folder)).unwrap();
        }
        write_record(
            workspace.path(),
            vec![
                page(
                    "sites/action-cameras",
                    "Action cameras compared",
                    Some(&other),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/camera-a-vs-camera-b",
                    "Camera A vs Camera B (2024)",
                    Some(&this),
                    &PAGE_SERVER,
                ),
                page(
                    "sites/action-cameras-again",
                    "Action cameras compared again",
                    Some(&this),
                    &PAGE_SERVER,
                ),
                page("sites/map", "Map", Some(&other), &PAGE_SERVER),
                page(
                    "sites/lisbon-weekend",
                    "Lisbon this weekend",
                    Some(&other),
                    &PAGE_SERVER,
                ),
                page("seville-3-days", "Seville in 3 days", None, &PAGE_SERVER),
            ],
        );
        const NAMED: [&str; 4] = [
            "Add a waterproof depth column to Action cameras compared.",
            "Add a waterproof depth column to \u{201c}Action cameras compared\u{201d}.",
            "add a price row to action cameras compared, please",
            "Put a weight row on sites/action-cameras.",
        ];
        let held = HeldPages::of_turn(workspace.path(), Some(&this), &[], None);
        for message in NAMED {
            assert!(held.names_only_held_pages(message), "{message}");
        }
        for message in [
            // This chat's own page, alone or beside the other chat's.
            "Add a waterproof column to Camera A vs Camera B (2024).",
            "Copy Action cameras compared's prices into Camera A vs Camera B (2024).",
            // A longer title of this chat's holds the other chat's: it names this chat's page.
            "Add a waterproof column to Action cameras compared again.",
            // A page whose chat isn't recorded is nobody's to hold.
            "Add a day to Seville in 3 days.",
            // A one-word title is a word of the message, and no page is named.
            "Make a map of Lisbon.",
            "Add a waterproof depth column to the camera comparison.",
            "",
        ] {
            assert!(!held.names_only_held_pages(message), "{message}");
        }
        // A chat that has made no page names none: its message may ask for its first, in the
        // words of the request that made the other chat's, or for a change to that page. Either
        // way its turn keeps its second pass.
        let first = HeldPages::of_turn(workspace.path(), Some(&fresh), &[], None);
        for message in NAMED.into_iter().chain([
            "What's on in Lisbon this weekend? Put the best five on a map.",
            "Plan Lisbon this weekend on a small page I can share.",
        ]) {
            assert!(!first.names_only_held_pages(message), "{message}");
        }
        // In a chat with a page of its own the title's words name the other chat's page, also
        // where the message means a new page on its subject, or names its own page only as
        // "my page": words alone can't tell those apart, and an answer that changed nothing
        // then stands, with the runtime's line under it.
        for message in [
            "What's on in Lisbon this weekend? Put the best five on a map.",
            "Add the waterproof depths from Action cameras compared to my page.",
        ] {
            assert!(held.names_only_held_pages(message), "{message}");
        }
        // In the chat that made it, nothing is held.
        let theirs = HeldPages::of_turn(workspace.path(), Some(&other), &[], None);
        assert!(!theirs.names_only_held_pages(NAMED[0]));
        // Holding switched off holds nothing.
        let off = HeldPages::of_turn_when(false, workspace.path(), Some(&this), &[], None);
        assert!(!off.names_only_held_pages(NAMED[0]));
    }
}
