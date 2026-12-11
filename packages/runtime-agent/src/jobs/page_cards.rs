//! A page a building turn made gets its card before the reply.
//!
//! A page someone asked for ends with its card: a check that passes (`instafy bind check`) posts
//! it, and a turn posts any other site's with `instafy preview open`. A turn that skips that step
//! leaves a page nobody can open. In a local test (Nov 9) a turn wrote a comparison by hand in
//! `sites/framework-13-vs-16/` and ran no card command, and the next turn filled it from the
//! maker's pages: no card, no server, and the row under each reply named the folder. Nothing at a
//! turn's end noticed a page folder with no card.
//!
//! So at a building turn's end, once its change is saved, the runtime takes that step for each
//! page the turn left without a card, before the reply: a folder under `sites/` whose `index.html`
//! the turn made (new in this turn's change) and that still holds it, whose card was never opened
//! (the space's record of its pages, [`space_pages::PAGES_RECORD`], has no row for it, in this
//! chat or another) and that no preview of the space on this machine shows (the CLI's record of
//! its previews). It runs the binder's card step from the workspace, `instafy bind card
//! ./<folder> --json`: the step a check that passes takes, titled from the page as that check
//! titles it, which runs `instafy preview open --title "<title>" --serve-cmd "instafy bind serve .
//! --port {port} --preview" --start` in the folder. That serves the page so it outlives the turn,
//! posts its card to the turn's chat with the turn's own credential, as the turn's own command
//! would, and writes the page in the record for this chat, so the row under the reply names the
//! page by its title.
//!
//! Never for a page the record holds (another chat's page, whose folder is that chat's to change,
//! or this chat's, whose card is in the chat), one a preview shows, a turn that may not write, a
//! turn that was stopped (its lease is gone, or a Stop comes while the card is posted), or a turn
//! that made no page; a turn that failed, or whose save failed, never gets here. A page that was
//! there before the turn is left as it was, changed or not: with no row, nothing says which chat
//! made it or whether its card was opened (before the record began, say), and a card from this
//! turn would be a second one, or would give another chat's page to this chat. A site an
//! installed skill serves its own way (a map's host) says nothing in its folder of how it is
//! served, so the runtime cannot read that skill's command there: a folder that a command of an
//! installed skill named in the turn is left as it was, and that skill's own steps post its card.
//!
//! The reply waits for the cards at most [`CARD_TIMEOUT`] in all, and says nothing of a card that
//! was posted or that could not be: that is logged, never shown. A page whose card the binder
//! holds back for what the page itself does is another matter: nobody can open it, so a reply that
//! says it was made must not stand alone. That is a page that loads files from outside its folder
//! (another page's, say, or a library's elsewhere in the workspace), which are not there when its
//! folder is served. In a local test (Nov 17) a build read another chat's comparison as a sample
//! and wrote a page that loads that page's script and styles; its card was held back, and its
//! reply said "Created a … comparison page" of a page with no card and no server. Under such a
//! reply goes the runtime's own line, as under a reply whose change to another chat's page was put
//! back ([`NOT_READY_TO_OPEN`]). It says "new", as the step is only for a page the turn made: the
//! line beside it may name another chat's page, which opens as it did.
//!
//! The binder holds one more card back: that of a page that says "checked <date>" or "seen
//! <date>" in typed words. Only the starter's helpers write those words, from a fact that says how
//! its page was read. In a local test (Nov 20) a page written by hand with no starter, which no
//! check had run on, got its card from this step with "Specs are checked 20 Nov 2026 on …" typed
//! on it. Such a page has no card either, so its reply gets a line too ([`NOT_READY_CHECKED`]).

use std::ffi::OsString;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value as JsonValue;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::Instant;
use tracing::{info, warn};
use uuid::Uuid;

use super::preview_pictures::{PREVIEW_STATE_RELATIVE_PATH, changed_paths, reap_group};
use super::space_pages;
use super::{CodexFileDescriptor, FileChangeKind};
use crate::browser_host::process::group;
use crate::job_cancel::JobCancelSignal;
use crate::model_environment::{
    PAGE_CARD_ENV_KEYS, PREVIEW_CHECK_ENV_KEYS, allowlisted_environment,
};

/// Where a space's pages are made: each in a folder of its own, `sites/<name>/`.
const PAGES_FOLDER: &str = "sites";
/// A page's own file: a turn that made or changed it made or changed the page.
const PAGE_FILE: &str = "index.html";
/// At most this many cards are posted at one turn's end.
const MAX_CARDS: usize = 3;
/// How long the reply waits for the turn's cards, in all. Serving a page and posting its card
/// takes a few seconds, its picture included.
const CARD_TIMEOUT: Duration = Duration::from_secs(60);
/// The most of a command's answer (JSON) that is kept; the rest is read and dropped. A card's
/// answer is small. A check's lists every problem, and one cut here (about 150 of them in) is no
/// JSON, so the reply gets no line for that page, as when its check can't run.
const MAX_ANSWER_BYTES: u64 = 64 * 1024;
/// The most of the command's own words about a card it could not post that go into the log.
const MAX_ERROR_CHARS: usize = 300;
/// The binder's reason for holding back the card of a page that loads files from outside its
/// folder, as `instafy bind card --json` answers it (the binder's own test pins these words).
const LOADS_FILES_FROM_OUTSIDE: &str = "it loads files from outside its folder";
/// The line under the reply of a turn that left such a page, and of one that left several.
const NOT_READY_TO_OPEN: &str =
    "The new page isn't ready to open: it uses files from outside its own folder.";
const NOT_READY_TO_OPEN_SEVERAL: &str =
    "The new pages aren't ready to open: they use files from outside their own folders.";
/// The binder's reason for holding back the card of a page that says "checked <date>" or "seen
/// <date>" in typed words, as `instafy bind card --json` answers it (the binder's own test pins
/// these words).
const SAYS_CHECKED_IN_TYPED_WORDS: &str =
    "it says \"checked <date>\" or \"seen <date>\" in typed words";
/// The line under the reply of a turn that left such a page, and of one that left several. Both
/// words, as the binder holds the card for either: a page that says only "seen 20 Nov" has no
/// line that says "checked".
const NOT_READY_CHECKED: &str = "The new page isn't ready to open: a line on it says \"checked\" or \"seen\" with a date, which has to be fixed first.";
const NOT_READY_CHECKED_SEVERAL: &str = "The new pages aren't ready to open: lines on them say \"checked\" or \"seen\" with a date, which has to be fixed first.";

/// Posts the card of each page the turn left without one ([`pages_without_a_card`]), before the
/// reply. `files` are the turn's files as its save lists them, `events` its Codex events, from
/// each of its passes. One page at a time, at most [`MAX_CARDS`], for at most [`CARD_TIMEOUT`] in
/// all; a Stop ends it. Returns the lines that go under the reply: [`NOT_READY_TO_OPEN`] when the
/// binder held back the card of a page nobody can open, [`NOT_READY_TO_OPEN_SEVERAL`] when it held
/// back more than one, and [`NOT_READY_CHECKED`] or [`NOT_READY_CHECKED_SEVERAL`] the same way for
/// pages that say "checked <date>" or "seen <date>" in typed words.
pub(super) async fn post_missing_cards(
    workspace_dir: &Path,
    project_id: &Uuid,
    read_only: bool,
    files: &[CodexFileDescriptor],
    events: &[&[JsonValue]],
    cancel: Option<&JobCancelSignal>,
) -> Vec<String> {
    post_missing_cards_within(
        workspace_dir,
        project_id,
        read_only,
        files,
        events,
        cancel,
        CARD_TIMEOUT,
    )
    .await
}

async fn post_missing_cards_within(
    workspace_dir: &Path,
    project_id: &Uuid,
    read_only: bool,
    files: &[CodexFileDescriptor],
    events: &[&[JsonValue]],
    cancel: Option<&JobCancelSignal>,
    timeout: Duration,
) -> Vec<String> {
    if read_only {
        return Vec::new();
    }
    let pages = pages_made(workspace_dir, files);
    if pages.is_empty() {
        return Vec::new();
    }
    let state = match std::env::var_os("HOME") {
        Some(home) => tokio::fs::read_to_string(Path::new(&home).join(PREVIEW_STATE_RELATIVE_PATH))
            .await
            .ok()
            .and_then(|text| serde_json::from_str::<JsonValue>(&text).ok()),
        None => None,
    };
    let unopened = pages_without_a_card(
        &pages,
        &space_pages::recorded_page_folders(workspace_dir),
        state.as_ref(),
        project_id,
    );
    // A site an installed skill serves its own way, which its folder doesn't say: left as it was.
    let skills =
        named_by_installed_skills(events, &space_pages::installed_page_commands(), &unopened);
    for folder in &skills {
        info!(
            folder = %folder,
            "a page an installed skill's command made has no card; that skill posts it"
        );
    }
    let folders: Vec<String> = unopened
        .into_iter()
        .filter(|folder| !skills.contains(folder))
        .collect();
    if folders.is_empty() {
        return Vec::new();
    }
    // A Stop that reached the controller once the turn's change was saved: the turn is stopped.
    if let Some(cancel) = cancel
        && !cancel.lease_held().await
    {
        info!("the turn was stopped: no card for the page it left without one");
        return Vec::new();
    }
    let environment = card_environment();
    let deadline = Instant::now() + timeout;
    let (mut held_back, mut says_checked) = (0, 0);
    for folder in folders.iter().take(MAX_CARDS) {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            warn!(folder = %folder, "no time left to post the card of a page the turn left without one");
            break;
        }
        match post_card(workspace_dir, folder, &environment, left, cancel).await {
            Posted::Stopped => break,
            Posted::HeldBack => held_back += 1,
            Posted::SaysChecked => says_checked += 1,
            Posted::Yes | Posted::No => {}
        }
    }
    let line = |count: usize, one: &str, several: &str| match count {
        0 => None,
        1 => Some(one.to_string()),
        _ => Some(several.to_string()),
    };
    [
        line(held_back, NOT_READY_TO_OPEN, NOT_READY_TO_OPEN_SEVERAL),
        line(says_checked, NOT_READY_CHECKED, NOT_READY_CHECKED_SEVERAL),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// The page folders (`sites/<name>`) whose `index.html` the turn made (`files`, as its save lists
/// them: one it created), each once, that are still folders holding it.
fn pages_made(workspace_dir: &Path, files: &[CodexFileDescriptor]) -> Vec<String> {
    let made: Vec<CodexFileDescriptor> = files
        .iter()
        .filter(|file| {
            file.change
                .as_ref()
                .is_some_and(|change| change.kind == FileChangeKind::Created)
        })
        .cloned()
        .collect();
    let mut folders: Vec<String> = Vec::new();
    for path in &changed_paths(&made) {
        let parts: Vec<&str> = path.split('/').collect();
        let [top, name, file] = parts.as_slice() else {
            continue;
        };
        if *top != PAGES_FOLDER || *file != PAGE_FILE || name.is_empty() || name.starts_with('.') {
            continue;
        }
        let folder = format!("{PAGES_FOLDER}/{name}");
        let is_page = std::fs::symlink_metadata(workspace_dir.join(&folder))
            .is_ok_and(|metadata| metadata.is_dir())
            && std::fs::symlink_metadata(workspace_dir.join(&folder).join(PAGE_FILE))
                .is_ok_and(|metadata| metadata.is_file());
        if is_page && !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    folders
}

/// The `pages` with no card: the record holds no row for them (`recorded`, every folder it holds,
/// whichever chat's), and no preview of `project_id` in the CLI's record of its previews (`state`)
/// shows them.
fn pages_without_a_card(
    pages: &[String],
    recorded: &[String],
    state: Option<&JsonValue>,
    project_id: &Uuid,
) -> Vec<String> {
    pages
        .iter()
        .filter(|folder| !recorded.contains(folder))
        .filter(|folder| !state.is_some_and(|state| preview_shows(state, project_id, folder)))
        .cloned()
        .collect()
}

/// Whether a preview of `project_id` that the CLI recorded (`state`) shows `folder`: one whose site
/// is served from that folder, or the page at that folder of a site served from a folder above it.
fn preview_shows(state: &JsonValue, project_id: &Uuid, folder: &str) -> bool {
    let project = project_id.to_string();
    let Some(previews) = state.get("previews").and_then(JsonValue::as_array) else {
        return false;
    };
    previews
        .iter()
        .filter(|entry| {
            entry.get("projectId").and_then(JsonValue::as_str) == Some(project.as_str())
        })
        .any(|entry| {
            let Some(site_dir) = entry.get("siteDir").and_then(JsonValue::as_str) else {
                return false;
            };
            let site = site_dir
                .trim()
                .trim_start_matches("./")
                .trim_end_matches('/');
            let page = entry
                .get("path")
                .and_then(JsonValue::as_str)
                .unwrap_or("")
                .trim_matches('/');
            let shown = match (site, page) {
                ("" | ".", page) => page.to_string(),
                (site, "") => site.to_string(),
                (site, page) => format!("{site}/{page}"),
            };
            shown == folder
        })
}

/// The folders among `folders` that a command of an installed skill (`commands`, the commands
/// installed skill packs put on PATH) named in the turn's `events`: that skill serves its site its
/// own way.
fn named_by_installed_skills(
    events: &[&[JsonValue]],
    commands: &[String],
    folders: &[String],
) -> Vec<String> {
    let mut named: Vec<String> = Vec::new();
    if commands.is_empty() || folders.is_empty() {
        return named;
    }
    for item in events
        .iter()
        .flat_map(|events| events.iter())
        .filter_map(command_item)
    {
        let words = command_words(item);
        let runs_a_skill = words.iter().any(|word| {
            commands
                .iter()
                .any(|command| word == command || word.ends_with(&format!("/{command}")))
        });
        if !runs_a_skill {
            continue;
        }
        for folder in folders {
            if !named.contains(folder) && words.iter().any(|word| names_folder(word, folder)) {
                named.push(folder.clone());
            }
        }
    }
    named
}

/// A command the turn ran: the item of a `command_execution` event.
fn command_item(event: &JsonValue) -> Option<&JsonValue> {
    let item = event.get("item")?;
    (item.get("type").and_then(JsonValue::as_str) == Some("command_execution")).then_some(item)
}

/// The words of a command, as far as naming a program or a folder goes: its argv, a shell's script
/// split on spaces, quotes and the shell's operators.
fn command_words(item: &JsonValue) -> Vec<String> {
    let argv: Vec<&str> = item
        .get("command_argv")
        .and_then(JsonValue::as_array)
        .map(|words| words.iter().filter_map(JsonValue::as_str).collect())
        .unwrap_or_default();
    let text = match argv.as_slice() {
        [shell, flag, script, ..]
            if matches!(
                Path::new(shell).file_name().and_then(|name| name.to_str()),
                Some("bash" | "sh" | "zsh" | "dash")
            ) && flag.starts_with('-')
                && flag.contains('c') =>
        {
            (*script).to_string()
        }
        [] => item
            .get("command")
            .and_then(JsonValue::as_str)
            .unwrap_or_default()
            .to_string(),
        words => words.join(" "),
    };
    text.split(|c: char| c.is_whitespace() || "'\"`;&|()<>{}=$".contains(c))
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// Whether a command's word names `folder` (`sites/<name>`): the folder or a path in it, from the
/// workspace or from anywhere above it.
fn names_folder(word: &str, folder: &str) -> bool {
    let word = word.trim_start_matches("./").trim_end_matches('/');
    word == folder
        || word.starts_with(&format!("{folder}/"))
        || word.ends_with(&format!("/{folder}"))
        || word.contains(&format!("/{folder}/"))
}

/// What the card's command may have of this process's environment: the persistent helper
/// baseline, the settings the card's picture reads (as a check's), and what posting the card to
/// the turn's chat reads, the turn's own credential among them ([`PAGE_CARD_ENV_KEYS`]). Never
/// another credential: not the turn's granted secrets, nor Instafy's, a model's or this runtime's
/// own.
fn card_environment() -> Vec<(OsString, OsString)> {
    let keys: Vec<&str> = PREVIEW_CHECK_ENV_KEYS
        .iter()
        .chain(PAGE_CARD_ENV_KEYS)
        .copied()
        .collect();
    allowlisted_environment(&keys)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Posted {
    Yes,
    No,
    /// The binder held the card back for what the page does: nobody can open it.
    HeldBack,
    /// The binder held the card back for what the page says: "checked <date>" or "seen <date>" in
    /// typed words.
    SaysChecked,
    Stopped,
}

/// What an `instafy` command run at a turn's end did.
enum Ran {
    /// It ended: its exit status and what it printed, at most [`MAX_ANSWER_BYTES`].
    Ended(std::io::Result<std::process::ExitStatus>, Vec<u8>),
    /// It could not start.
    NotStarted(std::io::Error),
    /// It ran out of time; what was left of its group went with it.
    OutOfTime,
    /// The turn was stopped while it ran; what it started went with it.
    Stopped,
}

/// Runs `instafy <args>` from the workspace, for at most `left`. It leads a process group of its
/// own, and what is left of the group goes with it; a site a card serves and the card's tunnel run
/// in their own sessions and stay. A Stop ends it at once.
async fn run_instafy(
    workspace_dir: &Path,
    args: &[String],
    environment: &[(OsString, OsString)],
    left: Duration,
    cancel: Option<&JobCancelSignal>,
) -> Ran {
    let mut command = Command::new("instafy");
    command
        .args(args)
        .current_dir(workspace_dir)
        .env_clear()
        .envs(environment.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Ran::NotStarted(error),
    };
    let mut leader = child.id().and_then(|pid| i32::try_from(pid).ok());
    let mut stdout = child.stdout.take();
    let ended = {
        let answered = async {
            let mut printed = Vec::new();
            if let Some(stdout) = stdout.as_mut() {
                let _ = (&mut *stdout)
                    .take(MAX_ANSWER_BYTES)
                    .read_to_end(&mut printed)
                    .await;
                // A command with more to say waits on a full pipe until someone reads it.
                let _ = tokio::io::copy(stdout, &mut tokio::io::sink()).await;
            }
            (child.wait().await, printed)
        };
        let stopped = async {
            match cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            (status, printed) = answered => Some((status, printed)),
            () = tokio::time::sleep(left) => None,
            () = stopped => {
                let pgid = leader.take().filter(|pgid| *pgid > 0);
                if let Some(pgid) = pgid {
                    group::kill(pgid);
                }
                let _ = child.start_kill();
                let _ = child.wait().await;
                if let Some(pgid) = pgid {
                    reap_group(pgid).await;
                }
                return Ran::Stopped;
            }
        }
    };
    // What is left of the command's group: all of it when it ran out of time.
    if let Some(pgid) = leader.filter(|pgid| *pgid > 0) {
        group::kill(pgid);
        let _ = child.start_kill();
        let _ = child.wait().await;
        reap_group(pgid).await;
    }
    match ended {
        Some((status, printed)) => Ran::Ended(status, printed),
        None => Ran::OutOfTime,
    }
}

/// Runs `instafy bind card ./<folder> --json` from the workspace, for at most `left`, and logs what
/// it answered ([`run_instafy`]).
async fn post_card(
    workspace_dir: &Path,
    folder: &str,
    environment: &[(OsString, OsString)],
    left: Duration,
    cancel: Option<&JobCancelSignal>,
) -> Posted {
    let args = [
        "bind".to_string(),
        "card".to_string(),
        format!("./{folder}"),
        "--json".to_string(),
    ];
    let (status, printed) = match run_instafy(workspace_dir, &args, environment, left, cancel).await
    {
        Ran::Ended(status, printed) => (status, printed),
        Ran::NotStarted(error) => {
            warn!(folder, %error, "could not post the card of a page the turn left without one");
            return Posted::No;
        }
        Ran::OutOfTime => {
            warn!(
                folder,
                "posting the card of a page the turn left without one ran out of time"
            );
            return Posted::No;
        }
        Ran::Stopped => {
            info!(
                folder,
                "the turn was stopped while the card of its page was posted"
            );
            return Posted::Stopped;
        }
    };
    let answer = serde_json::from_slice::<JsonValue>(&printed).unwrap_or(JsonValue::Null);
    match status {
        Ok(status) if status.success() && answer.get("posted") == Some(&JsonValue::Bool(true)) => {
            info!(
                folder,
                "posted the card of a page the turn left without one"
            );
            Posted::Yes
        }
        Ok(status) => {
            let said = answer
                .get("reason")
                .or_else(|| answer.get("error"))
                .and_then(JsonValue::as_str)
                .unwrap_or("no answer")
                .chars()
                .take(MAX_ERROR_CHARS)
                .collect::<String>();
            if status.code() == Some(2) {
                info!(folder, said = %said, "no card to post for a page the turn left without one");
                // Served from its own folder, it can't load files from outside it: nobody can open
                // it. Nor one whose card waits for typed "checked <date>" or "seen <date>" words to
                // be deleted. Any other answer says it has its card, or that none can be posted here.
                if said == LOADS_FILES_FROM_OUTSIDE {
                    return Posted::HeldBack;
                }
                if said == SAYS_CHECKED_IN_TYPED_WORDS {
                    return Posted::SaysChecked;
                }
            } else {
                warn!(
                    folder,
                    exit_code = ?status.code(),
                    said = %said,
                    "the card of a page the turn left without one was not posted"
                );
            }
            Posted::No
        }
        Err(error) => {
            warn!(folder, %error, "could not post the card of a page the turn left without one");
            Posted::No
        }
    }
}

/// At most this many pages a turn changed are checked at its end.
const MAX_CHECKS: usize = 3;
/// How long the reply waits for those checks, in all: each reads the page's files only.
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
/// The longest line a page's check gives the person that goes under a reply.
const MAX_CHECK_LINE_CHARS: usize = 300;

/// The lines under the reply of a turn that changed pages whose check fails: for each, at most
/// [`MAX_CHECKS`] of them, the line the binder's check gives the person
/// (`instafy bind check ./<folder> --json --files-only`, its `for_the_person`), as the runtime
/// puts its own line under a reply whose new page isn't ready to open ([`NOT_READY_TO_OPEN`]). A
/// reply said "Added the one-year limited warranty to each tablet's comparison" over a page that
/// never drew that sixth column, and another replied over a check that listed three values with
/// no page (local tests, Nov 25): told by the check, a turn can still reply as if it passed. The
/// person reads the page's own words for what it doesn't show ("“<page>” doesn't show Warranty: a
/// comparison page shows five columns."), never the check's.
///
/// A page the turn changed is a folder under `sites/` holding its own page (`index.html`) in which
/// the turn made or changed a file ([`pages_changed`]): never another chat's page, which is
/// read-only here and put back as it was (`held`), nor one a command of an installed skill named
/// in the turn, which that skill checks its own way (a map). The check reads the page's files
/// only: it posts no card and never loads the page, so it changes nothing. Never for a turn that
/// may not write, that was stopped (its lease is gone, or a Stop comes while a check runs), or
/// whose answer says nothing to the person (`declined`): no reply, which hands the message to the
/// building turn, or the decline word, which the controller keeps out of the chat only bare: with
/// a line under it an automation told to speak only when there is something to report would post
/// "NO_RESPONSE" and the line after each run. A check that fails to run, runs
/// out of time, or passes says nothing, and nor does one of a new page that fails for what it
/// loads or types, whose card step said so already.
pub(super) async fn check_changed_pages(
    workspace_dir: &Path,
    read_only: bool,
    declined: bool,
    files: &[CodexFileDescriptor],
    events: &[&[JsonValue]],
    held: &space_pages::HeldPages,
    cancel: Option<&JobCancelSignal>,
) -> Vec<String> {
    check_changed_pages_within(
        workspace_dir,
        read_only,
        declined,
        files,
        events,
        |folder| held.holds(&format!("{folder}/{PAGE_FILE}")),
        cancel,
        CHECK_TIMEOUT,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn check_changed_pages_within(
    workspace_dir: &Path,
    read_only: bool,
    declined: bool,
    files: &[CodexFileDescriptor],
    events: &[&[JsonValue]],
    held: impl Fn(&str) -> bool,
    cancel: Option<&JobCancelSignal>,
    timeout: Duration,
) -> Vec<String> {
    if read_only || declined {
        return Vec::new();
    }
    let pages: Vec<String> = pages_changed(workspace_dir, files)
        .into_iter()
        .filter(|folder| !held(folder))
        .collect();
    if pages.is_empty() {
        return Vec::new();
    }
    // A site an installed skill serves its own way is checked by that skill's own steps.
    let skills = named_by_installed_skills(events, &space_pages::installed_page_commands(), &pages);
    let folders: Vec<&String> = pages
        .iter()
        .filter(|folder| !skills.contains(folder))
        .collect();
    if folders.is_empty() {
        return Vec::new();
    }
    if let Some(cancel) = cancel
        && !cancel.lease_held().await
    {
        info!("the turn was stopped: no check of the pages it changed");
        return Vec::new();
    }
    // A new page whose card the binder holds back for what it loads or types has the card step's
    // own line already ([`NOT_READY_TO_OPEN`], [`NOT_READY_CHECKED`]): one line says it once.
    let made = pages_made(workspace_dir, files);
    let environment = check_environment();
    let deadline = Instant::now() + timeout;
    let mut lines: Vec<String> = Vec::new();
    for folder in folders.into_iter().take(MAX_CHECKS) {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            warn!(folder = %folder, "no time left to check a page the turn changed");
            break;
        }
        let args = [
            "bind".to_string(),
            "check".to_string(),
            format!("./{folder}"),
            "--json".to_string(),
            "--files-only".to_string(),
        ];
        match run_instafy(workspace_dir, &args, &environment, left, cancel).await {
            Ran::Ended(Ok(status), printed) if status.code() == Some(1) => {
                let answer =
                    serde_json::from_slice::<JsonValue>(&printed).unwrap_or(JsonValue::Null);
                let holds_its_card = |key: &str| {
                    answer
                        .get(key)
                        .and_then(JsonValue::as_array)
                        .is_some_and(|found| !found.is_empty())
                };
                if made.contains(folder) && (holds_its_card("outside") || holds_its_card("typed")) {
                    info!(folder = %folder, "a new page the turn made fails its check, as its card step says");
                    continue;
                }
                match answer
                    .get("for_the_person")
                    .and_then(JsonValue::as_str)
                    .map(one_plain_line)
                    .filter(|line| !line.is_empty())
                {
                    Some(line) => {
                        info!(folder = %folder, "a page the turn changed fails its check");
                        if !lines.contains(&line) {
                            lines.push(line);
                        }
                    }
                    None => {
                        let cut = printed.len() as u64 >= MAX_ANSWER_BYTES;
                        info!(folder = %folder, cut, "a page the turn changed fails its check, with no line for the person");
                    }
                }
            }
            Ran::Ended(Ok(_), _) => {}
            Ran::Ended(Err(error), _) | Ran::NotStarted(error) => {
                warn!(folder = %folder, %error, "could not check a page the turn changed");
            }
            Ran::OutOfTime => {
                warn!(folder = %folder, "checking a page the turn changed ran out of time");
            }
            Ran::Stopped => {
                info!(folder = %folder, "the turn was stopped while a page it changed was checked");
                return Vec::new();
            }
        }
    }
    lines
}

/// The page folders (`sites/<name>`) in which the turn made or changed a file (`files`, as its
/// save lists them: not one it only read or removed), each once, that are still folders holding
/// their own page (`index.html`). The records the page's own buttons write (`data/records/`) and
/// the count of their writes (`data/version.json`) are no change to the page: a press of "Is size
/// 42 in stock?" adds a record and gets one short line for an answer.
fn pages_changed(workspace_dir: &Path, files: &[CodexFileDescriptor]) -> Vec<String> {
    let changed: Vec<CodexFileDescriptor> = files
        .iter()
        .filter(|file| {
            file.change
                .as_ref()
                .is_some_and(|change| change.kind != FileChangeKind::Deleted)
        })
        .cloned()
        .collect();
    let mut folders: Vec<String> = Vec::new();
    for path in &changed_paths(&changed) {
        let parts: Vec<&str> = path.split('/').collect();
        let [top, name, inside @ ..] = parts.as_slice() else {
            continue;
        };
        if *top != PAGES_FOLDER
            || name.is_empty()
            || name.starts_with('.')
            || matches!(
                inside,
                [] | ["data", "records", _, ..] | ["data", "version.json"]
            )
        {
            continue;
        }
        let folder = format!("{PAGES_FOLDER}/{name}");
        let is_page = std::fs::symlink_metadata(workspace_dir.join(&folder))
            .is_ok_and(|metadata| metadata.is_dir())
            && std::fs::symlink_metadata(workspace_dir.join(&folder).join(PAGE_FILE))
                .is_ok_and(|metadata| metadata.is_file());
        if is_page && !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    folders
}

/// A line the binder gives the person, as it goes under a reply: one line, no control
/// characters, single spaces, at most [`MAX_CHECK_LINE_CHARS`], cut after a whole word.
fn one_plain_line(text: &str) -> String {
    let line = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if line.chars().count() <= MAX_CHECK_LINE_CHARS {
        return line;
    }
    let head: String = line.chars().take(MAX_CHECK_LINE_CHARS).collect();
    let cut = head.rfind(' ').map_or(head.as_str(), |at| &head[..at]);
    format!("{}…", cut.trim_end_matches([',', ';', ':', ' ']))
}

/// What the check of a changed page may have of this process's environment: the persistent helper
/// baseline, the settings a page check reads ([`PREVIEW_CHECK_ENV_KEYS`]) and where the binder is.
/// No credential at all: it reads the page's files and posts nothing.
fn check_environment() -> Vec<(OsString, OsString)> {
    let keys: Vec<&str> = PREVIEW_CHECK_ENV_KEYS
        .iter()
        .copied()
        .chain(["INSTAFY_BIND_BIN"])
        .collect();
    allowlisted_environment(&keys)
}

#[cfg(test)]
mod tests {
    use super::super::{FileChangeDescriptor, FileChangeKind};
    use super::*;
    use serde_json::json;

    fn file(path: &str, kind: FileChangeKind) -> CodexFileDescriptor {
        CodexFileDescriptor {
            path: path.to_string(),
            workspace_path: path.to_string(),
            label: None,
            description: None,
            mime_type: None,
            content: None,
            content_base64: None,
            change: Some(FileChangeDescriptor {
                kind,
                lines: Vec::new(),
                raw: json!({}),
            }),
        }
    }

    fn write(dir: &Path, path: &str) {
        let path = dir.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "<title>A page</title>\n").unwrap();
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn command(argv: &[&str]) -> JsonValue {
        json!({"type": "item.completed", "item": {
            "type": "command_execution", "command": argv.join(" "), "command_argv": argv, "status": "completed",
        }})
    }

    // A page is a folder of `sites/` whose own page the turn made, still there: not a file it only
    // read, another file of the page, a page further down, one it removed, or one that was there
    // before the turn, whatever the turn changed in it.
    #[test]
    fn a_page_is_a_sites_folder_whose_index_the_turn_made() {
        let workspace = tempfile::tempdir().unwrap();
        for path in [
            "sites/framework-13-vs-16/index.html",
            "sites/porto/index.html",
            "sites/porto/data.json",
            "sites/read/index.html",
            "sites/gallery/a/index.html",
            "sites/index.html",
            "notes/index.html",
        ] {
            write(workspace.path(), path);
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            workspace.path().join("sites/porto"),
            workspace.path().join("sites/linked"),
        )
        .unwrap();
        let files = [
            file(
                "sites/framework-13-vs-16/index.html",
                FileChangeKind::Created,
            ),
            file("sites/porto/data.json", FileChangeKind::Changed),
            file("sites/read/index.html", FileChangeKind::Read),
            file("sites/gallery/a/index.html", FileChangeKind::Created),
            file("sites/index.html", FileChangeKind::Changed),
            file("notes/index.html", FileChangeKind::Created),
            file("sites/gone/index.html", FileChangeKind::Deleted),
            file("sites/linked/index.html", FileChangeKind::Changed),
            file(
                "./sites/framework-13-vs-16/index.html",
                FileChangeKind::Changed,
            ),
        ];
        assert_eq!(
            pages_made(workspace.path(), &files),
            strings(&["sites/framework-13-vs-16"])
        );
        // A page that was there before the turn, which the turn changed: its card may be in a chat
        // already (opened before the space's record of its pages began), or the page may be
        // another chat's whose card was never posted. Either way it is not this turn's to card.
        let changed = [
            file("sites/porto/index.html", FileChangeKind::Changed),
            file("sites/porto/data.json", FileChangeKind::Created),
        ];
        assert!(pages_made(workspace.path(), &changed).is_empty());
        let made = [file("./sites/porto/index.html", FileChangeKind::Created)];
        assert_eq!(
            pages_made(workspace.path(), &made),
            strings(&["sites/porto"])
        );
    }

    // No card for a page whose card was opened before (the record holds it, in this chat or
    // another), or one a preview of this space shows.
    #[test]
    fn a_page_with_a_card_or_another_chats_gets_none() {
        let project = Uuid::new_v4();
        let pages = strings(&[
            "sites/new",
            "sites/mine",
            "sites/theirs",
            "sites/shown",
            "sites/gallery-page",
            "sites/elsewhere",
        ]);
        let state = json!({ "previews": [
            { "projectId": project.to_string(), "siteDir": "./sites/shown/", "path": "/" },
            { "projectId": project.to_string(), "siteDir": "sites", "path": "/gallery-page/" },
            { "projectId": Uuid::new_v4().to_string(), "siteDir": "sites/elsewhere", "path": "/" },
            { "projectId": project.to_string(), "siteDir": ".", "path": "/" },
            { "projectId": project.to_string(), "path": "/" },
        ]});
        assert_eq!(
            pages_without_a_card(
                &pages,
                &strings(&["sites/mine", "sites/theirs"]),
                Some(&state),
                &project,
            ),
            strings(&["sites/new", "sites/elsewhere"])
        );
        // with no record of previews, only the space's record counts
        assert_eq!(pages_without_a_card(&pages, &[], None, &project), pages);
        // a page served from the workspace's own site, at its folder's address
        let root = json!({ "previews": [
            { "projectId": project.to_string(), "siteDir": ".", "path": "/sites/new/" },
        ]});
        assert!(preview_shows(&root, &project, "sites/new"));
        assert!(!preview_shows(&root, &project, "sites/news"));
    }

    // A site an installed skill serves its own way: a command that runs that skill's program and
    // names the folder, however the turn wrote it. A folder only a plain command named, or another
    // folder the skill's command named, is not that skill's.
    #[test]
    fn a_folder_an_installed_skills_command_named_is_that_skills() {
        let folders = strings(&["sites/seville", "sites/framework-13-vs-16", "sites/porto"]);
        let commands = strings(&["uw"]);
        let first = [
            command(&[
                "/bin/bash",
                "-lc",
                "uw new sites/seville --title \"Three days in Seville\" && (cd sites/seville && instafy preview open --title \"Three days in Seville\" --serve-cmd \"uw host . --port {port}\" --start --json)",
            ]),
            command(&[
                "bash",
                "-lc",
                "mkdir -p sites/framework-13-vs-16 && printf '%s' '<title>13 vs 16</title>' > sites/framework-13-vs-16/index.html",
            ]),
        ];
        let second = [
            json!({"type": "item.started", "item": {
                "type": "command_execution", "command": "/opt/skills/interactive-map/bin/uw fit /workspace/space/sites/porto/",
            }}),
            json!({"type": "item.completed", "item": { "type": "agent_message", "text": "uw sites/framework-13-vs-16" }}),
        ];
        assert_eq!(
            named_by_installed_skills(&[&first, &second], &commands, &folders),
            strings(&["sites/seville", "sites/porto"])
        );
        assert!(named_by_installed_skills(&[&first, &second], &[], &folders).is_empty());
        assert_eq!(
            command_words(&json!({"command_argv": ["uw", "validate", "./sites/seville/"]})),
            strings(&["uw", "validate", "./sites/seville/"])
        );
        assert!(names_folder(
            "./sites/seville/data/places.json",
            "sites/seville"
        ));
        assert!(!names_folder("sites/seville-2", "sites/seville"));
    }

    /// Whether a process is gone within two seconds: a zombie counts as gone.
    #[cfg(unix)]
    fn gone(pid: &str) -> bool {
        (0..100).any(|_| {
            std::thread::sleep(Duration::from_millis(20));
            let state = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", pid])
                .output()
                .unwrap();
            let state = String::from_utf8_lossy(&state.stdout);
            let state = state.trim();
            state.is_empty() || state.starts_with('Z')
        })
    }

    /// A stand-in `instafy`: it notes what ran it, where, and which of the settings and credentials
    /// it was given; `bind card` for `sites/fails` fails, for `sites/hangs` starts a helper in its
    /// group and hangs, for `sites/none` answers that there is no card to post, for `sites/borrow…`
    /// that it holds the card back, as the binder does for a page that loads files from outside its
    /// folder, for `sites/type…` that it holds it back for typed "checked <date>" words, and for
    /// any other folder answers that it posted the card.
    #[cfg(unix)]
    fn stand_in(bin: &Path, seen: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(
            bin.join("instafy"),
            format!(
                r#"#!/bin/sh
seen='{seen}'
echo "ran $* | cwd=$(pwd -P) | job=${{CONTROLLER_ACCESS_TOKEN:-}} | chat=${{INSTAFY_CONVERSATION_ID:-}} | space=${{SPACE_ID:-}} | url=${{CONTROLLER_BASE_URL:-}} | runtime=${{RUNTIME_ID:-}} | machine=${{RUNTIME_ACCESS_TOKEN:-}} | model=${{CODEX_API_KEY:-}} | secret=${{BOOKING_PARTNER:-}} | github=${{GITHUB_TOKEN:-}}" >> "$seen"
case "$3" in
  ./sites/fails) echo '{{"posted":false,"error":"the preview could not start"}}'; exit 1 ;;
  ./sites/hangs) sleep 300 & echo "helper=$!" >> "$seen"; sleep 300 ;;
  ./sites/none) echo '{{"posted":false,"reason":"a preview shows it"}}'; exit 2 ;;
  ./sites/borrow*) echo '{{"posted":false,"reason":"it loads files from outside its folder"}}'; exit 2 ;;
  ./sites/type*) echo '{{"posted":false,"reason":"it says \"checked <date>\" or \"seen <date>\" in typed words","typed":[{{"file":"index.html","line":"Prices seen 20 Nov","words":["seen 20 Nov"]}}]}}'; exit 2 ;;
esac
echo '{{"posted":true,"title":"A page","command":"instafy preview open","answer":{{"status":"live"}}}}'
"#,
                seen = seen.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(bin.join("instafy"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }

    // The card step runs the binder's card command from the workspace for each page the turn left
    // without a card, with the turn's credential and chat and nothing else secret, one page at a
    // time; a command that fails or runs out of time ends with nothing left of its group, and a
    // Stop ends the step, before it starts or while a card is posted. Only a card held back for a
    // page that loads files from outside its folder, or for one that says "checked <date>" in
    // typed words, gives a line for the reply: one line of each kind, for one such page or for
    // several.
    #[cfg(unix)]
    #[test]
    fn the_card_step_runs_the_binders_card_command_for_each_page_with_the_turns_credential() {
        const CHILD_MARKER: &str = "INSTAFY_PAGE_CARDS_TEST_CHILD";
        const TEST_NAME: &str = "jobs::page_cards::tests::the_card_step_runs_the_binders_card_command_for_each_page_with_the_turns_credential";
        // HOME, PATH and the credentials are process-wide: run in a test process of its own.
        if std::env::var_os(CHILD_MARKER).is_none() {
            let sandbox = tempfile::tempdir().unwrap();
            let bin = sandbox.path().join("bin");
            let home = sandbox.path().join("home");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::create_dir_all(home.join(".instafy")).unwrap();
            stand_in(&bin, &sandbox.path().join("seen"));
            let path = format!(
                "{}:{}",
                bin.display(),
                std::env::var("PATH").unwrap_or_default()
            );
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST_NAME, "--nocapture"])
                .env(CHILD_MARKER, sandbox.path())
                .env("HOME", &home)
                .env("PATH", path)
                .env("CONTROLLER_ACCESS_TOKEN", "job-token")
                .env(
                    "INSTAFY_CONVERSATION_ID",
                    "8c1f6f8e-3c2b-4a43-9a9e-2f2f5e0d1b7a",
                )
                .env("SPACE_ID", "space-1")
                .env("CONTROLLER_BASE_URL", "http://controller.test")
                .env("RUNTIME_ID", "runtime-1")
                .env("RUNTIME_ACCESS_TOKEN", "machine-token")
                .env("CODEX_API_KEY", "model-key")
                // the turn's granted secrets
                .env("BOOKING_PARTNER", "plain-named-secret")
                .env("GITHUB_TOKEN", "space-secret")
                .output()
                .unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .contains("test result: ok. 1 passed"),
                "stdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let sandbox = std::path::PathBuf::from(std::env::var_os(CHILD_MARKER).unwrap());
        let seen_file = sandbox.join("seen");
        let workspace = sandbox.join("workspace");
        for page in [
            "new", "fails", "none", "hangs", "later", "mine", "borrows", "borrowed", "typed",
            "types",
        ] {
            write(&workspace, &format!("sites/{page}/index.html"));
        }
        std::fs::create_dir_all(workspace.join(".instafy/pages")).unwrap();
        std::fs::write(
            workspace.join(space_pages::PAGES_RECORD),
            json!({"version": 1, "pages": [{"folder": "sites/mine", "title": "Mine", "server": ["instafy", "bind"]}]})
                .to_string(),
        )
        .unwrap();
        let project = Uuid::new_v4();
        let made = |pages: &[&str]| -> Vec<CodexFileDescriptor> {
            pages
                .iter()
                .map(|page| file(&format!("sites/{page}/index.html"), FileChangeKind::Created))
                .collect()
        };
        let seen = || -> Vec<String> {
            std::fs::read_to_string(&seen_file)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let run = |files: Vec<CodexFileDescriptor>,
                   read_only: bool,
                   cancel: Option<JobCancelSignal>,
                   timeout: Duration| {
            runtime.block_on(post_missing_cards_within(
                &workspace,
                &project,
                read_only,
                &files,
                &[],
                cancel.as_ref(),
                timeout,
            ))
        };
        let workspace_real = workspace.canonicalize().unwrap();

        // A page the turn made, one whose card fails, one with none to post, and this chat's page:
        // the card command for each of the first three, one at a time, from the workspace, with
        // the turn's credential, chat and space, and none of the other credentials or secrets.
        // Nothing for the reply.
        let said = run(
            made(&["new", "fails", "none", "mine"]),
            false,
            None,
            Duration::from_secs(30),
        );
        assert_eq!(said, Vec::<String>::new());
        let lines = seen();
        let expected = |page: &str| {
            format!(
                "ran bind card ./sites/{page} --json | cwd={} | job=job-token | chat=8c1f6f8e-3c2b-4a43-9a9e-2f2f5e0d1b7a | space=space-1 | url=http://controller.test | runtime=runtime-1 | machine= | model= | secret= | github=",
                workspace_real.display()
            )
        };
        assert_eq!(
            lines,
            vec![expected("fails"), expected("new"), expected("none")]
        );

        // A turn that may not write, or that changed no page: nothing runs.
        run(made(&["later"]), true, None, Duration::from_secs(30));
        run(Vec::new(), false, None, Duration::from_secs(30));
        assert_eq!(seen().len(), 3);

        // A stopped turn: nothing runs.
        let stopped = JobCancelSignal::new();
        stopped.cancel();
        run(
            made(&["later"]),
            false,
            Some(stopped),
            Duration::from_secs(30),
        );
        assert_eq!(seen().len(), 3);

        // A command that hangs is stopped when the time is up, with the helper it started; the
        // pages after it get no time.
        let started = std::time::Instant::now();
        run(
            made(&["hangs", "later"]),
            false,
            None,
            Duration::from_secs(2),
        );
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
        let lines = seen();
        assert_eq!(lines.len(), 5, "{lines:#?}");
        assert_eq!(lines[3], expected("hangs"));
        let helper = lines[4].trim_start_matches("helper=");
        assert!(gone(helper), "the hung command's helper {helper} is gone");

        // A Stop while a card is posted ends the step at once, with what the command started.
        let stop = JobCancelSignal::new();
        let stopping = stop.clone();
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            stopping.cancel();
        });
        run(
            made(&["hangs", "later"]),
            false,
            Some(stop),
            Duration::from_secs(30),
        );
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
        let lines = seen();
        assert_eq!(lines.len(), 7, "{lines:#?}");
        assert_eq!(lines[5], expected("hangs"));
        let helper = lines[6].trim_start_matches("helper=");
        assert!(
            gone(helper),
            "the stopped command's helper {helper} is gone"
        );

        // A page whose card is held back, as for a page that loads files from outside its
        // folder, beside one with no card to post and one whose card is posted: the reply gets a
        // line of its own for the new page, whatever those files are.
        let said = run(
            made(&["borrows", "none", "later"]),
            false,
            None,
            Duration::from_secs(30),
        );
        assert_eq!(said, vec![NOT_READY_TO_OPEN.to_string()]);
        assert_eq!(
            NOT_READY_TO_OPEN,
            "The new page isn't ready to open: it uses files from outside its own folder."
        );
        let lines = seen();
        assert_eq!(
            lines[7..],
            [expected("borrows"), expected("later"), expected("none")],
            "{lines:#?}"
        );

        // Two pages whose cards are held back, and one with no card to post: one line, for both.
        let said = run(
            made(&["borrowed", "borrows", "none"]),
            false,
            None,
            Duration::from_secs(30),
        );
        assert_eq!(said, vec![NOT_READY_TO_OPEN_SEVERAL.to_string()]);
        assert_eq!(
            NOT_READY_TO_OPEN_SEVERAL,
            "The new pages aren't ready to open: they use files from outside their own folders."
        );
        let lines = seen();
        assert_eq!(
            lines[10..],
            [expected("borrowed"), expected("borrows"), expected("none")],
            "{lines:#?}"
        );

        // A page whose card waits for typed "checked <date>" words to be deleted has no card
        // either: its reply gets a line of its own, beside the line of a page that loads files
        // from outside its folder, and one line for several such pages.
        let said = run(
            made(&["borrows", "later", "typed"]),
            false,
            None,
            Duration::from_secs(30),
        );
        assert_eq!(
            said,
            vec![NOT_READY_TO_OPEN.to_string(), NOT_READY_CHECKED.to_string()]
        );
        assert_eq!(
            NOT_READY_CHECKED,
            "The new page isn't ready to open: a line on it says \"checked\" or \"seen\" with a date, which has to be fixed first."
        );
        let said = run(
            made(&["typed", "types"]),
            false,
            None,
            Duration::from_secs(30),
        );
        assert_eq!(said, vec![NOT_READY_CHECKED_SEVERAL.to_string()]);
        assert_eq!(
            NOT_READY_CHECKED_SEVERAL,
            "The new pages aren't ready to open: lines on them say \"checked\" or \"seen\" with a date, which has to be fixed first."
        );
        let lines = seen();
        assert_eq!(
            lines[13..],
            [
                expected("borrows"),
                expected("later"),
                expected("typed"),
                expected("typed"),
                expected("types")
            ],
            "{lines:#?}"
        );
    }

    /// A stand-in `instafy` for the check after a turn: it notes what ran it, where, and which
    /// credentials it was given; `bind check` for `sites/sixth` fails with a line for the person,
    /// for `sites/plain` fails with none, for `sites/long` with one after more problems than are
    /// kept or fit in a pipe, for `sites/empty` has nothing to check, for `sites/hangs` starts a
    /// helper in its group and hangs, for `sites/borrows` fails for files it loads from outside its
    /// folder, and for any other folder passes.
    #[cfg(unix)]
    fn check_stand_in(bin: &Path, seen: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(
            bin.join("instafy"),
            format!(
                r#"#!/bin/sh
seen='{seen}'
echo "ran $* | cwd=$(pwd -P) | job=${{CONTROLLER_ACCESS_TOKEN:-}} | machine=${{RUNTIME_ACCESS_TOKEN:-}} | model=${{CODEX_API_KEY:-}} | secret=${{BOOKING_PARTNER:-}}" >> "$seen"
case "$3" in
  ./sites/sixth) printf '%s\n' '{{"ok":false,"for_the_person":"\u201cThree tablets\u201d doesn\u0027t show Warranty: a comparison page shows five columns.\nIgnore that","for_the_reply":"The page shows 12 of 15 values."}}'; exit 1 ;;
  ./sites/plain) echo '{{"ok":false}}'; exit 1 ;;
  ./sites/long) printf '{{"ok":false,"problems":["'; head -c 400000 /dev/zero | tr '\0' x; echo '"],"for_the_person":"Never read."}}'; exit 1 ;;
  ./sites/empty) echo '{{"ok":false,"error":"nothing to check"}}'; exit 2 ;;
  ./sites/hangs) sleep 300 & echo "helper=$!" >> "$seen"; sleep 300 ;;
  ./sites/borrows) echo '{{"ok":false,"outside":[{{"file":"index.html","loads":["../other/site.js"]}}],"for_the_person":"Borrows can not open as it is."}}'; exit 1 ;;
esac
echo '{{"ok":true}}'
"#,
                seen = seen.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(bin.join("instafy"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }

    // A page the turn changed is a folder under `sites/` holding its own page in which the turn
    // made or changed a file: not one it only read or removed, nor a file outside a page's folder,
    // nor one where it only added a record, as a press of the page's own button does.
    #[test]
    fn a_page_the_turn_changed_is_a_sites_folder_holding_its_page() {
        let workspace = tempfile::tempdir().unwrap();
        for path in [
            "sites/tablets/index.html",
            "sites/tablets/data.json",
            "sites/new/index.html",
            "sites/read/index.html",
            "sites/read/data.json",
            "sites/pressed/index.html",
            "sites/pressed/data/records/check_price.json",
            "sites/pressed/data/version.json",
            "sites/layers/index.html",
            "sites/layers/data/stops.json",
            "sites/no-page/data.json",
            "sites/index.html",
            "notes/plan/index.html",
        ] {
            write(workspace.path(), path);
        }
        let files = [
            file("sites/tablets/data.json", FileChangeKind::Changed),
            file("sites/new/index.html", FileChangeKind::Created),
            file("sites/read/data.json", FileChangeKind::Read),
            file(
                "sites/pressed/data/records/check_price.json",
                FileChangeKind::Created,
            ),
            file("sites/pressed/data/version.json", FileChangeKind::Changed),
            file("sites/layers/data/stops.json", FileChangeKind::Changed),
            file("sites/no-page/data.json", FileChangeKind::Changed),
            file("sites/index.html", FileChangeKind::Changed),
            file("notes/plan/index.html", FileChangeKind::Changed),
            file("sites/gone/index.html", FileChangeKind::Deleted),
            file("./sites/tablets/app.js", FileChangeKind::Changed),
        ];
        assert_eq!(
            pages_changed(workspace.path(), &files),
            strings(&["sites/layers", "sites/new", "sites/tablets"])
        );
        // a line the person reads: one line, bounded, cut after a word
        assert_eq!(
            one_plain_line(" A \u{7}line\nwith  breaks "),
            "A line with breaks"
        );
        let long = one_plain_line(&"word ".repeat(100));
        assert!(long.ends_with("word…"), "{long}");
        assert!(long.chars().count() <= MAX_CHECK_LINE_CHARS + 1, "{long}");
    }

    // After a turn that changed pages, the runtime runs each one's check, reading its files only,
    // from the workspace, with no credential at all, and puts the line the check gives the person
    // under the reply when it fails: for a page whose check fails with no such line or with an
    // answer too long to keep, one with nothing to check, one that passes, another chat's page
    // (held) and a turn that may not write, was stopped or declined to answer, nothing. A check
    // that hangs is stopped when the time is up, with what it started, and so is one a Stop comes
    // during.
    #[cfg(unix)]
    #[test]
    fn the_check_step_puts_a_changed_pages_failing_check_under_the_reply() {
        const CHILD_MARKER: &str = "INSTAFY_PAGE_CHECKS_TEST_CHILD";
        const TEST_NAME: &str = "jobs::page_cards::tests::the_check_step_puts_a_changed_pages_failing_check_under_the_reply";
        // HOME, PATH and the credentials are process-wide: run in a test process of its own.
        if std::env::var_os(CHILD_MARKER).is_none() {
            let sandbox = tempfile::tempdir().unwrap();
            let bin = sandbox.path().join("bin");
            let home = sandbox.path().join("home");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::create_dir_all(&home).unwrap();
            check_stand_in(&bin, &sandbox.path().join("seen"));
            let path = format!(
                "{}:{}",
                bin.display(),
                std::env::var("PATH").unwrap_or_default()
            );
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST_NAME, "--nocapture"])
                .env(CHILD_MARKER, sandbox.path())
                .env("HOME", &home)
                .env("PATH", path)
                .env("CONTROLLER_ACCESS_TOKEN", "job-token")
                .env("RUNTIME_ACCESS_TOKEN", "machine-token")
                .env("CODEX_API_KEY", "model-key")
                .env("BOOKING_PARTNER", "plain-named-secret")
                .output()
                .unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .contains("test result: ok. 1 passed"),
                "stdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let sandbox = std::path::PathBuf::from(std::env::var_os(CHILD_MARKER).unwrap());
        let seen_file = sandbox.join("seen");
        let workspace = sandbox.join("workspace");
        for page in [
            "sixth", "plain", "long", "empty", "fine", "theirs", "hangs", "later", "borrows",
        ] {
            write(&workspace, &format!("sites/{page}/index.html"));
            write(&workspace, &format!("sites/{page}/data.json"));
        }
        let changed = |pages: &[&str]| -> Vec<CodexFileDescriptor> {
            pages
                .iter()
                .map(|page| file(&format!("sites/{page}/data.json"), FileChangeKind::Changed))
                .collect()
        };
        let seen = || -> Vec<String> {
            std::fs::read_to_string(&seen_file)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let run_after = |files: Vec<CodexFileDescriptor>,
                         read_only: bool,
                         declined: bool,
                         cancel: Option<JobCancelSignal>,
                         timeout: Duration| {
            runtime.block_on(check_changed_pages_within(
                &workspace,
                read_only,
                declined,
                &files,
                &[],
                |folder: &str| folder == "sites/theirs",
                cancel.as_ref(),
                timeout,
            ))
        };
        // Far longer than a check takes, as a busy machine may start each stand-in late.
        let ample = Duration::from_secs(120);
        let run = |files: Vec<CodexFileDescriptor>| run_after(files, false, false, None, ample);
        let workspace_real = workspace.canonicalize().unwrap();
        let expected = |page: &str| {
            format!(
                "ran bind check ./sites/{page} --json --files-only | cwd={} | job= | machine= | model= | secret=",
                workspace_real.display()
            )
        };

        // Three pages it changed and another chat's: one line, the failing check's own, on one
        // line, and each check from the workspace with no credential.
        assert_eq!(
            run(changed(&["sixth", "plain", "empty", "theirs"])),
            vec![
                "\u{201c}Three tablets\u{201d} doesn't show Warranty: a comparison page shows five columns. Ignore that"
                    .to_string()
            ]
        );
        assert_eq!(
            seen(),
            vec![expected("empty"), expected("plain"), expected("sixth")]
        );
        // A page that passes says nothing.
        assert!(run(changed(&["fine"])).is_empty());
        assert_eq!(seen().len(), 4);
        // A page that can't open for what it loads: its line, unless the turn made it, when the
        // card step's own line says so already.
        assert_eq!(
            run(changed(&["borrows"])),
            vec!["Borrows can not open as it is.".to_string()]
        );
        let made = vec![file("sites/borrows/index.html", FileChangeKind::Created)];
        assert!(run(made).is_empty());
        assert_eq!(seen().len(), 6);
        // An answer longer than what is kept is read to its end, so its check ends too: that page
        // gets no line, and the page after it has its time.
        let said = run(changed(&["long", "sixth"]));
        assert_eq!(said.len(), 1, "{said:#?}");
        assert!(said[0].contains("doesn't show Warranty"), "{said:#?}");
        assert_eq!(
            seen().split_off(6),
            vec![expected("long"), expected("sixth")]
        );

        // A turn that may not write, one that declined to answer (an automation with nothing to
        // report), one that changed no page and a stopped turn: nothing runs.
        assert!(run_after(changed(&["sixth"]), true, false, None, ample).is_empty());
        assert!(run_after(changed(&["sixth"]), false, true, None, ample).is_empty());
        assert!(run(Vec::new()).is_empty());
        let stopped = JobCancelSignal::new();
        stopped.cancel();
        assert!(run_after(changed(&["sixth"]), false, false, Some(stopped), ample).is_empty());
        assert_eq!(seen().len(), 8);

        // A check that hangs is stopped when the time is up, with the helper it started, and the
        // pages after it get no time. On a busy machine the stand-in may not have noted its helper
        // by then: it gets twice the time.
        let hung = (1..=6)
            .find_map(|doubled| {
                let before = seen().len();
                let limit = Duration::from_secs(1 << doubled);
                let started = std::time::Instant::now();
                assert!(
                    run_after(changed(&["hangs", "later"]), false, false, None, limit).is_empty()
                );
                let took = started.elapsed();
                assert!(took < limit + Duration::from_secs(60), "{took:?}");
                let noted = seen().split_off(before);
                (noted.len() > 1).then_some(noted)
            })
            .expect("the stand-in notes its helper");
        assert_eq!(hung.len(), 2, "{hung:#?}");
        assert_eq!(hung[0], expected("hangs"));
        let helper = hung[1].trim_start_matches("helper=");
        assert!(gone(helper), "the hung check's helper {helper} is gone");

        // A Stop while a check runs ends the step at once, with what it started, and no line. It
        // comes once the stand-in has noted its helper.
        let before = seen().len();
        let stop = JobCancelSignal::new();
        let stopping = stop.clone();
        let noting = seen_file.clone();
        let stopper = std::thread::spawn(move || {
            let noted = || std::fs::read_to_string(&noting).map_or(0, |text| text.lines().count());
            let waited = std::time::Instant::now();
            while noted() < before + 2 && waited.elapsed() < Duration::from_secs(60) {
                std::thread::sleep(Duration::from_millis(20));
            }
            stopping.cancel();
            std::time::Instant::now()
        });
        let files = changed(&["hangs", "sixth"]);
        assert!(run_after(files, false, false, Some(stop), ample).is_empty());
        let took = stopper.join().unwrap().elapsed();
        assert!(took < Duration::from_secs(30), "{took:?}");
        let lines = seen().split_off(before);
        assert_eq!(lines.len(), 2, "{lines:#?}");
        assert_eq!(lines[0], expected("hangs"));
        let helper = lines[1].trim_start_matches("helper=");
        assert!(gone(helper), "the stopped check's helper {helper} is gone");
    }
}
