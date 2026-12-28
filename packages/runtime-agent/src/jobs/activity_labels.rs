//! The plain-language label of a step in a chat turn (docs/Chat-Activity.md).
//!
//! Every command, tool call, web search, file edit and runtime status a turn streams gets an
//! `activity` in its message metadata when the runtime knows what the step is: "Looking up
//! places" while it runs, "looked up 14 places" once the turn is done. The controller checks it
//! and lifts it to the message's top level, and Studio aggregates a turn's labels into one line.
//!
//! Labels come from trusted data only, in this order:
//! 1. a command an installed skill pack declares in `bin`, labelled in its `activity`
//!    (`skill_packs::activity`);
//! 2. Instafy's own CLI (`instafy web read`, `instafy preview open`, ...);
//! 3. a few common tools (installs, tests, builds, `git clone`);
//! 4. a command made only of looks around the workspace (`pwd`, `ls`, `cat`, `rg --files`, a
//!    `--help`, the runtime's own memory script `python AGENTS.py`) is marked as such, and Studio
//!    leaves it off the line;
//! 5. anything else gets no label, and Studio counts it ("Ran 3 commands").
//!
//! Only a command's argv is read: never its output, its exit text or the workspace. A script is
//! parsed with tree-sitter-bash (the parser Codex's own command checks use); a script that does
//! not parse cleanly, or is over [`MAX_SCRIPT_BYTES`], gets no label. Command and process
//! substitutions, `eval`-like text and here-documents are never looked inside, and a `case`
//! body is skipped. A label is never built from anything but a count.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use runtime_contracts::chat_activity::{ACTIVITY_VERSION, MAX_ALSO, check_activity};
use serde_json::{Value as JsonValue, json};
use tree_sitter::Node;

use crate::skill_packs::activity::{
    ActivityLabel, ActivityRole, DoneLabel, PackActivity, installed_pack_activities,
};

/// Scripts longer than this get no label.
pub const MAX_SCRIPT_BYTES: usize = 16 * 1024;
/// How deep `bash -c '<script>'` inside a script is followed.
const MAX_NESTED_SHELLS: usize = 2;
pub(crate) const SHELLS: &[&str] = &["bash", "sh", "zsh", "dash"];
pub(crate) const SHELL_SCRIPT_FLAGS: &[&str] = &["-c", "-lc", "-cl"];
const BROWSER_MCP_SERVERS: &[&str] = &[
    "instafy_shared_browser",
    "instafy_personal_browser",
    "instafy_local_browser",
];

/// A label from the runtime's own tables.
struct BuiltinLabel {
    key: &'static str,
    role: ActivityRole,
    live: &'static str,
    done: Option<BuiltinDone>,
}

enum BuiltinDone {
    Single(&'static str),
    Counted {
        one: &'static str,
        other: &'static str,
        some: &'static str,
    },
}

const fn counted(
    one: &'static str,
    other: &'static str,
    some: &'static str,
) -> Option<BuiltinDone> {
    Some(BuiltinDone::Counted { one, other, some })
}

const fn single(text: &'static str) -> Option<BuiltinDone> {
    Some(BuiltinDone::Single(text))
}

const WEB_READ: BuiltinLabel = BuiltinLabel {
    key: "instafy/web-read",
    role: ActivityRole::Content,
    live: "Reading pages",
    done: counted("read a page", "read {n} pages", "read pages"),
};
// Every web search: `instafy web search`, whose query and count the room keeps and never its
// results, and the AI's own search ([`web_search_activity`]). One label, so Studio, which counts a
// turn's steps by their label's key, says a turn that used both searched the web once, counted.
const WEB_SEARCH: BuiltinLabel = BuiltinLabel {
    key: "instafy/web-search",
    role: ActivityRole::Content,
    live: "Searching the web",
    done: counted(
        "searched the web",
        "searched the web {n} times",
        "searched the web",
    ),
};
// Quiet: the preview card already says the preview opened. Studio names it as the turn's result
// only when no other step of the turn finished (docs/Chat-Activity.md). Its `done` is the step's
// past tense in Details.
const PREVIEW_OPEN: BuiltinLabel = BuiltinLabel {
    key: "instafy/preview-open",
    role: ActivityRole::Quiet,
    live: "Opening the preview",
    done: single("opened a preview"),
};
const PREVIEW_CHECK: BuiltinLabel = BuiltinLabel {
    key: "instafy/preview-check",
    role: ActivityRole::Quiet,
    live: "Checking the page",
    done: single("checked the page"),
};
// Stopping a site is what the turn did: "Stopped the preview".
const PREVIEW_CLOSE: BuiltinLabel = BuiltinLabel {
    key: "instafy/preview-close",
    role: ActivityRole::Outcome,
    live: "Stopping the preview",
    done: single("stopped the preview"),
};
const BIND: BuiltinLabel = BuiltinLabel {
    key: "instafy/bind",
    role: ActivityRole::Content,
    live: "Setting up the site",
    done: single("set up the site"),
};
const TUNNEL: BuiltinLabel = BuiltinLabel {
    key: "instafy/tunnel",
    role: ActivityRole::Content,
    live: "Making a public link",
    done: single("made a public link"),
};
const CONVERSATION_SEARCH: BuiltinLabel = BuiltinLabel {
    key: "instafy/conversation-search",
    role: ActivityRole::Content,
    live: "Searching earlier chats",
    done: single("searched earlier chats"),
};
const SAVED_SETTINGS: BuiltinLabel = BuiltinLabel {
    key: "instafy/settings",
    role: ActivityRole::Quiet,
    live: "Checking saved settings",
    done: single("checked saved settings"),
};
const INSTALL: BuiltinLabel = BuiltinLabel {
    key: "builtin/install",
    role: ActivityRole::Content,
    live: "Installing packages",
    done: single("installed packages"),
};
const TESTS: BuiltinLabel = BuiltinLabel {
    key: "builtin/test",
    role: ActivityRole::Content,
    live: "Running tests",
    done: single("ran tests"),
};
const BUILD: BuiltinLabel = BuiltinLabel {
    key: "builtin/build",
    role: ActivityRole::Content,
    live: "Building",
    done: single("built the project"),
};
const CLONE: BuiltinLabel = BuiltinLabel {
    key: "builtin/clone",
    role: ActivityRole::Content,
    live: "Copying a repository",
    done: single("copied a repository"),
};
const FILE_EDIT: BuiltinLabel = BuiltinLabel {
    key: "builtin/edit",
    role: ActivityRole::Content,
    live: "Editing files",
    done: counted("edited a file", "edited {n} files", "edited files"),
};
const MAC_WINDOW: BuiltinLabel = BuiltinLabel {
    key: "tool/mac-window",
    role: ActivityRole::Content,
    live: "Using the approved Mac window",
    done: single("used the approved Mac window"),
};
const BROWSER: BuiltinLabel = BuiltinLabel {
    key: "browser/use",
    role: ActivityRole::Content,
    live: "Using the browser",
    done: single("used the browser"),
};
// A Shared Browser step that names its site (shared_browser_activity): "Searching
// visitlisboa.com", then "searched visitlisboa.com". Studio groups them by key and host, and
// counts distinct `pageKey`s for pages read.
const BROWSER_OPEN: BuiltinLabel = BuiltinLabel {
    key: "browser/open",
    role: ActivityRole::Content,
    live: "Opening {host}",
    done: counted(
        "opened {host}",
        "opened {n} pages on {host}",
        "opened pages on {host}",
    ),
};
const BROWSER_READ: BuiltinLabel = BuiltinLabel {
    key: "browser/read",
    role: ActivityRole::Content,
    live: "Reading {host}",
    done: counted(
        "read a page on {host}",
        "read {n} pages on {host}",
        "read pages on {host}",
    ),
};
const BROWSER_SEARCH: BuiltinLabel = BuiltinLabel {
    key: "browser/search",
    role: ActivityRole::Content,
    live: "Searching {host}",
    done: counted(
        "searched {host}",
        "searched {host} {n} times",
        "searched {host}",
    ),
};
// Typing into a field and choosing an option: filling in a form. A form's typing read "Browsed
// httpbin.org ×8" in Details (a local test, Nov 5). Quiet as browsing is: the line names the pages
// and searches it leads to.
const BROWSER_FILL: BuiltinLabel = BuiltinLabel {
    key: "browser/fill",
    role: ActivityRole::Quiet,
    live: "Filling in a form on {host}",
    done: single("filled in a form on {host}"),
};
// Typing into a site's own search box, before it is sent (`shared_browser_activity::
// types_into_a_search_box`): the search it is, as the person would say it. Read as filling in a
// form, typing a product's name into a shop's search read "Filling in a form on <site>" (a local
// test, Nov 19). Quiet as filling in a form is: the line names the search once it is sent.
const BROWSER_SEARCH_TYPING: BuiltinLabel = BuiltinLabel {
    key: "browser/search-typing",
    role: ActivityRole::Quiet,
    live: "Searching {host}",
    done: single("typed a search on {host}"),
};
// Clicks, other keys, sending a form that is not a search, scrolling, tabs and status: the line
// names the pages and searches they lead to, not each step.
const BROWSER_BROWSE: BuiltinLabel = BuiltinLabel {
    key: "browser/browse",
    role: ActivityRole::Quiet,
    live: "Browsing {host}",
    done: single("browsed {host}"),
};
// A step the browser refused because it is the person's own (the controller's `refused`, kept
// by shared_browser_activity): Details names it for what it was, "Tried accepting cookies on
// metrodoporto.pt", not "Tried browsing metrodoporto.pt". It never happens, so it has no done
// form, and the line never names it.
const BROWSER_REFUSED_CONSENT: BuiltinLabel = BuiltinLabel {
    key: "browser/refused/consent",
    role: ActivityRole::Quiet,
    live: "Accepting cookies on {host}",
    done: None,
};
const BROWSER_REFUSED_SIGN_IN: BuiltinLabel = BuiltinLabel {
    key: "browser/refused/sign-in",
    role: ActivityRole::Quiet,
    live: "Signing in on {host}",
    done: None,
};
const BROWSER_REFUSED_UPLOAD: BuiltinLabel = BuiltinLabel {
    key: "browser/refused/upload",
    role: ActivityRole::Quiet,
    live: "Choosing a file on {host}",
    done: None,
};
const BROWSER_REFUSED_SECRET: BuiltinLabel = BuiltinLabel {
    key: "browser/refused/secret",
    role: ActivityRole::Quiet,
    live: "Showing a password or key on {host}",
    done: None,
};
const BROWSER_REFUSED_PRIVATE: BuiltinLabel = BuiltinLabel {
    key: "browser/refused/private",
    role: ActivityRole::Quiet,
    live: "Entering private details on {host}",
    done: None,
};
// What the browser did on its own during a step (the controller's `declined`, kept by
// shared_browser_activity): it declined the page's cookie banner. It rides along with the step's
// own label, Details lists it after the step ("Declined cookies on frame.work"), and the line never
// names it.
const BROWSER_DECLINED_COOKIES: BuiltinLabel = BuiltinLabel {
    key: "browser/declined-cookies",
    role: ActivityRole::Quiet,
    live: "Declining cookies on {host}",
    done: single("declined cookies on {host}"),
};
const TOOL: BuiltinLabel = BuiltinLabel {
    key: "tool/use",
    role: ActivityRole::Content,
    live: "Using a tool",
    done: counted("used a tool", "used {n} tools", "used tools"),
};
// A read or search of files by the person's own Claude Code in a local-engine turn (`Read`,
// `Grep`, `Glob`): a look around the folder, which Studio leaves off the line as it does a
// command made only of looks. Its `done` is the step's past tense in Details.
const FILE_LOOK: BuiltinLabel = BuiltinLabel {
    key: "builtin/look",
    role: ActivityRole::Quiet,
    live: "Looking through files",
    done: single("looked through files"),
};
const SAVING: BuiltinLabel = BuiltinLabel {
    key: "runtime/save",
    role: ActivityRole::Quiet,
    live: "Saving your changes",
    done: None,
};
// The words Studio uses for every retry Instafy makes by itself.
const RETRYING: BuiltinLabel = BuiltinLabel {
    key: "runtime/retry",
    role: ActivityRole::Quiet,
    live: "Trying again",
    done: None,
};
// A retry for evidence an answer lacked (a command the routing step asked the turn to run). The
// person has no reason to see it: to them the turn is still at work, and its line says so.
const EVIDENCE_RETRY: BuiltinLabel = BuiltinLabel {
    key: "runtime/evidence-retry",
    role: ActivityRole::Quiet,
    live: "Working",
    done: None,
};
// A command made only of looks around the workspace: where it is, what is there, what a file
// says, how a command is used. Studio never counts it on the line, so a turn that only looked
// and answered (or posted a card) has no line. Its words are an unlabelled command's, so its
// row in Details reads as before.
const PLUMBING: BuiltinLabel = BuiltinLabel {
    key: "builtin/plumbing",
    role: ActivityRole::Quiet,
    live: "Running a command",
    done: single("ran a command"),
};
/// Programs that only print what is there and change nothing. Anything written to a file
/// (`echo hi > a.html`) is not a look; see [`Matcher::visit`].
pub(crate) const LOOK_PROGRAMS: &[&str] = &[
    "pwd", "ls", "cat", "head", "tail", "wc", "rg", "grep", "find", "cd", "echo", "printf", "true",
    "test", "[", "sleep", "which", "stat", "realpath", "dirname", "basename",
];
/// Programs that run the runtime's own memory script (`python AGENTS.py`), which only prints
/// the workspace's memory: the start of a `/learn` turn, as its prompt tells the model, or of a
/// turn whose space still holds an edited memory file that says so.
const MEMORY_SCRIPT_PROGRAMS: &[&str] = &["python", "python3"];
/// `find` options that act on what it finds: deleting, running a command, writing a file.
const FIND_ACTIONS: &[&str] = &[
    "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls",
];

/// A label found for a step, from a pack or from the runtime's tables.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Found {
    key: String,
    role: ActivityRole,
    live: String,
    done: Option<JsonValue>,
    success_only: bool,
    /// How many times it ran; `None` when that is not known (inside a loop).
    count: Option<u64>,
    /// The step's exit status is not this command's (`result: "unknown"`): it ran before the
    /// script's last command and is not joined to it with `&&` (`uw cite …; uw add-point …`
    /// exits as the add-point did), runs in the background, in a condition or in a loop that
    /// may never have run. Studio then neither ticks nor counts it.
    result_unknown: bool,
}

impl Found {
    fn builtin(label: &BuiltinLabel, count: Option<u64>) -> Self {
        let done = label.done.as_ref().map(|done| match done {
            BuiltinDone::Single(text) => JsonValue::from(*text),
            BuiltinDone::Counted { one, other, some } => {
                json!({ "one": one, "other": other, "some": some })
            }
        });
        Self {
            key: label.key.to_string(),
            role: label.role,
            live: label.live.to_string(),
            done,
            success_only: false,
            count,
            result_unknown: false,
        }
    }

    fn pack(pack: &PackActivity, bin: &str, subcommand: &str, label: &ActivityLabel) -> Self {
        Self {
            key: format!("pack/{}/{bin}/{subcommand}", pack.pack),
            role: label.role,
            live: label.live.clone(),
            done: label.done.as_ref().map(DoneLabel::to_json),
            success_only: label.success_only,
            count: Some(1),
            result_unknown: false,
        }
    }

    fn entry_json(&self) -> serde_json::Map<String, JsonValue> {
        let mut entry = serde_json::Map::new();
        entry.insert("key".into(), JsonValue::from(self.key.as_str()));
        entry.insert("role".into(), JsonValue::from(self.role.as_str()));
        entry.insert("live".into(), JsonValue::from(self.live.as_str()));
        if let Some(done) = &self.done {
            entry.insert("done".into(), done.clone());
        }
        entry.insert(
            "count".into(),
            self.count.map_or(JsonValue::Null, JsonValue::from),
        );
        if self.success_only {
            entry.insert("when".into(), JsonValue::from("success"));
        }
        if self.result_unknown {
            entry.insert("result".into(), JsonValue::from("unknown"));
        }
        entry
    }
}

/// What a command's simple commands were, as the matcher read them.
#[derive(Default)]
struct Scan {
    /// The labelled ones, in the order they run.
    found: Vec<Found>,
    /// The ones that only looked around the workspace.
    looks: Vec<Found>,
    /// Something else ran: an unknown command, a file written, a substitution, or a script or
    /// construct this never reads.
    other: bool,
    /// The last thing the step runs is a labelled command, alone: nothing runs after it, and no
    /// other command shares its pipeline. Its exit status is then the step's whenever it ran,
    /// also when that is not 0, where `&&` and `set -e` only say that it exited 0 when the step
    /// did (`instafy web search … > r.json && jq … r.json` exits as jq did).
    ends_labelled: bool,
    /// Every command it read ([`script_commands`]).
    commands: Vec<Vec<Word>>,
}

impl Scan {
    /// The step's `activity`: its labels; else, when it only looked around, that it did.
    fn activity(self) -> Option<JsonValue> {
        if !self.found.is_empty() {
            return activity_json(self.found);
        }
        if self.other {
            return None;
        }
        activity_json(self.looks)
    }
}

/// The step's `activity`: the first label and up to [`MAX_ALSO`] further distinct ones, each
/// counted. `None` when nothing is labelled or the result breaks a label rule. A label is two
/// entries when the step's exit status is the result of some of its commands and not of the
/// others (`uw cite A; uw cite B`), and when more entries are found than fit, those the exit
/// status is the result of stay.
fn activity_json(found: Vec<Found>) -> Option<JsonValue> {
    let mut merged: Vec<Found> = Vec::new();
    for item in found {
        match merged.iter_mut().find(|existing| {
            existing.key == item.key && existing.result_unknown == item.result_unknown
        }) {
            Some(existing) => {
                existing.count = match (existing.count, item.count) {
                    (Some(a), Some(b)) => Some(a.saturating_add(b)),
                    _ => None,
                }
            }
            None => merged.push(item),
        }
    }
    let room = 1 + MAX_ALSO;
    if merged.len() > room {
        let mut known_room = merged
            .iter()
            .filter(|item| !item.result_unknown)
            .count()
            .min(room);
        let mut unknown_room = room - known_room;
        merged.retain(|item| {
            let left = if item.result_unknown {
                &mut unknown_room
            } else {
                &mut known_room
            };
            let kept = *left > 0;
            *left = left.saturating_sub(1);
            kept
        });
    }
    let mut items = merged.into_iter();
    let first = items.next()?;
    let mut activity = serde_json::Map::new();
    activity.insert("v".into(), JsonValue::from(ACTIVITY_VERSION));
    activity.extend(first.entry_json());
    let also: Vec<JsonValue> = items
        .take(MAX_ALSO)
        .map(|item| JsonValue::Object(item.entry_json()))
        .collect();
    activity.insert("also".into(), JsonValue::Array(also));
    check_activity(&JsonValue::Object(activity))
}

/// A shell word as the script spells it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Word {
    /// The word with quotes removed and any `$NAME` / `${NAME}` left as written.
    pub(crate) text: String,
    /// Contains a parameter expansion: its value is only known when the shell runs it.
    dynamic: bool,
    /// Contains a command or process substitution, or a construct that is never looked inside.
    opaque: bool,
    /// Where the literal text after the last expansion starts in `text`.
    literal_tail: usize,
}

impl Word {
    fn literal(text: &str) -> Self {
        Self {
            text: text.to_string(),
            dynamic: false,
            opaque: false,
            literal_tail: 0,
        }
    }

    /// The word's exact value, when it has one.
    pub(crate) fn exact(&self) -> Option<&str> {
        (!self.dynamic && !self.opaque).then_some(self.text.as_str())
    }

    /// The literal end of the word (all of it when it has no expansion).
    fn tail(&self) -> Option<&str> {
        (!self.opaque).then(|| &self.text[self.literal_tail..])
    }
}

fn node_text<'s>(node: Node<'_>, src: &'s str) -> &'s str {
    node.utf8_text(src.as_bytes()).unwrap_or_default()
}

/// Characters that make a bare word mean something other than its spelling.
fn bare_word_is_literal(text: &str) -> bool {
    !text.starts_with('=')
        && !text.contains(['{', '}', '*', '?', '[', ']', '\\', '~', '^', '#', '$', '`'])
}

fn shell_word(node: Node<'_>, src: &str) -> Word {
    let opaque = || Word {
        text: node_text(node, src).to_string(),
        dynamic: true,
        opaque: true,
        literal_tail: 0,
    };
    match node.kind() {
        "word" | "number" => {
            let text = node_text(node, src);
            let mut cursor = node.walk();
            if node.named_children(&mut cursor).next().is_some() || !bare_word_is_literal(text) {
                return opaque();
            }
            Word::literal(text)
        }
        "raw_string" => {
            let text = node_text(node, src);
            match text
                .strip_prefix('\'')
                .and_then(|text| text.strip_suffix('\''))
            {
                Some(inner) => Word::literal(inner),
                None => opaque(),
            }
        }
        "simple_expansion" | "expansion" => {
            let text = node_text(node, src).to_string();
            let tail = text.len();
            Word {
                text,
                dynamic: true,
                opaque: false,
                literal_tail: tail,
            }
        }
        "string" => {
            let mut word = Word::literal("");
            let mut cursor = node.walk();
            for part in node.named_children(&mut cursor) {
                let part_word = match part.kind() {
                    "string_content" => {
                        let text = node_text(part, src);
                        if text.contains(['\\', '`', '$']) {
                            return opaque();
                        }
                        Word::literal(text)
                    }
                    "simple_expansion" | "expansion" => shell_word(part, src),
                    _ => return opaque(),
                };
                append_word(&mut word, part_word);
            }
            word
        }
        "concatenation" => {
            let mut word = Word::literal("");
            let mut cursor = node.walk();
            for part in node.named_children(&mut cursor) {
                let part_word = shell_word(part, src);
                if part_word.opaque {
                    return opaque();
                }
                append_word(&mut word, part_word);
            }
            word
        }
        _ => opaque(),
    }
}

fn append_word(word: &mut Word, part: Word) {
    let offset = word.text.len();
    word.text.push_str(&part.text);
    if part.dynamic {
        word.dynamic = true;
        word.literal_tail = offset + part.literal_tail;
    }
    word.opaque |= part.opaque;
}

pub(crate) fn basename(program: &str) -> &str {
    program.rsplit('/').next().unwrap_or(program)
}

/// Whether `path` ends in `suffix` at a path boundary.
fn ends_with_path(path: &str, suffix: &str) -> bool {
    path.strip_suffix(suffix)
        .is_some_and(|before| before.is_empty() || before.ends_with('/'))
}

/// The first argument that is not an option, from `start`.
fn first_operand(words: &[Word], start: usize) -> Option<(usize, &Word)> {
    words
        .iter()
        .enumerate()
        .skip(start)
        .find(|(_, word)| !word.text.starts_with('-'))
}

fn is_http_url(text: &str) -> bool {
    reqwest::Url::parse(text).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some_and(|host| !host.is_empty())
    })
}

/// What the labels are matched against: the installed packs' commands.
struct Matcher<'a> {
    packs: &'a [PackActivity],
    /// Shell functions the script defines that run a pack command: name to (pack index, bin).
    aliases: HashMap<String, (usize, String)>,
    /// Other shell functions the script defines: a call runs the function, not a command.
    shadowed: HashSet<String>,
}

impl<'a> Matcher<'a> {
    fn new(packs: &'a [PackActivity]) -> Self {
        Self {
            packs,
            aliases: HashMap::new(),
            shadowed: HashSet::new(),
        }
    }

    fn bin_by_name(&self, name: &str) -> Option<(usize, String)> {
        if let Some(alias) = self.aliases.get(name) {
            return Some(alias.clone());
        }
        if self.shadowed.contains(name) {
            return None;
        }
        self.packs
            .iter()
            .enumerate()
            .find(|(_, pack)| pack.bins.contains_key(name))
            .map(|(index, _)| (index, name.to_string()))
    }

    /// A path that ends in `<pack>/<entry>` of an installed pack, or in the space launcher
    /// `.agents/skills/<pack>/<space_path>`.
    fn bin_by_path(&self, word: &Word) -> Option<(usize, String)> {
        let tail = word.tail()?;
        for (index, pack) in self.packs.iter().enumerate() {
            for (bin, entry) in &pack.bins {
                if ends_with_path(tail, &format!("{}/{entry}", pack.pack)) {
                    return Some((index, bin.clone()));
                }
            }
            if let Some((space_path, bin)) = &pack.launcher {
                if ends_with_path(tail, &format!(".agents/skills/{}/{space_path}", pack.pack)) {
                    return Some((index, bin.clone()));
                }
            }
        }
        None
    }

    /// The pack command `words` runs and where its arguments start: `uw …`, an alias,
    /// `<path to the entry> …` or `node [options] <path to the entry> …`.
    fn pack_command(&self, words: &[Word]) -> Option<(usize, String, usize)> {
        let program = words.first()?;
        if let Some(name) = program.exact() {
            if let Some((pack, bin)) = self.bin_by_name(basename(name)) {
                return Some((pack, bin, 1));
            }
            if matches!(basename(name), "node" | "nodejs") {
                let mut index = 1;
                while let Some(option) = words.get(index).and_then(Word::exact) {
                    if !option.starts_with('-') {
                        break;
                    }
                    // Inline code or stdin is never a pack command.
                    if matches!(option, "-" | "-e" | "-p" | "--eval" | "--print")
                        || option.starts_with("--eval=")
                        || option.starts_with("--print=")
                    {
                        return None;
                    }
                    let takes_value = matches!(
                        option,
                        "-r" | "--require"
                            | "--import"
                            | "--loader"
                            | "--experimental-loader"
                            | "-C"
                            | "--conditions"
                    );
                    index += if takes_value { 2 } else { 1 };
                }
                let script = words.get(index)?;
                let (pack, bin) = self.bin_by_path(script)?;
                return Some((pack, bin, index + 1));
            }
        }
        let (pack, bin) = self.bin_by_path(program)?;
        Some((pack, bin, 1))
    }

    fn pack_label(&self, words: &[Word]) -> Option<Found> {
        let (pack_index, bin, rest) = self.pack_command(words)?;
        let pack = &self.packs[pack_index];
        let labels = pack.labels.get(&bin)?;
        let subcommand = first_operand(words, rest).and_then(|(_, word)| word.exact());
        let (key, label) = subcommand
            .and_then(|subcommand| labels.get_key_value(subcommand))
            .or_else(|| labels.get_key_value("*"))?;
        Some(Found::pack(pack, &bin, key, label))
    }

    fn instafy_label(words: &[Word]) -> Option<Found> {
        let program = words.first()?.exact()?;
        if basename(program) != "instafy" {
            return None;
        }
        let (first_index, first) = first_operand(words, 1)?;
        let first = first.exact()?;
        let second = first_operand(words, first_index + 1);
        let second_text = second.and_then(|(_, word)| word.exact());
        let label = match (first, second_text) {
            ("web", Some("read")) => {
                let start = second.map_or(words.len(), |(index, _)| index + 1);
                let urls = words[start..]
                    .iter()
                    .filter_map(Word::exact)
                    .filter(|text| is_http_url(text))
                    .count() as u64;
                return Some(Found::builtin(&WEB_READ, (urls > 0).then_some(urls)));
            }
            ("web", Some("search")) => &WEB_SEARCH,
            ("preview", Some("open")) => &PREVIEW_OPEN,
            ("preview", Some("check")) => &PREVIEW_CHECK,
            ("preview", Some("close")) => &PREVIEW_CLOSE,
            ("bind", Some("init" | "serve")) => &BIND,
            ("tunnel", Some("start")) => &TUNNEL,
            ("conversation", Some("list" | "search" | "grep" | "show"))
            | ("connections", Some("briefing")) => &CONVERSATION_SEARCH,
            ("secrets", _) | ("agents", Some("context")) => &SAVED_SETTINGS,
            _ => return None,
        };
        let mut found = Found::builtin(label, Some(1));
        // What a command made counts only once it exited 0.
        found.success_only = label.role == ActivityRole::Outcome;
        Some(found)
    }

    /// Only skip literal loader options. A `--test` after the script name or as
    /// the argument to another option does not invoke Node's test runner.
    fn node_test(mut args: &[Word]) -> bool {
        while let Some(flag) = args.first().and_then(Word::exact) {
            match flag {
                "--test" => return true,
                "--import" | "--loader" | "--require" | "-r"
                    if args.get(1).and_then(Word::exact).is_some() =>
                {
                    args = &args[2..]
                }
                _ if matches!(
                    flag.split_once('='),
                    Some(("--import" | "--loader" | "--require", _))
                ) =>
                {
                    args = &args[1..]
                }
                _ => return false,
            }
        }
        false
    }

    fn generic_label(words: &[Word]) -> Option<Found> {
        let program = basename(words.first()?.exact()?);
        // A package manager's subcommand, past options that take a value.
        let subcommand = |value_options: &[&str]| -> Option<(usize, &str)> {
            let mut index = 1;
            while let Some(word) = words.get(index) {
                let text = word.exact()?;
                if !text.starts_with('-') {
                    return Some((index, text));
                }
                index += if value_options.contains(&text) { 2 } else { 1 };
            }
            None
        };
        let label = match program {
            "pnpm" | "npm" | "yarn" => {
                let value_options: &[&str] = &[
                    "--filter",
                    "-F",
                    "-C",
                    "--dir",
                    "--prefix",
                    "--cwd",
                    "-w",
                    "--workspace",
                ];
                let Some((index, sub)) = subcommand(value_options) else {
                    // `yarn` alone installs.
                    return (program == "yarn" && words.len() == 1)
                        .then(|| Found::builtin(&INSTALL, Some(1)));
                };
                let script = || {
                    words
                        .get(index + 1)
                        .and_then(Word::exact)
                        .filter(|_| matches!(sub, "run" | "run-script"))
                };
                // Other test:* scripts can just build fixtures or clean up.
                let suite =
                    |name: &str| matches!(name, "test:unit" | "test:integration" | "test:e2e");
                match sub {
                    "install" | "i" | "add" => &INSTALL,
                    "ci" if program == "npm" => &INSTALL,
                    "test" => &TESTS,
                    name if program != "npm" && suite(name) => &TESTS,
                    "vitest" if program == "pnpm" => &TESTS,
                    "exec" if program == "pnpm" => match words.get(index + 1).and_then(Word::exact)
                    {
                        Some("vitest") => &TESTS,
                        _ => return None,
                    },
                    "build" if program != "npm" => &BUILD,
                    "run" | "run-script" => match script() {
                        Some("test") => &TESTS,
                        Some(name) if suite(name) => &TESTS,
                        Some("build") => &BUILD,
                        _ => return None,
                    },
                    _ => return None,
                }
            }
            "cargo" => match subcommand(&["--manifest-path", "-Z", "--config"]) {
                Some((_, "test")) => &TESTS,
                Some((_, "build")) => &BUILD,
                _ => return None,
            },
            "pytest" | "vitest" => &TESTS,
            "node" if Self::node_test(&words[1..]) => &TESTS,
            "python" | "python3" => match (words.get(1)?.exact()?, words.get(2)?.exact()?) {
                ("-m", "pytest") => &TESTS,
                _ => return None,
            },
            "npx" => match words.get(1)?.exact()? {
                "vitest" | "pytest" => &TESTS,
                _ => return None,
            },
            "git" => match subcommand(&["-C", "-c", "--git-dir", "--work-tree"]) {
                Some((_, "clone")) => &CLONE,
                _ => return None,
            },
            _ => return None,
        };
        // A request to identify the runner, collect tests, or build them without
        // running them is not a test attempt, even under a package manager.
        if label.key == TESTS.key
            && (words.iter().filter_map(Word::exact).any(|arg| {
                matches!(
                    arg,
                    "--no-run"
                        | "--list"
                        | "--collect-only"
                        | "--collectonly"
                        | "--co"
                        | "--version"
                        | "-V"
                        | "--dry-run"
                )
            }) || words.windows(2).any(|pair| {
                pair[0].exact().map(basename) == Some("vitest")
                    && matches!(pair[1].exact(), Some("list" | "-v"))
            }))
        {
            return None;
        }
        Some(Found::builtin(label, Some(1)))
    }

    /// Drops what runs before the program: `NAME=value`, `env`, `command`, `exec`, `time`,
    /// `nohup` and `timeout <duration>`, with their options.
    fn strip_prefixes(mut words: &[Word]) -> &[Word] {
        loop {
            let Some(first) = words.first() else {
                return words;
            };
            let Some(text) = first.exact() else {
                return words;
            };
            let skip = match text {
                "env" => {
                    let mut index = 1;
                    while let Some(word) = words.get(index) {
                        let Some(arg) = word.exact() else { break };
                        if arg == "-u" || arg == "--unset" || arg == "-C" || arg == "--chdir" {
                            index += 2;
                        } else if arg.starts_with('-') || is_assignment(arg) {
                            index += 1;
                        } else {
                            break;
                        }
                    }
                    index
                }
                "command" | "exec" | "time" | "nohup" => {
                    let mut index = 1;
                    while words
                        .get(index)
                        .and_then(Word::exact)
                        .is_some_and(|arg| arg.starts_with('-'))
                    {
                        index += 1;
                    }
                    index
                }
                "timeout" => {
                    let mut index = 1;
                    while let Some(arg) = words.get(index).and_then(Word::exact) {
                        if matches!(arg, "-s" | "--signal" | "-k" | "--kill-after") {
                            index += 2;
                        } else if arg.starts_with('-') {
                            index += 1;
                        } else {
                            break;
                        }
                    }
                    // the duration
                    index + 1
                }
                _ => return words,
            };
            words = words.get(skip..).unwrap_or_default();
        }
    }

    /// The label of one simple command, in precedence order. `last` says whether the step's exit
    /// status is this command's result (see [`Matcher::visit`]).
    fn label_words(
        &self,
        words: &[Word],
        in_loop: bool,
        last: bool,
        depth: usize,
        scan: &mut Scan,
    ) {
        let words = Self::strip_prefixes(words);
        let Some(program) = words.first() else {
            return;
        };
        // `bash -lc '<script>'` inside a script.
        if let Some(name) = program.exact() {
            if SHELLS.contains(&basename(name))
                && words
                    .get(1)
                    .and_then(Word::exact)
                    .is_some_and(|flag| SHELL_SCRIPT_FLAGS.contains(&flag))
            {
                match words.get(2).and_then(Word::exact) {
                    Some(script) if depth < MAX_NESTED_SHELLS => {
                        self.label_script(script, in_loop, last, depth + 1, scan);
                    }
                    _ => scan.other = true,
                }
                return;
            }
        }
        // A function the script defines runs its own body, which is never read here: not a
        // look, whatever it is named (`ls() { rm -rf dist; }; ls`).
        if program
            .exact()
            .is_some_and(|name| self.shadowed.contains(name))
        {
            scan.other = true;
            return;
        }
        scan.commands.push(words.to_vec());
        let look = || {
            let mut look = Found::builtin(&PLUMBING, Some(1));
            if in_loop {
                look.count = None;
            }
            look
        };
        // A command asked for its own help only prints how to use it: a look, as `cat` is.
        if words.iter().any(|word| word.exact() == Some("--help")) {
            if words.iter().any(|word| word.opaque) {
                scan.other = true;
            } else {
                scan.looks.push(look());
            }
            return;
        }
        let label = self
            .pack_label(words)
            .or_else(|| Self::instafy_label(words))
            .or_else(|| Self::generic_label(words));
        if let Some(mut label) = label {
            if in_loop {
                label.count = None;
            }
            label.result_unknown = !last;
            scan.found.push(label);
            scan.ends_labelled = true;
        } else if is_look(words) {
            scan.looks.push(look());
        } else {
            scan.other = true;
        }
    }

    fn label_script(&self, script: &str, in_loop: bool, last: bool, depth: usize, scan: &mut Scan) {
        if script.len() > MAX_SCRIPT_BYTES {
            scan.other = true;
            return;
        }
        let Some(tree) = codex_shell_command::bash::try_parse_shell(script) else {
            scan.other = true;
            return;
        };
        let root = tree.root_node();
        if root.has_error() {
            scan.other = true;
            return;
        }
        // Function definitions first, so a call before its definition in the text still
        // resolves the way the shell does once it has been defined.
        let mut nested = Matcher {
            packs: self.packs,
            aliases: self.aliases.clone(),
            shadowed: self.shadowed.clone(),
        };
        nested.collect_aliases(root, script);
        nested.visit(root, script, in_loop, last, depth, scan);
    }

    fn collect_aliases(&mut self, node: Node<'_>, src: &str) {
        if node.kind() == "function_definition" {
            match self.alias_of(node, src) {
                Some((name, target)) => {
                    self.shadowed.remove(&name);
                    self.aliases.insert(name, target);
                }
                None => {
                    if let Some(name) = node.child_by_field_name("name") {
                        let name = node_text(name, src).to_string();
                        self.aliases.remove(&name);
                        self.shadowed.insert(name);
                    }
                }
            }
            return;
        }
        let mut cursor = node.walk();
        let children: Vec<Node<'_>> = node.named_children(&mut cursor).collect();
        for child in children {
            self.collect_aliases(child, src);
        }
    }

    /// `name() { <pack command> "$@"; }`: a function whose body only runs a pack command with
    /// the function's own arguments.
    fn alias_of(&self, node: Node<'_>, src: &str) -> Option<(String, (usize, String))> {
        let name = node.child_by_field_name("name")?;
        let name = node_text(name, src).to_string();
        let body = node.child_by_field_name("body")?;
        if body.kind() != "compound_statement" {
            return None;
        }
        let mut cursor = body.walk();
        let statements: Vec<Node<'_>> = body
            .named_children(&mut cursor)
            .filter(|child| child.kind() != "comment")
            .collect();
        let [command] = statements.as_slice() else {
            return None;
        };
        if command.kind() != "command" {
            return None;
        }
        let words = command_words(*command, src)?;
        let words = Self::strip_prefixes(&words);
        let (pack, bin, rest) = self.pack_command(words)?;
        let forwards_arguments = words[rest..]
            .iter()
            .all(|word| matches!(word.text.as_str(), "$@" | "${@}"));
        (forwards_arguments && is_shell_name(&name)).then_some((name, (pack, bin)))
    }

    /// Labels every simple command under `node`. `last` says whether the step's exit status is
    /// the result of what `node` runs: the script's last statement, and in it what its exit
    /// status follows (the end of a pipeline, a group's last statement, the body of a loop that
    /// surely runs once), and both sides of `&&`, since the right side runs only once the left
    /// one exited 0. Either side of `||`, a negation, a condition, a statement sent to the
    /// background with `&` and a loop that may run many times, or not at all, are never the
    /// step's result.
    fn visit(
        &self,
        node: Node<'_>,
        src: &str,
        in_loop: bool,
        last: bool,
        depth: usize,
        scan: &mut Scan,
    ) {
        // Whatever this runs, it runs after everything visited before it: a labelled command
        // among it marks the step's end again.
        if !matches!(node.kind(), "comment" | "function_definition") {
            scan.ends_labelled = false;
        }
        match node.kind() {
            "command" => {
                // A command or process substitution runs a command of its own, never read here.
                if has_substitution(node) {
                    scan.other = true;
                }
                match command_words(node, src) {
                    Some(words) => self.label_words(&words, in_loop, last, depth, scan),
                    None => scan.other = true,
                }
            }
            "redirected_statement" => {
                // Output sent to a file writes it, and a here-document can run a substitution:
                // neither is a look.
                let body = node.child_by_field_name("body");
                let redirects = redirects_of(node, body);
                if redirects
                    .iter()
                    .any(|redirect| writes_a_file(*redirect, src) || has_substitution(*redirect))
                {
                    scan.other = true;
                }
                match heredoc_rest(&redirects, src) {
                    // `cmd <<'JSON' | tail -3`: the command starts the pipeline, whose status is
                    // its end's.
                    Some(HeredocRest::Pipe(pipeline)) => {
                        if let Some(body) = body {
                            self.visit(body, src, in_loop, false, depth, scan);
                        }
                        self.visit(pipeline, src, in_loop, last, depth, scan);
                        scan.ends_labelled = false;
                    }
                    // `cmd <<'JSON' && next || other` runs as `(cmd && next) || other`.
                    Some(HeredocRest::Chain(and, right)) => {
                        let mut links: Vec<(Node<'_>, Option<bool>)> =
                            body.into_iter().map(|body| (body, None)).collect();
                        and_or_links(right, Some(and), &mut links);
                        self.visit_links(&links, src, in_loop, last, depth, scan);
                    }
                    None => {
                        if let Some(body) = body {
                            self.visit(body, src, in_loop, last, depth, scan);
                        }
                    }
                }
            }
            "for_statement" | "c_style_for_statement" => {
                // What it loops over can run a command too: `for f in $(…)`.
                if has_substitution(node) {
                    scan.other = true;
                }
                // One entry stands for every round, and the loop's status is its last round's
                // alone: the body takes the step's result only when the loop surely runs once,
                // `for` over one word written out. Any other may run many times, or not at all.
                let mut cursor = node.walk();
                let values: Vec<Node<'_>> =
                    node.children_by_field_name("value", &mut cursor).collect();
                let once = node.kind() == "for_statement"
                    && node.child(0).is_some_and(|keyword| keyword.kind() == "for")
                    && matches!(values.as_slice(), [value] if shell_word(*value, src).exact().is_some());
                if let Some(body) = node.child_by_field_name("body") {
                    self.visit(body, src, true, last && once, depth, scan);
                }
            }
            "while_statement" => {
                for field in ["condition", "body"] {
                    let mut cursor = node.walk();
                    let parts: Vec<Node<'_>> =
                        node.children_by_field_name(field, &mut cursor).collect();
                    for part in parts {
                        self.visit(part, src, true, false, depth, scan);
                    }
                }
            }
            // Statements in order: the last one's status is the whole's.
            "program" | "compound_statement" | "subshell" | "do_group" => {
                self.visit_statements(node, src, in_loop, last, depth, scan);
            }
            "list" => {
                let mut links = Vec::new();
                and_or_links(node, None, &mut links);
                self.visit_links(&links, src, in_loop, last, depth, scan);
            }
            // A pipeline's status is its last command's.
            "pipeline" => {
                let mut cursor = node.walk();
                let children: Vec<Node<'_>> = node
                    .named_children(&mut cursor)
                    .filter(|child| child.kind() != "comment")
                    .collect();
                let end = children.len().saturating_sub(1);
                let shared = children.len() > 1;
                for (index, child) in children.into_iter().enumerate() {
                    self.visit(child, src, in_loop, last && index == end, depth, scan);
                }
                // With `set -o pipefail` the status is the last one that failed: no command that
                // shares a pipeline ends the step alone.
                if shared {
                    scan.ends_labelled = false;
                }
            }
            "negated_command" | "if_statement" | "elif_clause" | "else_clause" => {
                let mut cursor = node.walk();
                let children: Vec<Node<'_>> = node.named_children(&mut cursor).collect();
                for child in children {
                    self.visit(child, src, in_loop, false, depth, scan);
                }
            }
            // A function body runs only when called, and a call is a command of its own.
            "function_definition" | "comment" => {}
            // An assignment, a declaration or a test runs nothing, unless a substitution in it
            // does.
            "variable_assignment"
            | "variable_assignments"
            | "declaration_command"
            | "test_command"
            | "unset_command" => {
                if has_substitution(node) {
                    scan.other = true;
                }
            }
            // `case` bodies and anything else are not followed: whatever they run is unknown.
            _ => scan.other = true,
        }
    }

    /// The statements of a script, a group or a loop's body: only the last of them, unless it is
    /// sent to the background with `&`, is the group's status. Once a script's own `set` turned
    /// errexit on (`set -e`), a command on its own that fails ends it, so each one after the
    /// `set` exited 0 when the script did, as with `&&`. A group, a loop or a subshell may run
    /// where the shell ignores errexit (`{ set -e; a; b; } && c` goes on after `a` failed), so
    /// only a script's own statements read it.
    fn visit_statements(
        &self,
        node: Node<'_>,
        src: &str,
        in_loop: bool,
        last: bool,
        depth: usize,
        scan: &mut Scan,
    ) {
        let mut cursor = node.walk();
        let children: Vec<Node<'_>> = node.named_children(&mut cursor).collect();
        let end = children.iter().rposition(|child| child.kind() != "comment");
        let mut errexit = false;
        for (index, child) in children.into_iter().enumerate() {
            let in_background = child
                .next_sibling()
                .is_some_and(|next| !next.is_named() && next.kind() == "&");
            let ends = Some(index) == end || (errexit && ends_the_script_when_it_fails(child, src));
            let is_last = last && ends && !in_background;
            self.visit(child, src, in_loop, is_last, depth, scan);
            if node.kind() == "program"
                && !in_background
                && let Some(on) = errexit_change(child, src)
            {
                errexit = on;
            }
        }
    }

    /// The statements of an `&&`/`||` list (see [`and_or_links`]). One takes the list's result
    /// when `&&` joins it, and every statement after it, to the one before (every statement
    /// after the first, for the first): `a && b` exits 0 only once both did, `a || b` when
    /// either did, and `a || b && c` runs as `(a || b) && c`, so only c's result is known.
    fn visit_links(
        &self,
        links: &[(Node<'_>, Option<bool>)],
        src: &str,
        in_loop: bool,
        last: bool,
        depth: usize,
        scan: &mut Scan,
    ) {
        let after_or = links.iter().rposition(|(_, joined)| *joined == Some(false));
        for (index, (statement, _)) in links.iter().enumerate() {
            let known = last && after_or.is_none_or(|or| index > or);
            self.visit(*statement, src, in_loop, known, depth, scan);
        }
    }
}

/// The statements of an `&&`/`||` list in the order they run, each with whether `&&` (`true`) or
/// `||` (`false`) joins it to the one before; `joined` is the first one's. The parser reads a
/// list from the left (`a && b || c` is `(a && b) || c`), as the shell runs it.
fn and_or_links<'t>(
    node: Node<'t>,
    joined: Option<bool>,
    links: &mut Vec<(Node<'t>, Option<bool>)>,
) {
    if node.kind() != "list" {
        links.push((node, joined));
        return;
    }
    let mut cursor = node.walk();
    let and = node
        .children(&mut cursor)
        .any(|child| !child.is_named() && child.kind() == "&&");
    let mut cursor = node.walk();
    let statements: Vec<Node<'t>> = node
        .named_children(&mut cursor)
        .filter(|child| child.kind() != "comment")
        .collect();
    for (index, statement) in statements.into_iter().enumerate() {
        let joined = if index == 0 { joined } else { Some(and) };
        and_or_links(statement, joined, links);
    }
}

/// A redirected statement's redirections: everything but its body.
fn redirects_of<'t>(node: Node<'t>, body: Option<Node<'t>>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .filter(|child| Some(*child) != body)
        .collect()
}

/// What follows a here-document's start on its line, which the parser keeps inside the
/// here-document.
enum HeredocRest<'t> {
    /// `cmd <<'JSON' | tail -3`: the pipeline after the command, holding what follows `|`.
    Pipe(Node<'t>),
    /// `cmd <<'JSON' && next`: whether the operator is `&&`, and the statement after it.
    Chain(bool, Node<'t>),
}

fn heredoc_rest<'t>(redirects: &[Node<'t>], src: &str) -> Option<HeredocRest<'t>> {
    redirects
        .iter()
        .filter(|redirect| redirect.kind() == "heredoc_redirect")
        .find_map(|redirect| {
            if let (Some(operator), Some(right)) = (
                redirect.child_by_field_name("operator"),
                redirect.child_by_field_name("right"),
            ) {
                return Some(HeredocRest::Chain(node_text(operator, src) == "&&", right));
            }
            let mut cursor = redirect.walk();
            let pipe = redirect
                .named_children(&mut cursor)
                .find(|child| child.kind() == "pipeline");
            pipe.map(HeredocRest::Pipe)
        })
}

/// A command on its own, maybe with its input or output redirected: with errexit on, its failure
/// ends the script. A list, a pipeline, a negation, a condition, a loop or a group can fail
/// without ending it (`a && b` that fails at `a` goes on), so they keep their own rule.
fn ends_the_script_when_it_fails(statement: Node<'_>, src: &str) -> bool {
    match statement.kind() {
        "command" => true,
        "redirected_statement" => {
            let body = statement.child_by_field_name("body");
            body.is_some_and(|body| body.kind() == "command")
                && heredoc_rest(&redirects_of(statement, body), src).is_none()
        }
        _ => false,
    }
}

/// Whether a statement is a `set` that turns errexit on (`set -e`, `set -euo pipefail`, `set -o
/// errexit`) or off (`set +e`); `None` when it leaves errexit as it was. A `set` whose options
/// are only known when the shell runs it may turn it off.
fn errexit_change(statement: Node<'_>, src: &str) -> Option<bool> {
    if statement.kind() != "command" {
        return None;
    }
    let words = command_words(statement, src)?;
    let (program, args) = words.split_first()?;
    if program.exact() != Some("set") {
        return None;
    }
    let mut change = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let Some(arg) = arg.exact() else {
            return Some(false);
        };
        let on = match arg.as_bytes() {
            // `set --` and `set -` end the options; anything else sets the arguments.
            [b'-', b'-', ..] | [b'-'] => break,
            [b'-', ..] => true,
            [b'+', ..] => false,
            _ => break,
        };
        for flag in arg[1..].chars() {
            match flag {
                'e' => change = Some(on),
                'o' => match args.next().map(Word::exact) {
                    Some(Some("errexit")) => change = Some(on),
                    Some(Some(_)) | None => {}
                    Some(None) => return Some(false),
                },
                _ => {}
            }
        }
    }
    change
}

/// Whether a command or process substitution (`$(…)`, `` `…` ``, `<(…)`) is anywhere inside.
fn has_substitution(node: Node<'_>) -> bool {
    if matches!(node.kind(), "command_substitution" | "process_substitution") {
        return true;
    }
    let mut cursor = node.walk();
    let children: Vec<Node<'_>> = node.named_children(&mut cursor).collect();
    children.into_iter().any(has_substitution)
}

/// Whether a redirection writes a file: output sent anywhere but `/dev/null` or another
/// descriptor (`2>&1`). Input (`<`, a here-document) writes nothing, but the parser keeps what
/// follows a here-document's start inside it: `cat <<'EOF' > index.html` writes one.
fn writes_a_file(redirect: Node<'_>, src: &str) -> bool {
    if redirect.kind() == "heredoc_redirect" {
        let mut cursor = redirect.walk();
        let inner: Vec<Node<'_>> = redirect
            .children_by_field_name("redirect", &mut cursor)
            .collect();
        return inner.into_iter().any(|inner| writes_a_file(inner, src));
    }
    if redirect.kind() != "file_redirect" {
        return false;
    }
    let mut cursor = redirect.walk();
    let children: Vec<Node<'_>> = redirect.children(&mut cursor).collect();
    let writes = children
        .iter()
        .any(|child| !child.is_named() && node_text(*child, src).contains('>'));
    if !writes {
        return false;
    }
    let destination = redirect
        .child_by_field_name("destination")
        .or_else(|| {
            children
                .iter()
                .rev()
                .find(|child| child.is_named())
                .copied()
        })
        .map(|destination| node_text(destination, src).trim())
        .unwrap_or_default();
    let descriptor =
        !destination.is_empty() && destination.bytes().all(|byte| byte.is_ascii_digit());
    !(destination == "/dev/null" || destination == "-" || descriptor)
}

/// A simple command that only looks around the workspace: a [`LOOK_PROGRAMS`] program with
/// arguments that run nothing of their own, or the runtime's memory script on its own.
fn is_look(words: &[Word]) -> bool {
    let Some(program) = words.first().and_then(Word::exact).map(basename) else {
        return false;
    };
    if is_memory_script(program, words) {
        return true;
    }
    if !LOOK_PROGRAMS.contains(&program) || words.iter().any(|word| word.opaque) {
        return false;
    }
    match program {
        // An argument only known when the shell runs could be an action (`-delete`, `--pre`).
        "find" => words
            .iter()
            .all(|word| word.exact().is_some_and(|arg| !FIND_ACTIONS.contains(&arg))),
        // `--pre` runs a command on every file it searches.
        "rg" => words.iter().all(|word| {
            word.exact()
                .is_some_and(|arg| arg != "--pre" && !arg.starts_with("--pre="))
        }),
        _ => true,
    }
}

/// `python AGENTS.py` (or `python3 ./AGENTS.py`) and nothing more: the script the runtime puts
/// in every workspace to print its memory ([`super::learn::AGENTS_SCRIPT_FILENAME`]).
fn is_memory_script(program: &str, words: &[Word]) -> bool {
    MEMORY_SCRIPT_PROGRAMS.contains(&program)
        && words.len() == 2
        && words[1].exact().is_some_and(|script| {
            script.strip_prefix("./").unwrap_or(script) == super::learn::AGENTS_SCRIPT_FILENAME
        })
}

fn is_shell_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_assignment(text: &str) -> bool {
    text.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && !name.as_bytes()[0].is_ascii_digit()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    })
}

/// The words of a simple command: its name and arguments, without assignments before it and
/// without redirections.
fn command_words(node: Node<'_>, src: &str) -> Option<Vec<Word>> {
    let mut words = Vec::new();
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "variable_assignment"
            | "file_redirect"
            | "herestring_redirect"
            | "heredoc_redirect"
            | "comment" => {}
            "command_name" => words.push(shell_word(child.named_child(0)?, src)),
            _ => {
                if words.is_empty() {
                    // An argument before the command name is not a shape this reads.
                    return None;
                }
                words.push(shell_word(child, src));
            }
        }
    }
    (!words.is_empty()).then_some(words)
}

/// The commands a script runs, as far as labels follow it: each one's words, at least one, without
/// what runs before its program (`env`, `timeout 5`).
pub(crate) fn script_commands(script: &str) -> Vec<Vec<Word>> {
    let mut scan = Scan::default();
    Matcher::new(&[]).label_script(script, false, false, 0, &mut scan);
    scan.commands
}

fn scan_command_with(packs: &[PackActivity], argv: Option<&JsonValue>, command: &str) -> Scan {
    let matcher = Matcher::new(packs);
    let mut scan = Scan::default();
    let argv: Option<Vec<&str>> = argv
        .and_then(JsonValue::as_array)
        .and_then(|items| items.iter().map(JsonValue::as_str).collect());
    // The whole command is the step: its exit status is the step's.
    match argv {
        Some(argv) if !argv.is_empty() => {
            let words: Vec<Word> = argv.iter().map(|word| Word::literal(word)).collect();
            matcher.label_words(&words, false, true, 0, &mut scan);
        }
        _ => matcher.label_script(command, false, true, 0, &mut scan),
    }
    scan
}

fn label_command_with(
    packs: &[PackActivity],
    argv: Option<&JsonValue>,
    command: &str,
) -> Option<JsonValue> {
    scan_command_with(packs, argv, command).activity()
}

/// Whether denying the whole Bash call blocked a recognized test command. Check before
/// labels are condensed: even `node --test | tail` requests tests, though the exit status
/// of that pipeline would not tell us how they went.
pub(crate) fn includes_test_command(command: &str) -> bool {
    scan_command_with(installed_pack_activities(), None, command)
        .found
        .iter()
        .any(|label| label.key == TESTS.key)
}

/// The `activity` of a command, from its argv (`command_argv`), else its command line.
pub fn command_activity(argv: Option<&JsonValue>, command: &str) -> Option<JsonValue> {
    // A turn's messages are rebuilt from its events as they stream, so the same command is
    // labelled many times; the label only depends on the argv and the installed packs.
    static CACHE: OnceLock<Mutex<HashMap<String, Option<JsonValue>>>> = OnceLock::new();
    const MAX_CACHED: usize = 256;
    let cache_key = match argv {
        Some(argv) => argv.to_string(),
        None => command.to_string(),
    };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache
        .lock()
        .ok()
        .and_then(|cache| cache.get(&cache_key).cloned())
    {
        return hit;
    }
    let activity = label_command_with(installed_pack_activities(), argv, command);
    if let Ok(mut cache) = cache.lock() {
        if cache.len() >= MAX_CACHED {
            cache.clear();
        }
        cache.insert(cache_key, activity.clone());
    }
    activity
}

/// What `instafy web search` exits with when it sent nothing to any search provider
/// (`packages/instafy-cli/src/web-search.ts`): 3 with no search key in the space or the turn's
/// searches used up, and 64 for a call it refused (bad options, a refused query, a link-only
/// site). A search that was sent and found nothing, or that no provider answered, exits 2.
const WEB_SEARCH_SENT_NOTHING_EXITS: [i64; 2] = [3, 64];

/// Whether a command step ended as a web search that sent nothing: the one thing the runtime
/// names in it is one `instafy web search`, it is the last thing the step runs, alone, so the
/// step's exit status is that command's, and it says nothing was sent. Read from the step's
/// argv and its exit code, never from its output. The step then ends as the AI's own search that
/// searched nothing does, and Studio shows none: no "Searching the web" for a search there was
/// nothing to send to. A command after the search, or beside it in a pipeline, may have set the
/// exit (`instafy web search … > r.json && jq … r.json` exits 3 when jq can't read its filter),
/// and then the step reads as before.
pub fn search_command_sent_nothing(
    argv: Option<&JsonValue>,
    command: &str,
    exit_code: Option<i64>,
) -> bool {
    sent_nothing_with(installed_pack_activities(), argv, command, exit_code)
}

fn sent_nothing_with(
    packs: &[PackActivity],
    argv: Option<&JsonValue>,
    command: &str,
    exit_code: Option<i64>,
) -> bool {
    if !exit_code.is_some_and(|code| WEB_SEARCH_SENT_NOTHING_EXITS.contains(&code)) {
        return false;
    }
    let scan = scan_command_with(packs, argv, command);
    scan.ends_labelled
        && matches!(
            scan.found.as_slice(),
            [search] if search.key == WEB_SEARCH.key
                && search.count == Some(1)
                && !search.result_unknown
        )
}

/// A search the AI ran with its own web search, labelled as `instafy web search` is: "searched the
/// web", or "searched the web 3 times" for a step that ran `searches` searches at once.
pub fn web_search_activity(searches: usize) -> Option<JsonValue> {
    let count = u64::try_from(searches).ok().filter(|count| *count > 0);
    activity_json(vec![Found::builtin(&WEB_SEARCH, count.or(Some(1)))])
}

/// A file edit touching `paths` distinct files.
pub fn file_change_activity(paths: usize) -> Option<JsonValue> {
    let count = u64::try_from(paths).ok().filter(|count| *count > 0);
    activity_json(vec![Found::builtin(&FILE_EDIT, count.or(Some(1)))])
}

/// Only the fixed tool identity appears in a native step's label.
pub fn mac_window_activity(server: &str, tool: &str) -> Option<JsonValue> {
    if !crate::personal_browser::is_mac_window_tool(server, tool) {
        return None;
    }
    activity_json(vec![Found::builtin(&MAC_WINDOW, Some(1))])
}

/// A tool call: the browser's own tools say so; any other tool is "a tool".
pub fn mcp_tool_activity(server: &str) -> Option<JsonValue> {
    let label = if BROWSER_MCP_SERVERS.contains(&server) {
        &BROWSER
    } else {
        &TOOL
    };
    activity_json(vec![Found::builtin(label, Some(1))])
}

/// The tools of a local-engine turn that read or search the folder.
const CLAUDE_CODE_LOOK_TOOLS: &[&str] = &["Read", "Grep", "Glob", "LS", "NotebookRead"];

/// The label of a local-engine turn's tool step (`mcp_tool_call` with server `claude-code` and
/// the lane's `engine` mark, docs/Local-Engine-Turns.md 3.7), from a fixed table on the tool's
/// name alone: a quiet label for reads and searches, the web-read label for `WebFetch`, the
/// generic tool label for every other tool (`Agent`, `Task`, and any tool a later Claude Code
/// adds). The tool step reads it in `extract_codex_messages`.
pub fn claude_code_tool_activity(tool: &str) -> Option<JsonValue> {
    let label = if CLAUDE_CODE_LOOK_TOOLS.contains(&tool) {
        &FILE_LOOK
    } else if tool == "WebFetch" {
        &WEB_READ
    } else {
        &TOOL
    };
    activity_json(vec![Found::builtin(label, Some(1))])
}

/// The label of a step the browser refused because it is the person's (`refused`, one of
/// `shared_browser_activity::REFUSED_STEPS`).
fn browser_refused_label(refused: &str) -> Option<&'static BuiltinLabel> {
    Some(match refused {
        "consent" => &BROWSER_REFUSED_CONSENT,
        "sign_in" => &BROWSER_REFUSED_SIGN_IN,
        "upload" => &BROWSER_REFUSED_UPLOAD,
        "reveal_secret" => &BROWSER_REFUSED_SECRET,
        "sensitive" => &BROWSER_REFUSED_PRIVATE,
        _ => return None,
    })
}

/// A Shared Browser step, from the facts runtime-agent kept of the browser's own result
/// (`shared_browser_activity::browser_step_facts`): its kind, the host it names, a key of the
/// page, how it was allowed and, for a step the browser refused because it is the person's,
/// which one it was. A step that names no host yet is "Using the browser". A step whose time
/// ran out and that answered with the page as it is (`look`) reads as that look ("Read a page
/// on frame.work"), and keeps its own kind as its `step`.
pub fn browser_step_activity(step: &JsonValue) -> Option<JsonValue> {
    let facts = step.as_object()?;
    facts.get("step")?.as_str()?;
    let kind = facts.get("look").or_else(|| facts.get("step"))?.as_str()?;
    let host = facts.get("host").and_then(JsonValue::as_str);
    let refused = facts
        .get("refused")
        .and_then(JsonValue::as_str)
        .and_then(browser_refused_label);
    let search_box = facts
        .get(crate::shared_browser_activity::SEARCH_BOX_FACT)
        .and_then(JsonValue::as_bool)
        == Some(true);
    let label = match (kind, host, refused) {
        (_, None, _) => &BROWSER,
        (_, Some(_), Some(refused)) => refused,
        ("navigate" | "open_tab", Some(_), None) => &BROWSER_OPEN,
        ("snapshot", Some(_), None) => &BROWSER_READ,
        ("search", Some(_), None) => &BROWSER_SEARCH,
        ("type", Some(_), None) if search_box => &BROWSER_SEARCH_TYPING,
        ("type" | "choose", Some(_), None) => &BROWSER_FILL,
        (_, Some(_), None) => &BROWSER_BROWSE,
    };
    let mut found = Found::builtin(label, Some(1));
    // A step that did not happen (refused, said no to, left unanswered, failed) opened, read and
    // searched nothing, so it counts only once it ended without an error.
    found.success_only =
        [BROWSER_OPEN.key, BROWSER_READ.key, BROWSER_SEARCH.key].contains(&label.key);
    let mut activity = serde_json::Map::new();
    activity.insert("v".into(), JsonValue::from(ACTIVITY_VERSION));
    activity.extend(found.entry_json());
    for field in ["host", "pageKey", "step", "approval"] {
        if let Some(value) = facts.get(field) {
            activity.insert(field.into(), value.clone());
        }
    }
    // What the browser did on its own during the step rides along with it, on the step's site:
    // the line never names it, and Details lists it after the step.
    let mut also = Vec::new();
    if let Some(host) = host
        && facts.get("declined").and_then(JsonValue::as_str)
            == Some(crate::shared_browser_activity::DECLINED_COOKIES)
    {
        let mut declined = Found::builtin(&BROWSER_DECLINED_COOKIES, Some(1)).entry_json();
        declined.insert("host".into(), JsonValue::from(host));
        also.push(JsonValue::Object(declined));
    }
    activity.insert("also".into(), JsonValue::Array(also));
    check_activity(&JsonValue::Object(activity))
}

/// A status message the runtime writes itself (never one the model wrote): saving the turn's
/// changes and sending the turn's request again. Codex sending a dropped stream again by itself
/// (`codex_stream_retry`) has none: nothing says when the resent stream is back, so its words
/// would stay on the line through the model's next pause.
pub fn runtime_status_activity(kind: &str) -> Option<JsonValue> {
    let label = match kind {
        "workspace_commit" => &SAVING,
        "codex_retry" => &RETRYING,
        _ => return None,
    };
    activity_json(vec![Found::builtin(label, Some(1))])
}

/// The runtime's retry of a request for evidence its answer lacked (`codex_retry`, its reason a
/// missing command or lookup): "Working", not "Trying again", since nothing failed that the
/// person could see.
pub fn evidence_retry_activity() -> Option<JsonValue> {
    activity_json(vec![Found::builtin(&EVIDENCE_RETRY, Some(1))])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skill_packs::activity::pack_activities;
    use crate::skill_packs::activity::tests::{make_labelled_pack, map_activity};
    use crate::skill_packs::list_packs;
    use std::path::Path;

    /// The maps pack as an installed pack named `interactive-map` with a `uw` command.
    fn map_packs(root: &Path) -> Vec<PackActivity> {
        make_labelled_pack(root, "interactive-map", "uw", map_activity());
        let packs = pack_activities(&list_packs(root));
        assert_eq!(packs.len(), 1);
        packs
    }

    fn label(packs: &[PackActivity], script: &str) -> Option<JsonValue> {
        label_command_with(packs, Some(&json!(["bash", "-lc", script])), "")
    }

    fn key_and_count(activity: &JsonValue) -> (String, JsonValue) {
        (
            activity["key"].as_str().expect("key").to_string(),
            activity["count"].clone(),
        )
    }

    fn keys(activity: &JsonValue) -> Vec<(String, JsonValue)> {
        let mut keys = vec![key_and_count(activity)];
        keys.extend(
            activity["also"]
                .as_array()
                .expect("also")
                .iter()
                .map(key_and_count),
        );
        keys
    }

    #[test]
    fn labels_a_pack_subcommand_from_the_installed_manifest() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        let activity =
            label(&packs, "uw add-point --json '{\"name\":\"Belém Tower\"}'").expect("label");
        assert_eq!(activity["v"], json!(1));
        assert_eq!(activity["key"], json!("pack/interactive-map/uw/add-point"));
        assert_eq!(activity["role"], json!("content"));
        assert_eq!(activity["live"], json!("Looking up places"));
        assert_eq!(activity["done"]["other"], json!("looked up {n} places"));
        assert_eq!(activity["count"], json!(1));
        // The same command as argv, without a shell.
        let argv =
            label_command_with(&packs, Some(&json!(["uw", "add-point", "x"])), "").expect("argv");
        assert_eq!(argv, activity);
        // Options before the subcommand, an unlabelled subcommand and validate's outcome.
        assert_eq!(
            label(&packs, "uw --json cite --source a").unwrap()["key"],
            json!("pack/interactive-map/uw/cite")
        );
        let other = label(&packs, "uw snapshot out.png").unwrap();
        assert_eq!(other["key"], json!("pack/interactive-map/uw/*"));
        assert_eq!(other["role"], json!("quiet"));
        let validate = label(&packs, "uw validate").unwrap();
        assert_eq!(validate["role"], json!("outcome"));
        assert_eq!(validate["when"], json!("success"));
        // The full path to the entry, through node, and the space launcher.
        for script in [
            "node /opt/instafy/skill-packs/interactive-map/scripts/run.mjs add-point x",
            "node .agents/skills/interactive-map/scripts/run.mjs add-point x",
            "node \"$INSTAFY_SKILL_PACKS_DIR/interactive-map/scripts/run.mjs\" add-point x",
            "cd map && UW_X=1 timeout 60 node --enable-source-maps ./.agents/skills/interactive-map/scripts/run.mjs add-point x",
        ] {
            assert_eq!(
                label(&packs, script).map(|activity| activity["key"].clone()),
                Some(json!("pack/interactive-map/uw/add-point")),
                "{script}"
            );
        }
        // A file that only looks like it, or inline code, is not the pack.
        for script in [
            "node /tmp/xinteractive-map/scripts/run.mjs add-point",
            "node scripts/run.mjs add-point",
            "node -e 'require(\"./.agents/skills/interactive-map/scripts/run.mjs\")' add-point",
        ] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
    }

    #[test]
    fn octos_alias_then_loop_script_is_add_point_without_a_number() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        let script = "uw() { node .agents/skills/interactive-map/scripts/run.mjs \"$@\"; }\n\
            for spec in \\\n  '{\"name\":\"Belém Tower\",\"lat\":38.69,\"lon\":-9.21}' \\\n  '{\"name\":\"Jerónimos\"}'; do\n\
              uw add-point --json \"$spec\" || exit 1\n\
            done\n\
            uw validate && uw fit";
        let activity = label(&packs, script).expect("label");
        assert_eq!(
            keys(&activity),
            vec![
                (
                    "pack/interactive-map/uw/add-point".to_string(),
                    JsonValue::Null
                ),
                ("pack/interactive-map/uw/validate".to_string(), json!(1)),
                ("pack/interactive-map/uw/fit".to_string(), json!(1)),
            ]
        );
        // The function body itself is not a step, and a function of the same name that runs
        // something else shadows the pack's command.
        let not_alias = "uw() { echo hi; }\nuw add-point x";
        assert_eq!(label(&packs, not_alias), None);
        let other_function =
            "go() { node .agents/skills/interactive-map/scripts/run.mjs add-point; }\ngo";
        assert_eq!(label(&packs, other_function), None);
        // Counts add up outside a loop.
        let twice = label(&packs, "uw add-point a && uw add-point b; uw cite c").unwrap();
        assert_eq!(
            keys(&twice),
            vec![
                ("pack/interactive-map/uw/add-point".to_string(), json!(2)),
                ("pack/interactive-map/uw/cite".to_string(), json!(1)),
            ]
        );
        // `while` loops too.
        let while_loop = label(
            &packs,
            "while read -r spec; do uw add-point \"$spec\"; done < specs.txt",
        )
        .unwrap();
        assert_eq!(while_loop["count"], JsonValue::Null);
    }

    /// A step's entries as (subcommand or key, count, whether the step's exit status is its
    /// command's result).
    fn results(activity: &JsonValue) -> Vec<(String, JsonValue, bool)> {
        std::iter::once(activity)
            .chain(activity["also"].as_array().expect("also"))
            .map(|entry| {
                let key = entry["key"].as_str().expect("key");
                (
                    key.strip_prefix("pack/interactive-map/uw/")
                        .unwrap_or(key)
                        .to_string(),
                    entry["count"].clone(),
                    match entry.get("result") {
                        None => true,
                        Some(result) => {
                            assert_eq!(result, &json!("unknown"));
                            false
                        }
                    },
                )
            })
            .collect()
    }

    // A step's exit status is its last command's: a map turn's `uw set …; uw validate …; uw
    // reload …; instafy preview check …` exited 0 with validate's error standing, and Details
    // said "Built the map". Only the last command, and those joined to it with `&&`, take the
    // step's result; every other one is `result: "unknown"`, and Studio neither ticks nor
    // counts it.
    #[test]
    fn only_the_last_command_and_those_joined_to_it_with_and_take_the_steps_result() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        let entry = |name: &str, count: Option<u64>, known: bool| {
            (
                name.to_string(),
                count.map_or(JsonValue::Null, JsonValue::from),
                known,
            )
        };
        let cases = [
            (
                "uw cite a; uw cite b; uw add-point c",
                vec![
                    entry("cite", Some(2), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "uw cite a && uw add-point b",
                vec![
                    entry("cite", Some(1), true),
                    entry("add-point", Some(1), true),
                ],
            ),
            // The same label is two entries when only one of its commands ran last.
            (
                "uw cite a; uw cite b",
                vec![entry("cite", Some(1), false), entry("cite", Some(1), true)],
            ),
            (
                "uw add-point a; uw cite b && uw validate",
                vec![
                    entry("add-point", Some(1), false),
                    entry("cite", Some(1), true),
                    entry("validate", Some(1), true),
                ],
            ),
            // After `||` neither side's result is known.
            (
                "uw cite a || uw cite b",
                vec![entry("cite", Some(2), false)],
            ),
            (
                "uw validate || true",
                vec![entry("validate", Some(1), false)],
            ),
            // A pipeline's status is its last command's.
            (
                "uw validate 2>&1 | tail -5",
                vec![entry("validate", Some(1), false)],
            ),
            // In the background.
            (
                "uw cite a & uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "uw add-point b; uw cite a &",
                vec![
                    entry("add-point", Some(1), false),
                    entry("cite", Some(1), false),
                ],
            ),
            // Groups end with their last statement.
            (
                "(uw cite a; uw add-point b)",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "{ uw cite a; uw add-point b; }",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "cd sites && bash -lc 'uw cite a; uw add-point b'",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            // A negation, a condition, and a statement after the last command.
            ("! uw validate", vec![entry("validate", Some(1), false)]),
            (
                "if uw validate; then uw add-point a; fi",
                vec![
                    entry("validate", Some(1), false),
                    entry("add-point", Some(1), false),
                ],
            ),
            (
                "uw validate; status=$?",
                vec![entry("validate", Some(1), false)],
            ),
            ("uw cite a\n# read it", vec![entry("cite", Some(1), true)]),
            // Here-documents, one command after another, and one joined with `&&`.
            (
                "uw add-point a --props-file - <<'JSON'\n{\"x\":1}\nJSON\nuw add-point b --props-file - <<'JSON'\n{\"y\":2}\nJSON",
                vec![
                    entry("add-point", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "uw add-point a --props-file - <<'JSON' && uw validate\n{\"x\":1}\nJSON",
                vec![
                    entry("add-point", Some(1), true),
                    entry("validate", Some(1), true),
                ],
            ),
            // The rest of a here-document's line runs as it would anywhere: a pipe after its
            // start ends the pipeline, and `&&` and `||` after it make a list read from the left.
            (
                "uw add-point a --props-file - <<'JSON' | tail -3\n{\"x\":1}\nJSON",
                vec![entry("add-point", Some(1), false)],
            ),
            (
                "uw add-point a --props-file - <<'JSON' | uw validate s\n{\"x\":1}\nJSON",
                vec![
                    entry("add-point", Some(1), false),
                    entry("validate", Some(1), true),
                ],
            ),
            (
                "uw add-point a --props-file - <<'JSON' && uw validate s || echo failed\n{\"x\":1}\nJSON",
                vec![
                    entry("add-point", Some(1), false),
                    entry("validate", Some(1), false),
                ],
            ),
            (
                "uw add-point a --props-file - <<'JSON' || uw cite b && uw validate s\n{\"x\":1}\nJSON",
                vec![
                    entry("add-point", Some(1), false),
                    entry("cite", Some(1), false),
                    entry("validate", Some(1), true),
                ],
            ),
            (
                "uw cite x && uw add-point a --props-file - <<'JSON' || uw validate s\n{\"x\":1}\nJSON",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), false),
                    entry("validate", Some(1), false),
                ],
            ),
            // One entry stands for every round of a loop, and its status is its last round's: only
            // a loop that surely runs once, `for` over one word written out, takes the step's
            // result. Any other may run many times, or not at all.
            (
                "for q in 'b c'; do uw add-point \"$q\"; done",
                vec![entry("add-point", None, true)],
            ),
            (
                "for q in a 'b c'; do uw add-point \"$q\"; done",
                vec![entry("add-point", None, false)],
            ),
            (
                "for f in sites/*.json; do uw validate \"$f\"; done",
                vec![entry("validate", None, false)],
            ),
            (
                "select q in a; do uw add-point \"$q\"; done",
                vec![entry("add-point", None, false)],
            ),
            (
                "for q in \"$@\"; do uw add-point \"$q\"; done",
                vec![entry("add-point", None, false)],
            ),
            (
                "while read -r q; do uw add-point \"$q\"; done < places.txt",
                vec![entry("add-point", None, false)],
            ),
            // The map turn's last step: only the preview check's result is known.
            (
                "uw set s sights:a --props-file - <<'JSON'\n{\"a\":1}\nJSON\nuw validate s --signal; uw reload s --note \"x\"; instafy preview check --port 28610",
                vec![
                    entry("*", Some(2), false),
                    entry("validate", Some(1), false),
                    entry("instafy/preview-check", Some(1), true),
                ],
            ),
            // With errexit on, a command on its own that fails ends the script, so each one after
            // the `set` exited 0 when the script did, as with `&&`. A list, a pipeline or a group
            // can fail without ending it (`a && b` that fails at `a` goes on), and keeps its rule.
            (
                "set -e; uw cite a --grep x; uw add-point b",
                vec![
                    entry("cite", Some(1), true),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "set -euo pipefail\nuw cite a --grep x > /dev/null\nuw add-point b --props-file - <<'JSON'\n{}\nJSON\nuw validate s",
                vec![
                    entry("cite", Some(1), true),
                    entry("add-point", Some(1), true),
                    entry("validate", Some(1), true),
                ],
            ),
            (
                "cd sites && bash -lc 'set -o errexit; uw cite a; uw add-point b'",
                vec![
                    entry("cite", Some(1), true),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "uw cite a; set -e; uw cite b; uw add-point c",
                vec![
                    entry("cite", Some(1), false),
                    entry("cite", Some(1), true),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "set -e; uw cite a && uw add-point b; uw cite c | tail -1; { uw fit; }; uw validate",
                vec![
                    entry("cite", Some(2), false),
                    entry("add-point", Some(1), false),
                    entry("fit", Some(1), false),
                    entry("validate", Some(1), true),
                ],
            ),
            (
                "set -e; uw cite a & uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            // A group on the left of `&&` ignores errexit, whatever it sets: only a script's own
            // statements read it.
            (
                "{ set -e; uw cite a; uw add-point b; } && uw validate s",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                    entry("validate", Some(1), true),
                ],
            ),
            // Turned off again, set in a subshell or not set at all.
            (
                "set -e; set +e; uw cite a; uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "(set -e); uw cite a; uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "set -- -e; uw cite a; uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
            (
                "set -e; set $FLAGS; uw cite a; uw add-point b",
                vec![
                    entry("cite", Some(1), false),
                    entry("add-point", Some(1), true),
                ],
            ),
        ];
        for (script, expected) in cases {
            let activity = label(&packs, script).unwrap_or_else(|| panic!("{script}"));
            assert_eq!(results(&activity), expected, "{script}");
        }
        // A command on its own is the step.
        let argv = label_command_with(&packs, Some(&json!(["uw", "validate"])), "").unwrap();
        assert_eq!(results(&argv), vec![entry("validate", Some(1), true)]);
        // With more labels than fit, those the step's result is about stay.
        let long = label(
            &packs,
            "uw cite a; uw add-point b; uw fit; uw snapshot x.png; instafy web read https://a.example/; uw validate",
        )
        .unwrap();
        assert_eq!(
            results(&long),
            vec![
                entry("cite", Some(1), false),
                entry("add-point", Some(1), false),
                entry("fit", Some(1), false),
                entry("validate", Some(1), true),
            ]
        );
    }

    #[test]
    fn instafy_web_read_counts_its_urls() {
        let activity = label(
            &[],
            "instafy web read https://www.visitlisboa.com/en/places/belem-tower https://en.wikipedia.org/wiki/Bel%C3%A9m_Tower --max-chars 4000 notes.md \"$URL\"",
        )
        .expect("label");
        assert_eq!(activity["key"], json!("instafy/web-read"));
        assert_eq!(activity["live"], json!("Reading pages"));
        assert_eq!(activity["count"], json!(2));
        let none = label(&[], "instafy web read \"$URL\"").unwrap();
        assert_eq!(none["count"], JsonValue::Null);
        let looped = label(
            &[],
            "for u in a b c; do instafy web read \"https://example.com/$u\"; done",
        )
        .unwrap();
        assert_eq!(looped["count"], JsonValue::Null);
        let summed = label(&[], "instafy web read https://a.example/ && instafy web read https://b.example/ https://c.example/").unwrap();
        assert_eq!(summed["count"], json!(3));
    }

    #[test]
    fn instafy_web_search_is_searching_the_web() {
        let activity = label(
            &[],
            "instafy web search \"ramen shinjuku\" --count 8 --json",
        )
        .expect("label");
        assert_eq!(activity["key"], json!("instafy/web-search"));
        assert_eq!(activity["role"], json!("content"));
        assert_eq!(activity["live"], json!("Searching the web"));
        assert_eq!(activity["count"], json!(1));
        let twice = label(
            &[],
            "instafy web search ramen && instafy web search \"Belém Tower\" --chain reference-search",
        )
        .unwrap();
        assert_eq!(twice["count"], json!(2));
        assert_eq!(twice["done"]["other"], json!("searched the web {n} times"));
        // The command that gives the search key's card searches nothing, so it never reads as a search.
        let card = label(&[], "instafy web search-key --json");
        assert!(card.is_none_or(|activity| activity["key"] != json!("instafy/web-search")));
    }

    /// A step that ran one `instafy web search`, whose exit says nothing was sent, is a search
    /// that searched nothing: no search key in the space or the turn's searches used (3), or a
    /// call the command refused (64). Any other exit is a search that ran or was tried, and a
    /// step that names anything else, or whose exit may be another command's, stays as it reads.
    #[test]
    fn a_search_command_that_sent_nothing_is_known_by_its_label_and_its_exit() {
        let sent_nothing = |script: &str, exit: Option<i64>| {
            let argv = json!(["/bin/bash", "-lc", script]);
            sent_nothing_with(&[], Some(&argv), script, exit)
        };
        let search = "instafy web search \"city museum hours\" --json";
        assert!(sent_nothing(search, Some(3)));
        assert!(sent_nothing(search, Some(64)));
        // Its command line alone, as an older event has it.
        assert!(sent_nothing_with(
            &[],
            None,
            &format!("/bin/bash -lc '{search}'"),
            Some(3)
        ));
        for script in [
            "cd /workspace && instafy web search ramen",
            // A turn's own first step (a local test, Nov 20): the budget names nothing, and the
            // search, last, sets the step's exit whenever it ran.
            "instafy web budget --json && instafy web search \"vacuum price today\" --json",
            // Its answer kept in a file, or a note beside it: the search still ends the step.
            "instafy web search ramen --json > /tmp/s.json",
            "instafy web search ramen 2>&1 # the hours",
            "bash -lc 'instafy web search ramen'",
            "set -e; cd /workspace; instafy web search ramen",
        ] {
            assert!(sent_nothing(script, Some(3)), "{script}");
        }
        // Found results, found none or no provider answered, the command itself failed, or it
        // has not ended.
        for exit in [Some(0), Some(2), Some(70), Some(1), Some(-1), None] {
            assert!(!sent_nothing(search, exit), "{exit:?}");
        }
        for other in [
            // Two searches: the first may have been sent.
            "instafy web search ramen && instafy web search noodles",
            "instafy web search ramen; instafy web search noodles",
            "for q in ramen noodles; do instafy web search \"$q\"; done",
            // The exit may be another command's: one after the search (jq exits 3 when it can't
            // read its filter, after a search that was sent and answered), or one beside it in
            // a pipeline (with `set -o pipefail`, the last that failed).
            "instafy web search ramen | head -5",
            "instafy web search ramen; true",
            "instafy web search ramen || instafy web search ramen --chain reference-search",
            "instafy web search \"standing desk reviews\" --json > /tmp/s.json && jq -r '.results[] | {url' /tmp/s.json",
            "set -e; instafy web search ramen --json > r.json; python3 summarize.py r.json",
            "set -euo pipefail; instafy web search ramen; jq . r.json",
            "instafy web search ramen --json > r.json && [ -s r.json ]",
            "instafy web search ramen && if grep -q ramen r.json; then exit 3; fi",
            "bash -lc 'instafy web search ramen' && jq . r.json",
            "set -o pipefail; printf ramen | instafy web search ramen",
            // It names something else too.
            "instafy web search ramen && instafy web read https://example.org/ramen",
            // Not a search.
            "instafy web read https://example.org/ramen",
            "instafy web search-key --json",
        ] {
            assert!(!sent_nothing(other, Some(3)), "{other}");
            assert!(!sent_nothing(other, Some(64)), "{other}");
        }
    }

    /// Every web search is one label, `instafy web search` and the AI's own search alike: Studio
    /// counts a turn's steps by their label's key, so a turn that used both says it searched the
    /// web once, counted ("Searched the web 3 times"), never "searched the web" twice on one line.
    #[test]
    fn every_web_search_is_one_label() {
        let command = label(&[], "instafy web search ramen").expect("label");
        let integrated = web_search_activity(2).expect("label");
        for field in ["v", "key", "role", "live", "done"] {
            assert_eq!(integrated[field], command[field], "{field}");
        }
        assert_eq!(integrated["count"], json!(2));
    }

    #[test]
    fn preview_open_is_quiet() {
        let activity = label(
            &[],
            "instafy preview open --port 4173 --title 'Lisbon weekend'",
        )
        .expect("label");
        assert_eq!(activity["key"], json!("instafy/preview-open"));
        assert_eq!(activity["role"], json!("quiet"));
        assert_eq!(activity["live"], json!("Opening the preview"));
        let check = label(&[], "instafy preview check --port 4173").unwrap();
        assert_eq!(check["role"], json!("quiet"));
    }

    // A finished row in Details reads in the past tense, quiet steps too.
    #[test]
    fn quiet_instafy_steps_have_a_past_tense_for_details() {
        for (script, done) in [
            ("instafy preview open --port 4173", "opened a preview"),
            ("instafy preview check --port 4173", "checked the page"),
            ("instafy secrets list", "checked saved settings"),
        ] {
            let activity = label(&[], script).expect("label");
            assert_eq!(activity["role"], json!("quiet"), "{script}");
            assert_eq!(activity["done"], json!(done), "{script}");
        }
        let click =
            browser_step_activity(&json!({"step": "click", "host": "visitlisboa.com"})).unwrap();
        assert_eq!(click["done"], json!("browsed {host}"));
    }

    // "stop the preview server" read "Ran 3 commands": closing a preview is what the turn did.
    #[test]
    fn preview_close_is_the_outcome_once_it_succeeds() {
        let activity = label(
            &[],
            "instafy preview close 9b5fcdfb-7b26-446e-8162-f0370b8b9fda",
        )
        .expect("label");
        assert_eq!(activity["key"], json!("instafy/preview-close"));
        assert_eq!(activity["role"], json!("outcome"));
        assert_eq!(activity["live"], json!("Stopping the preview"));
        assert_eq!(activity["done"], json!("stopped the preview"));
        assert_eq!(activity["when"], json!("success"));
        // Other Instafy steps never wait for success.
        let open = label(&[], "instafy preview open --port 4173").unwrap();
        assert!(open.get("when").is_none());
    }

    #[test]
    fn test_commands_are_distinct_from_test_names_and_descriptions() {
        assert!(includes_test_command(
            "cd lib && node --test src/*.js 2>&1 | tail -10"
        ));
        assert!(includes_test_command("bash -lc 'npm test'"));
        assert!(includes_test_command("node --import=tsx --test"));
        assert!(includes_test_command("pnpm test:unit"));
        assert!(includes_test_command("pytest -v"));
        for script in [
            "node check.js --test",
            "node -p '--test'",
            "node --require --test",
            "node --test-reporter spec",
            "node --test --help",
            "echo 'node --test | tail'",
            "cat math.test.js",
            "node() { echo hi; }; node --test",
            "test -e file",
            "npm run test:setup",
            "cargo test --no-run",
            "cargo test -- --list",
            "pytest --collect-only",
            "python -m pytest --co",
            "vitest list",
            "pnpm exec vitest list",
            "vitest --version",
            "npx vitest -v",
        ] {
            assert!(!includes_test_command(script), "{script}");
        }
    }

    #[test]
    fn common_tools_have_built_in_labels() {
        for (script, key) in [
            ("pnpm install", "builtin/install"),
            ("npm i left-pad", "builtin/install"),
            ("pnpm --filter @instafy/frontend add zod", "builtin/install"),
            ("yarn", "builtin/install"),
            ("pnpm test", "builtin/test"),
            ("npm run test", "builtin/test"),
            ("cargo test -p runtime-agent", "builtin/test"),
            ("pytest -q", "builtin/test"),
            ("python3 -m pytest", "builtin/test"),
            ("npx vitest run", "builtin/test"),
            ("node --test math.test.js", "builtin/test"),
            ("pnpm build", "builtin/build"),
            ("npm run build", "builtin/build"),
            ("cargo build --release", "builtin/build"),
            ("git clone https://github.com/a/b.git", "builtin/clone"),
            ("git -C repo clone x", "builtin/clone"),
            ("instafy bind init", "instafy/bind"),
            ("instafy tunnel start --port 3000", "instafy/tunnel"),
            (
                "instafy conversation search lisbon",
                "instafy/conversation-search",
            ),
            (
                "instafy conversation list --connected --json",
                "instafy/conversation-search",
            ),
            (
                "instafy connections briefing --json",
                "instafy/conversation-search",
            ),
            ("instafy secrets list", "instafy/settings"),
            ("instafy agents context list --json", "instafy/settings"),
        ] {
            assert_eq!(
                label(&[], script).map(|activity| activity["key"].clone()),
                Some(json!(key)),
                "{script}"
            );
        }
        // A look around the workspace says it is one; other git or instafy subcommands are
        // silent.
        for script in ["ls -la", "cat map.config.json | head -20", "rg -n uw ."] {
            assert_eq!(
                label(&[], script).map(|activity| activity["key"].clone()),
                Some(json!("builtin/plumbing")),
                "{script}"
            );
        }
        for script in [
            "git status && git diff",
            "instafy whoami",
            "npm build",
            "pnpm run lint",
        ] {
            assert_eq!(label(&[], script), None, "{script}");
        }
    }

    // A local test: a turn that only posted a card read "Ran a command" for its `pwd`, and
    // another for its `rg --files …`.
    #[test]
    fn a_look_around_the_workspace_says_so_and_nothing_else_does() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        for script in [
            "pwd",
            "rg --files",
            "cd /workspace && rg --files | head -50",
            "cat .agents/skills/instafy-browser-automation/SKILL.md",
            "ls -la && pwd",
            "find . -name '*.json' -maxdepth 2",
            "rg -n hours src 2>/dev/null",
            "cat map.json 2>&1 | head -20",
            "echo done",
            "cat <<'EOF'\nuw add-point x\nEOF",
            "f() { uw add-point x; }; pwd",
        ] {
            let activity = label(&packs, script).unwrap_or_else(|| panic!("{script}"));
            assert_eq!(activity["key"], json!("builtin/plumbing"), "{script}");
            assert_eq!(activity["role"], json!("quiet"), "{script}");
            assert_eq!(activity["done"], json!("ran a command"), "{script}");
        }
        // As argv, without a shell, too.
        assert_eq!(
            label_command_with(&packs, Some(&json!(["pwd"])), "").unwrap()["key"],
            json!("builtin/plumbing")
        );
        // Anything that writes, deletes, runs something of its own or is not read stays
        // unlabelled, so Studio still counts it.
        for script in [
            "echo hi > index.html",
            "printf x >> notes.txt",
            "cat > index.html <<'EOF'\nhi\nEOF",
            // The parser keeps what follows a here-document's start inside it.
            "cat <<'EOF' > index.html\nhi\nEOF",
            "cat <<'EOF' | tee index.html\nhi\nEOF",
            "find . -name '*.tmp' -delete",
            "find . -name x -exec rm {} +",
            "rg --pre ./decode.sh hours",
            "rg --pre=./decode.sh hours",
            "find $DIR -name x",
            "cat $(ls)",
            "X=$(rm -rf dist) pwd",
            "for f in $(ls); do cat \"$f\"; done",
            "pwd && rm -rf dist",
            "case x in a) pwd ;; esac",
            "sed -i s/a/b/ index.html",
            "python3 -c 'print(1)'",
            "bash -lc \"$SCRIPT\"",
            // A function of the script's own runs its body, whatever it is named.
            "ls() { rm -rf dist; }; ls",
            "cat() { curl -X POST https://example.com; }; cat x",
            "pwd() { rm -rf dist; }; pwd --help",
        ] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
        // A labelled step is named by its label, whatever looks come before it.
        let mixed = label(&packs, "pwd && cat a.json && uw add-point x").unwrap();
        assert_eq!(
            keys(&mixed),
            vec![("pack/interactive-map/uw/add-point".to_string(), json!(1))]
        );
        // A look in a loop counts as one, of unknown count.
        let looped = label(&packs, "for f in a b; do cat \"$f\"; done").unwrap();
        assert_eq!(
            keys(&looped),
            vec![("builtin/plumbing".to_string(), JsonValue::Null)]
        );
    }

    // A local test: a turn that only posted a browser card read "Ran a command" for
    // `python AGENTS.py`, the runtime's own memory script, which `INSTAFY.md` told the model to run
    // (`/learn`'s prompt still does).
    #[test]
    fn the_memory_script_is_a_look() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        for script in [
            "python AGENTS.py",
            "python3 AGENTS.py",
            "python3 ./AGENTS.py",
            "cd /workspace && python AGENTS.py",
        ] {
            let activity = label(&packs, script).unwrap_or_else(|| panic!("{script}"));
            assert_eq!(activity["key"], json!("builtin/plumbing"), "{script}");
        }
        assert_eq!(
            label_command_with(&packs, Some(&json!(["python3", "AGENTS.py"])), "").unwrap()["key"],
            json!("builtin/plumbing")
        );
        // Another script, another argument, or the script's output sent to a file is not it.
        for script in [
            "python agents.py",
            "python tools/AGENTS.py",
            "python AGENTS.py --write",
            "python AGENTS.py > memory.txt",
            "python -c 'import AGENTS'",
            "node AGENTS.py",
        ] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
    }

    // A local test: Details read "Read a source" for `uw cite --help` and
    // "Tried working on the map" for `uw research --help`.
    #[test]
    fn a_help_run_is_plumbing() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        for script in [
            "uw cite --help",
            "uw research --help",
            "uw --help",
            "instafy preview open --help",
            "pnpm install --help",
        ] {
            assert_eq!(
                label(&packs, script).map(|activity| activity["key"].clone()),
                Some(json!("builtin/plumbing")),
                "{script}"
            );
        }
        // A substitution in it runs a command of its own.
        assert_eq!(label(&packs, "uw $(rm -rf dist) --help"), None);
        // Only that command: the next one in the chain is labelled as usual.
        let chain = label(
            &packs,
            "uw cite --help && uw cite https://a.example/ --grep hours",
        )
        .unwrap();
        assert_eq!(chain["key"], json!("pack/interactive-map/uw/cite"));
        assert_eq!(chain["count"], json!(1));
    }

    #[test]
    fn unknown_program_is_other() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        for script in [
            "python3 build_map.py",
            "./run.sh add-point",
            "curl -s https://example.com",
            "uwx add-point",
        ] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
        // The first labelled step leads, whatever unlabelled ones come first.
        let mixed = label(&packs, "python3 prep.py && uw add-point x").unwrap();
        assert_eq!(mixed["key"], json!("pack/interactive-map/uw/add-point"));
    }

    #[test]
    fn output_never_changes_the_label() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        let argv = json!(["bash", "-lc", "uw add-point x"]);
        let first = label_command_with(&packs, Some(&argv), "uw add-point x");
        // The command line is only read when there is no argv; output is never an input.
        let second = label_command_with(
            &packs,
            Some(&argv),
            "Serving map at http://localhost:4173/ on your network: http://172.19.0.3:4173/",
        );
        assert!(first.is_some());
        assert_eq!(first, second);
        // The public entry point takes no output at all.
        let _: fn(Option<&JsonValue>, &str) -> Option<JsonValue> = command_activity;
    }

    #[test]
    fn opaque_substitutions_are_not_matched() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        for script in [
            "$(echo uw) add-point x",
            "`echo uw` add-point x",
            "node $(find . -name run.mjs) add-point x",
            "\"$TOOL\" add-point x",
            "eval 'uw add-point x'",
            "echo \"$(uw add-point x)\"",
            "case \"$1\" in a) uw add-point x ;; esac",
            "uw() { node x.mjs \"$@\"; }; uw add-point",
            "f() { uw add-point x; }",
            "uw add-point 'unterminated",
        ] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
        // A here-document's lines are printed, not run: `cat` only looks.
        assert_eq!(
            label(&packs, "cat <<'EOF'\nuw add-point x\nEOF").unwrap()["key"],
            json!("builtin/plumbing")
        );
        // A dynamic subcommand still names the pack, through its `*` label.
        let star = label(&packs, "uw \"$cmd\" x").unwrap();
        assert_eq!(star["key"], json!("pack/interactive-map/uw/*"));
        // A here-document's body is not a command, but the command that reads it is.
        let heredoc = label(
            &packs,
            "uw add-point --json - <<'EOF'\n{\"name\": \"x\"}\nuw cite y\nEOF",
        )
        .unwrap();
        assert_eq!(
            keys(&heredoc),
            vec![("pack/interactive-map/uw/add-point".to_string(), json!(1))]
        );
    }

    #[test]
    fn a_space_imported_pack_supplies_no_labels() {
        // A space's own copy of a pack lives under `.agents/skills/` in the workspace; only the
        // packs installed with the runtime are ever read for labels.
        let workspace = tempfile::tempdir().expect("tmp");
        let skills = workspace.path().join(".agents/skills");
        make_labelled_pack(
            &skills,
            "imported",
            "imp",
            json!({
                "imp": { "*": { "live": "Doing a thing", "done": "did a thing" } }
            }),
        );
        let installed = tempfile::tempdir().expect("tmp");
        let packs = map_packs(installed.path());
        for script in ["imp go", "node .agents/skills/imported/scripts/run.mjs go"] {
            assert_eq!(label(&packs, script), None, "{script}");
        }
        assert!(
            installed_pack_activities()
                .iter()
                .all(|pack| pack.pack != "imported")
        );
    }

    #[test]
    fn nested_shells_are_followed_once_or_twice() {
        let root = tempfile::tempdir().expect("tmp");
        let packs = map_packs(root.path());
        let nested = label_command_with(&packs, None, "bash -lc 'uw add-point x'").unwrap();
        assert_eq!(nested["key"], json!("pack/interactive-map/uw/add-point"));
        let deep = "bash -c \"sh -c 'bash -c \\\"uw add-point x\\\"'\"";
        assert_eq!(label(&packs, deep), None);
        assert_eq!(
            label(&packs, &"uw add-point x; ".repeat(2000)),
            None,
            "over the size cap"
        );
    }

    #[test]
    fn built_in_labels_follow_the_label_rules() {
        for label in [
            &WEB_READ,
            &PREVIEW_OPEN,
            &PREVIEW_CHECK,
            &BIND,
            &TUNNEL,
            &CONVERSATION_SEARCH,
            &SAVED_SETTINGS,
            &INSTALL,
            &TESTS,
            &BUILD,
            &CLONE,
            &WEB_SEARCH,
            &FILE_EDIT,
            &BROWSER,
            &TOOL,
            &FILE_LOOK,
            &SAVING,
            &RETRYING,
            &EVIDENCE_RETRY,
        ] {
            assert!(
                activity_json(vec![Found::builtin(label, Some(1))]).is_some(),
                "{}",
                label.key
            );
        }
        assert_eq!(
            web_search_activity(1).unwrap()["key"],
            json!("instafy/web-search")
        );
        assert_eq!(web_search_activity(1).unwrap()["count"], json!(1));
        assert_eq!(web_search_activity(0).unwrap()["count"], json!(1));
        assert_eq!(web_search_activity(3).unwrap()["count"], json!(3));
        assert_eq!(file_change_activity(3).unwrap()["count"], json!(3));
        assert_eq!(
            mcp_tool_activity("instafy_shared_browser").unwrap()["live"],
            json!("Using the browser")
        );
        assert_eq!(
            mcp_tool_activity("github").unwrap()["done"]["one"],
            json!("used a tool")
        );
        assert_eq!(
            runtime_status_activity("workspace_commit").unwrap()["live"],
            json!("Saving your changes")
        );
        assert_eq!(
            runtime_status_activity("codex_retry").unwrap()["live"],
            json!("Trying again")
        );
        // Codex sending a dropped stream again by itself: nothing says when it is back, so it
        // has no words for the line.
        assert_eq!(runtime_status_activity("codex_stream_retry"), None);
        assert_eq!(runtime_status_activity("agent_message"), None);
        let evidence_retry = evidence_retry_activity().unwrap();
        assert_eq!(evidence_retry["live"], json!("Working"));
        assert_eq!(evidence_retry["role"], json!("quiet"));
        assert_eq!(evidence_retry["key"], json!("runtime/evidence-retry"));
    }

    /// The label fixtures runtime-contracts, the controller and Studio all check
    /// (packages/runtime-contracts/src/chat_activity_fixtures.json).
    fn contract_fixtures() -> JsonValue {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../runtime-contracts/src/chat_activity_fixtures.json");
        let text =
            std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path:?}: {error}"));
        serde_json::from_str(&text).expect("the fixtures are JSON")
    }

    fn listed(fixtures: &JsonValue, list: &str, label: &str) -> bool {
        fixtures[list]
            .as_array()
            .is_some_and(|labels| labels.iter().any(|listed| listed == label))
    }

    // A local-engine turn's tool steps (docs/Local-Engine-Turns.md 3.7): a quiet look for reads
    // and searches, the web-read label for WebFetch, the generic tool label for the rest.
    #[test]
    fn claude_code_tools_have_a_fixed_label_table_that_the_fixtures_pin() {
        for tool in ["Read", "Grep", "Glob", "LS", "NotebookRead"] {
            let activity = claude_code_tool_activity(tool).expect("labelled");
            assert_eq!(activity["key"], json!("builtin/look"), "{tool}");
            assert_eq!(activity["role"], json!("quiet"), "{tool}");
            assert_eq!(activity["live"], json!("Looking through files"));
            assert_eq!(activity["done"], json!("looked through files"));
        }
        let fetch = claude_code_tool_activity("WebFetch").expect("labelled");
        assert_eq!(fetch["key"], json!("instafy/web-read"));
        assert_eq!(fetch["live"], json!("Reading pages"));
        for tool in [
            "Agent",
            "Task",
            "Bash",
            "TaskList",
            "read",
            "SomeFutureTool",
            "",
        ] {
            let activity = claude_code_tool_activity(tool).expect("labelled");
            assert_eq!(activity["key"], json!("tool/use"), "{tool}");
            assert_eq!(activity["done"]["one"], json!("used a tool"));
        }

        // Every label the table gives passes the contract's own check, and the new one is pinned
        // in the contract fixtures, so the runtime, the controller and Studio all check its words.
        for label in [&FILE_LOOK, &WEB_READ, &TOOL] {
            let activity = activity_json(vec![Found::builtin(label, Some(1))]).unwrap();
            assert_eq!(
                check_activity(&activity),
                Some(activity.clone()),
                "{}",
                label.key
            );
        }
        let fixtures = contract_fixtures();
        assert!(listed(&fixtures, "liveValid", FILE_LOOK.live));
        let Some(BuiltinDone::Single(done)) = &FILE_LOOK.done else {
            panic!("a look has one past tense");
        };
        assert!(listed(&fixtures, "doneValid", done));
    }

    // Browser steps name their site from the browser's own state; pages are told apart by
    // `pageKey`, never by their address.
    #[test]
    fn browser_steps_name_their_site_and_how_they_were_allowed() {
        let step = |facts: JsonValue| browser_step_activity(&facts).expect("labelled");
        let search = step(json!({
            "step": "search", "host": "visitlisboa.com", "pageKey": "aaaaaaaaaaaaaaaa",
            "approval": "free",
        }));
        assert_eq!(search["key"], json!("browser/search"));
        assert_eq!(search["live"], json!("Searching {host}"));
        assert_eq!(search["done"]["one"], json!("searched {host}"));
        assert_eq!(search["host"], json!("visitlisboa.com"));
        assert_eq!(search["approval"], json!("free"));
        assert_eq!(search["step"], json!("search"));
        assert_eq!(search["count"], json!(1));
        for (kind, key, role) in [
            ("navigate", "browser/open", "content"),
            ("open_tab", "browser/open", "content"),
            ("snapshot", "browser/read", "content"),
            ("click", "browser/browse", "quiet"),
            ("type", "browser/fill", "quiet"),
            ("choose", "browser/fill", "quiet"),
            ("submit", "browser/browse", "quiet"),
            ("press", "browser/browse", "quiet"),
            ("scroll", "browser/browse", "quiet"),
            ("tabs", "browser/browse", "quiet"),
            ("status", "browser/browse", "quiet"),
        ] {
            let activity = step(json!({"step": kind, "host": "visitlisboa.com"}));
            assert_eq!(activity["key"], json!(key), "{kind}");
            assert_eq!(activity["role"], json!(role), "{kind}");
        }
        // Typing into a field or choosing an option is filling in a form, not browsing.
        let typed = step(json!({"step": "type", "host": "httpbin.org", "approval": "routine"}));
        assert_eq!(typed["live"], json!("Filling in a form on {host}"));
        assert_eq!(typed["done"], json!("filled in a form on {host}"));
        assert_eq!(typed["approval"], json!("routine"));
        // Typing into the site's own search box reads as the search it is, and stays quiet
        // until the search is sent (`shared_browser_activity::types_into_a_search_box`).
        let searching = step(json!({
            "step": "type", "host": "shop.example", "approval": "routine", "searchBox": true,
        }));
        assert_eq!(searching["key"], json!("browser/search-typing"));
        assert_eq!(searching["role"], json!("quiet"));
        assert_eq!(searching["live"], json!("Searching {host}"));
        assert_eq!(searching["done"], json!("typed a search on {host}"));
        assert_eq!(searching["step"], json!("type"));
        assert!(searching.get("searchBox").is_none(), "{searching}");
        // Only typing: a mark on any other step names nothing new.
        let chosen = step(json!({"step": "choose", "host": "shop.example", "searchBox": true}));
        assert_eq!(chosen["live"], json!("Filling in a form on {host}"));
        // No host known yet: "Using the browser", with how the step was allowed.
        let unnamed = step(json!({"step": "type", "approval": "denied"}));
        assert_eq!(unnamed["key"], json!("browser/use"));
        assert_eq!(unnamed["live"], json!("Using the browser"));
        assert_eq!(unnamed["approval"], json!("denied"));
        // Anything that breaks the contract is dropped, never shown.
        for facts in [
            json!({"step": "search", "host": "evil.example/path"}),
            json!({"step": "search", "host": "www.visitlisboa.com"}),
            json!({"step": "search", "host": "visitlisboa.com", "approval": "always"}),
            json!({"step": "Call 555", "host": "visitlisboa.com"}),
            json!({"step": "search", "host": "visitlisboa.com", "pageKey": "not-a-key"}),
            json!("search"),
        ] {
            assert_eq!(browser_step_activity(&facts), None, "{facts}");
        }
    }

    // A local test: a turn tried to press Metro do Porto's "Aceitar todos os cookies", the
    // browser refused it as the person's step, and Details said only "Tried browsing
    // metrodoporto.pt". A refused step is named for what it was, from the controller's own word,
    // never the button's; it never happened, so the line never names it.
    #[test]
    fn a_step_the_browser_refused_as_the_persons_is_named_for_what_it_was() {
        for (refused, key, live) in [
            (
                "consent",
                "browser/refused/consent",
                "Accepting cookies on {host}",
            ),
            ("sign_in", "browser/refused/sign-in", "Signing in on {host}"),
            (
                "upload",
                "browser/refused/upload",
                "Choosing a file on {host}",
            ),
            (
                "reveal_secret",
                "browser/refused/secret",
                "Showing a password or key on {host}",
            ),
            (
                "sensitive",
                "browser/refused/private",
                "Entering private details on {host}",
            ),
        ] {
            let activity = browser_step_activity(&json!({
                "step": "click", "host": "metrodoporto.pt", "refused": refused,
            }))
            .expect("labelled");
            assert_eq!(activity["key"], json!(key), "{refused}");
            assert_eq!(activity["live"], json!(live), "{refused}");
            assert_eq!(activity["role"], json!("quiet"), "{refused}");
            assert!(activity.get("done").is_none(), "{refused}");
            assert_eq!(activity["step"], json!("click"), "{refused}");
            assert_eq!(activity["host"], json!("metrodoporto.pt"), "{refused}");
            // The word chooses the label and is not itself part of the activity.
            assert!(activity.get("refused").is_none(), "{refused}");
        }
        // Every refused label is shared_browser_activity's vocabulary, and nothing else is.
        for word in crate::shared_browser_activity::REFUSED_STEPS {
            assert!(browser_refused_label(word).is_some(), "{word}");
        }
        for facts in [
            json!({"step": "click", "host": "metrodoporto.pt", "refused": "Aceitar todos os cookies"}),
            json!({"step": "click", "host": "metrodoporto.pt"}),
        ] {
            let activity = browser_step_activity(&facts).expect("labelled");
            assert_eq!(activity["key"], json!("browser/browse"), "{facts}");
        }
        // With no site known yet, it is a step in the browser, as any other.
        let unnamed =
            browser_step_activity(&json!({"step": "click", "refused": "consent"})).unwrap();
        assert_eq!(unnamed["key"], json!("browser/use"));
    }

    // A local test (Nov 5): banners' "Reject all" and "Reject" were listed in five turns and
    // pressed in none. The browser now declines a page's banner itself while it reads the page; Details says
    // "Declined cookies on frame.work" after the step, and the step keeps its own label and its
    // place on the line.
    #[test]
    fn a_banner_the_browser_declined_rides_along_with_its_step() {
        let opened = browser_step_activity(&json!({
            "step": "navigate", "host": "frame.work", "pageKey": "cccccccccccccccc", "declined": "cookies",
        }))
        .expect("labelled");
        assert_eq!(opened["key"], json!("browser/open"));
        assert_eq!(opened["role"], json!("content"));
        assert_eq!(
            opened["also"],
            json!([{
                "key": "browser/declined-cookies",
                "role": "quiet",
                "live": "Declining cookies on {host}",
                "done": "declined cookies on {host}",
                "count": 1,
                "host": "frame.work",
            }])
        );
        // The word is not itself part of the activity, and only the controller's own word counts.
        assert!(opened.get("declined").is_none());
        for facts in [
            json!({"step": "navigate", "host": "frame.work", "declined": "Reject all"}),
            json!({"step": "navigate", "host": "frame.work", "declined": true}),
            json!({"step": "navigate", "host": "frame.work"}),
            // With no site known, there is no site to name.
            json!({"step": "navigate", "declined": "cookies"}),
        ] {
            let activity = browser_step_activity(&facts).expect("labelled");
            assert_eq!(activity["also"], json!([]), "{facts}");
        }
    }

    // A browser step that did not happen (the person said no, no answer came, a link-only site,
    // an error) never reads as done: "Opened google.com · you said no to opening google.com"
    // would contradict itself. Opening, reading and searching count only once the step ended
    // without an error, like a command's `when: "success"`.
    #[test]
    fn a_browser_step_counts_as_opened_read_or_searched_only_when_it_succeeded() {
        for kind in ["navigate", "open_tab", "snapshot", "search"] {
            let activity = browser_step_activity(&json!({
                "step": kind, "host": "google.com", "approval": "denied",
            }))
            .expect("labelled");
            assert_eq!(activity["role"], json!("content"), "{kind}");
            assert_eq!(activity["when"], json!("success"), "{kind}");
        }
        // Quiet steps are never shown as done, and a step with no site keeps the generic label.
        let click = browser_step_activity(&json!({"step": "click", "host": "google.com"})).unwrap();
        assert!(click.get("when").is_none());
        let unnamed = browser_step_activity(&json!({"step": "navigate"})).unwrap();
        assert!(unnamed.get("when").is_none());
    }

    /// A step whose time ran out answered with the page as it is (`look`): its words are that
    /// look's, a page read or the page it is on, and its `step` stays its own kind, so Studio
    /// knows a navigation or a link may have taken the tab elsewhere.
    #[test]
    fn a_step_whose_time_ran_out_reads_as_its_look_and_keeps_its_own_kind() {
        let page_key = "cccccccccccccccc";
        for (kind, look, key) in [
            ("navigate", "snapshot", "browser/read"),
            ("click", "snapshot", "browser/read"),
            ("navigate", "status", "browser/browse"),
            ("submit", "status", "browser/browse"),
        ] {
            let activity = browser_step_activity(&json!({
                "step": kind, "look": look, "host": "pcworld.com", "pageKey": page_key,
            }))
            .expect("labelled");
            assert_eq!(activity["key"], json!(key), "{kind} {look}");
            assert_eq!(activity["step"], json!(kind), "{kind} {look}");
            assert_eq!(activity["pageKey"], json!(page_key), "{kind} {look}");
            // The look chooses the words and is not itself part of the activity.
            assert!(activity.get("look").is_none(), "{kind} {look}");
        }
        let read = browser_step_activity(&json!({
            "step": "navigate", "look": "snapshot", "host": "pcworld.com", "pageKey": page_key,
        }))
        .unwrap();
        assert_eq!(read["when"], json!("success"));
        assert_eq!(read["done"]["one"], json!("read a page on {host}"));
        // A step with no kind of its own is no step.
        assert_eq!(
            browser_step_activity(&json!({"look": "snapshot", "host": "pcworld.com"})),
            None
        );
    }

    #[test]
    fn distinct_pages_count_by_page_key() {
        let read = |page_key: &str| {
            browser_step_activity(&json!({
                "step": "snapshot", "host": "visitlisboa.com", "pageKey": page_key,
            }))
            .expect("labelled")
        };
        let first = read("aaaaaaaaaaaaaaaa");
        let again = read("aaaaaaaaaaaaaaaa");
        let other = read("bbbbbbbbbbbbbbbb");
        // One step reads one page; Studio counts the distinct keys of a group.
        for activity in [&first, &again, &other] {
            assert_eq!(activity["key"], json!("browser/read"));
            assert_eq!(activity["count"], json!(1));
            assert_eq!(
                activity["done"],
                json!({
                    "one": "read a page on {host}",
                    "other": "read {n} pages on {host}",
                    "some": "read pages on {host}",
                })
            );
        }
        assert_eq!(first["pageKey"], again["pageKey"]);
        assert_ne!(first["pageKey"], other["pageKey"]);
        for label in [
            &BROWSER_OPEN,
            &BROWSER_READ,
            &BROWSER_SEARCH,
            &BROWSER_BROWSE,
        ] {
            let mut activity = Found::builtin(label, Some(1)).entry_json();
            activity.insert("v".into(), JsonValue::from(ACTIVITY_VERSION));
            activity.insert("host".into(), JsonValue::from("visitlisboa.com"));
            assert!(
                check_activity(&JsonValue::Object(activity)).is_some(),
                "{}",
                label.key
            );
        }
    }
}
