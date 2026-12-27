//! How a turn that applies its changes renames and moves files (docs/Local-Engine-Turns.md, 3.3).
//!
//! Claude Code decides, and Instafy approves nothing itself. In `acceptEdits` Claude Code approves
//! a plain `mv` whose paths are inside the folder: by itself before 2.1.340, and from then on only
//! when an allow rule names `mv`, with the same checks on the paths. [`turn_settings`] passes that
//! rule.
//!
//! The rule alone does little, because the model mostly starts with `git mv` or `mv -n`. Claude
//! Code approves neither and tells the model not to retry, so it gives up. A turn therefore also
//! gets a `PermissionRequest` hook, which Claude Code runs for each Bash call that would need an
//! approval nobody can give: runtime-agent itself, started with [`HOOK_FLAG`]. It declines a move
//! with [`HINT`], which names the form that is approved, and says nothing about any other call. It
//! never approves one, so nothing it gets wrong can let a command through.

use std::io::{Read, Write};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use super::CliVersion;
use crate::jobs::activity_labels::{self, Word, basename};

/// The flag runtime-agent's `main` answers with [`run_hook`].
pub const HOOK_FLAG: &str = "--claude-code-move-hint";

/// What the model reads when a move is declined in a form Claude Code never approves here. A plain
/// `mv` replaces an existing file, which `git mv` and `mv -n` do not, and Git on a Mac does not
/// notice a rename that only changes letter case, so the hint says both. The last sentence keeps it
/// out of Claude Code's own memory for the folder, which the person's later sessions load.
pub const HINT: &str = "Not approved in this form. To rename or move files or folders here, run a plain `mv <from> <to>`, with paths inside this folder and without options, wildcards or `cd`. That is normally approved, except for protected paths such as `.git` or `.claude`. It replaces an existing file, so check first that the new name is free. Several can be joined with `&&`, with a plain `mkdir` or `rm` among them, but with no other command. Git recognizes such a rename by itself, unless only letter case changes, so `git mv` isn't needed. Change text with the Edit tool, not `sed`. This is only about this session, so don't save it to memory.";

/// From this version `acceptEdits` approves no `mv` unless a rule allows it.
const ASKS_FROM: CliVersion = CliVersion::new(2, 1, 340);
/// The first version a run found the rule safe on (C.5). On 2.1.325 it also covered an `mv` that
/// `xargs` runs, whose paths Claude Code cannot check, which moved a file into the folder and
/// another out of it. The release notes say that ended with 2.1.347, but nobody ran the versions
/// in between.
const RULE_FROM: CliVersion = CliVersion::new(2, 1, 358);
/// The rule 2.1.340's release notes name. There is none for `git mv`, whose paths Claude Code does
/// not check: with one, it wrote into `.claude`, `.vscode` and `.husky` (C.5).
const MOVE_RULE: &str = "Bash(mv *)";

/// How long Claude Code waits for the hook. It answers in milliseconds, but macOS checks a program
/// file it has not started before, such as one an update has just replaced, and that took up to
/// 11 s. Without an answer Claude Code declines the call with its own reason.
const HOOK_TIMEOUT_SECONDS: u64 = 30;
/// The longest hook input read. The hook says nothing about a longer one.
const MAX_INPUT_BYTES: u64 = 1024 * 1024;

/// A command in the form [`HINT`] names: plain moves, alone or joined with `&&`, with `mkdir` and
/// `rm` among them. A path in the home folder counts too: it has the form, but not the place.
static HINTED_FORM: LazyLock<Regex> = LazyLock::new(|| {
    let quoted = r#"'[^']*'|"[^"$`\\]*"|\\[^\n]"#;
    let name = format!(r"(?:[\w./~@%+,:]|{quoted})(?:[\w./@%+,:=-]|{quoted})*");
    let step = format!(r"(?:mv(?:[ \t]+{name})+|(?:mkdir|rm)(?:[ \t]+(?:-\w+|{name}))+)");
    Regex::new(&format!(r"^\s*{step}(?:\s*&&\s*{step})*\s*$")).expect("the pattern is valid")
});

/// The `--settings` of a turn that applies its changes on Claude Code `version`: the rule where a
/// plain `mv` needs one, and the hook, when `hook` is the shell command that starts it. `None` from
/// 2.1.340 to 2.1.357, where every `mv` needs a rule that no run has found safe.
pub fn turn_settings(version: CliVersion, hook: Option<&str>) -> Option<Value> {
    let by_rule = version >= RULE_FROM;
    if version >= ASKS_FROM && !by_rule {
        return None;
    }
    let mut settings = Map::new();
    if by_rule {
        settings.insert("permissions".into(), json!({ "allow": [MOVE_RULE] }));
    }
    if let Some(command) = hook {
        let hook = json!({
            "type": "command",
            "command": command,
            "timeout": HOOK_TIMEOUT_SECONDS,
        });
        settings.insert(
            "hooks".into(),
            json!({ "PermissionRequest": [{ "matcher": "Bash", "hooks": [hook] }] }),
        );
    }
    (!settings.is_empty()).then_some(Value::Object(settings))
}

/// The shell command Claude Code starts the hook with: this runtime's own executable, quoted for
/// the shell, and [`HOOK_FLAG`]. `None` when it cannot be told, which costs the turn the hint and
/// nothing else.
pub fn hook_command() -> Option<String> {
    #[cfg(unix)]
    match crate::codex::hook_program() {
        Ok(program) => {
            return Some(format!(
                "{} {HOOK_FLAG}",
                crate::codex::single_quoted(&program)
            ));
        }
        Err(error) => {
            tracing::warn!(%error, "a turn on Claude Code gets no hint for the moves it declines");
        }
    }
    None
}

/// Runs the hook: reads Claude Code's `PermissionRequest` input from stdin and prints
/// [`answer`]'s, if it has one. Always returns 0: with nothing printed, Claude Code declines the
/// call as it would without the hook.
pub fn run_hook() -> i32 {
    let mut input = Vec::new();
    let read = std::io::stdin()
        .lock()
        .take(MAX_INPUT_BYTES)
        .read_to_end(&mut input);
    if read.is_ok()
        && let Some(answer) = answer(&input)
    {
        let _ = writeln!(std::io::stdout(), "{answer}");
    }
    0
}

/// The hook's answer to `input`: [`HINT`] for a Bash command that moves files, unless it already has
/// the form the hint names. Such a command is declined for its paths or by a rule of the person's,
/// and Claude Code's own reason says so.
fn answer(input: &[u8]) -> Option<Value> {
    let call: Value = serde_json::from_slice(input).ok()?;
    let is = |field: &str, wanted: &str| call.get(field).and_then(Value::as_str) == Some(wanted);
    if !is("hook_event_name", "PermissionRequest") || !is("tool_name", "Bash") {
        return None;
    }
    let command = call.pointer("/tool_input/command")?.as_str()?;
    if HINTED_FORM.is_match(command) || !Steps::of(command).move_files() {
        return None;
    }
    Some(json!({
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": { "behavior": "deny", "message": HINT },
        },
    }))
}

/// What a Bash command is to do, as far as its text tells: the files it moves, and what else of it
/// needs an approval.
#[derive(Clone, Debug, Default)]
pub struct Steps {
    /// The names of what it moves. `None` is one only the shell knows, as with a wildcard.
    moves: Vec<Option<String>>,
    /// Its other commands by program and first arguments (`git commit`, `npm run build`), and the
    /// paths outside the folder.
    others: Vec<String>,
}

impl Steps {
    /// Reads `command`, in which a path inside the folder is relative. Quoted text moves nothing
    /// (`git commit -m "mv a b"`), and neither does a program that hands `mv` to another computer
    /// (`docker exec app mv a b`).
    pub fn of(command: &str) -> Self {
        let mut steps = Self::default();
        let mut made = Vec::new();
        let mut after_cd = false;
        for words in activity_labels::script_commands(command) {
            let program = basename(&words[0].text);
            let moves = files_moved(&words);
            if moves.is_some() || NAME_FILES.contains(&program) {
                // After a `cd`, `..` may be inside the folder.
                let after_cd = after_cd || words.iter().any(|word| word.text == "-C");
                let outside = |path: &str| {
                    path.starts_with(['/', '~']) || path.starts_with("..") && !after_cd
                };
                let paths = words[1..].iter().map(|word| word.text.clone());
                steps.others.extend(paths.filter(|path| outside(path)));
            }
            after_cd |= matches!(program, "cd" | "pushd");
            match moves {
                Some(mut names) => {
                    let to = names.pop();
                    // One it made itself, such as a temporary name, is no file of its own.
                    names.retain(|name| name.is_none() || !made.contains(name));
                    steps.moves.extend(names);
                    made.extend(to);
                }
                None => steps.others.extend(needs_an_approval(&words)),
            }
        }
        let in_home = IN_HOME.captures_iter(command);
        steps.others.extend(in_home.map(|path| path[1].to_string()));
        steps
    }

    pub fn move_files(&self) -> bool {
        !self.moves.is_empty()
    }

    /// Takes out what a `later` command tries again, and returns whether nothing is left.
    pub fn settle(&mut self, later: &Self) -> bool {
        self.moves.retain(|left| {
            !later.moves.iter().any(|again| match (left, again) {
                (Some(left), Some(again)) => same(left, again),
                _ => true,
            })
        });
        // `npm test` and `npm test -- one.test.js` are the same, and so are `~/Desktop` and a file
        // in it.
        self.others.retain(|left| {
            let mut again = later.others.iter();
            !again.any(|again| again.starts_with(left) || left.starts_with(again))
        });
        self.moves.is_empty() && self.others.is_empty()
    }
}

/// Whether two commands name one file: by the same path, or one of them from further up (`src/a.js`
/// and, after a `cd src`, `a.js`).
fn same(one: &str, other: &str) -> bool {
    let [one, other] = [one, other].map(|path| {
        let path = Path::new(path);
        path.strip_prefix(".").unwrap_or(path)
    });
    one.ends_with(other) || other.ends_with(one)
}

/// A path in the home folder, wherever it stands in a command: also in an assignment, a redirect
/// or a script of its own.
static IN_HOME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|[\s'"=:(<>])((?:~|\$HOME|\$\{HOME\})/[^\s'"();&|<>]*)"#)
        .expect("the pattern is valid")
});

/// Besides `mv`, the programs whose arguments are paths and which Claude Code approves by itself
/// inside the folder, if not in every form.
const NAME_FILES: [&str; 7] = ["cd", "pushd", "mkdir", "touch", "rm", "rmdir", "cp"];

/// Programs that run the program their arguments name.
const RUNNERS: [&str; 9] = [
    "xargs", "find", "fd", "parallel", "builtin", "noglob", "nice", "stdbuf", "sudo",
];

/// The names of what one command moves and, last, of where to. `None` when it moves nothing.
fn files_moved(words: &[Word]) -> Option<Vec<Option<String>>> {
    let (program, arguments) = words.split_first()?;
    let arguments = match basename(program.exact()?) {
        "mv" => arguments,
        "git" => match git_subcommand(arguments)? {
            ("mv", arguments) => arguments,
            _ => return None,
        },
        // Only the shell knows what these hand on.
        runner if RUNNERS.contains(&runner) && name_a_move(arguments) => &[],
        _ => return None,
    };
    let names = arguments.iter().filter(|word| !is_option(word));
    let mut names: Vec<_> = names.map(|word| word.exact().map(str::to_string)).collect();
    while names.len() < 2 {
        names.insert(0, None);
    }
    Some(names)
}

/// Whether the program a [`RUNNERS`] one is to run is `mv`, or a shell with a move in its script.
fn name_a_move(arguments: &[Word]) -> bool {
    let exact = |word: &Word, wanted: &[&str]| {
        let word = word.exact().map(basename);
        word.is_some_and(|word| wanted.contains(&word))
    };
    arguments.iter().any(|word| exact(word, &["mv"]))
        || arguments.windows(3).any(|words| {
            exact(&words[0], activity_labels::SHELLS)
                && exact(&words[1], activity_labels::SHELL_SCRIPT_FLAGS)
                && words[2]
                    .exact()
                    .is_some_and(|script| Steps::of(script).move_files())
        })
}

/// Git's subcommand and its arguments, past Git's own options.
fn git_subcommand(mut arguments: &[Word]) -> Option<(&str, &[Word])> {
    loop {
        let (word, rest) = arguments.split_first()?;
        arguments = match word.exact()? {
            // These take the next word as their value.
            "-C" | "-c" => rest.get(1..)?,
            option if option.starts_with('-') => rest,
            subcommand => return Some((subcommand, rest)),
        };
    }
}

fn is_option(word: &Word) -> bool {
    word.text.starts_with('-')
}

/// Programs besides [`activity_labels::LOOK_PROGRAMS`] that only read, compute or steer the shell,
/// and `sed`, whose changes the Edit tool makes too.
const HARMLESS: [&str; 27] = [
    "diff", "cmp", "du", "file", "tree", "tr", "cut", "sort", "uniq", "awk", "sed", "date", "seq",
    "expr", "let", "false", "read", "set", "shopt", "setopt", "unsetopt", "popd", "break",
    "continue", "exit", "mktemp", ":",
];

/// Git's subcommands that only read, and `rm`, which is another form of the plain one.
const HARMLESS_IN_GIT: [&str; 9] = [
    "status",
    "diff",
    "log",
    "show",
    "ls-files",
    "rev-parse",
    "grep",
    "blame",
    "rm",
];

/// What a command that moves nothing needs an approval for in `acceptEdits`, apart from its paths,
/// by its program and first arguments. `None` for one that only reads, or that creates, changes,
/// copies or deletes files: Claude Code declines some forms of that (`sed -i ''`, `find -delete`),
/// but another needs no approval.
fn needs_an_approval(words: &[Word]) -> Option<String> {
    let (program, arguments) = words.split_first()?;
    let program = basename(&program.text);
    let first = |found: fn(&str) -> bool| arguments.iter().position(|word| found(&word.text));
    let harmless = match program {
        // The program these run is the one that counts. `xargs` names it after its options and
        // their values (`-n 1`, `-I {}`).
        "xargs" => {
            let run = first(|word| word.starts_with(char::is_alphabetic))?;
            return needs_an_approval(&arguments[run..]);
        }
        "find" => {
            let run = first(|word| word.starts_with("-exec"))? + 1;
            return needs_an_approval(&arguments[run..]);
        }
        "git" => {
            let (subcommand, rest) = git_subcommand(arguments)?;
            let lists = matches!(subcommand, "branch" | "remote") && rest.iter().all(is_option);
            return (!lists && !HARMLESS_IN_GIT.contains(&subcommand))
                .then(|| format!("git {subcommand}"));
        }
        // With `-i` it edits files, as `sed` does.
        "perl" => first(|word| word.starts_with('-') && word.contains('i')).is_some(),
        _ => [activity_labels::LOOK_PROGRAMS, &NAME_FILES, &HARMLESS]
            .iter()
            .any(|programs| programs.contains(&program)),
    };
    let named = arguments.iter().filter(|word| !is_option(word)).take(2);
    let named = named.map(|word| word.text.as_str());
    let names: Vec<&str> = std::iter::once(program).chain(named).collect();
    (!harmless).then(|| names.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(command: &str) -> Vec<u8> {
        json!({
            "session_id": "8ea2c69f-9a14-47cf-94ad-3f5055dd10cf",
            "cwd": "/private/tmp/space",
            "permission_mode": "acceptEdits",
            "hook_event_name": "PermissionRequest",
            "tool_name": "Bash",
            "tool_input": { "command": command, "description": "Rename a file" },
            "permission_suggestions": [],
        })
        .to_string()
        .into_bytes()
    }

    /// The commands the model wrote for everyday requests, which Claude Code declined (C.5).
    #[test]
    fn a_declined_move_gets_the_hint() {
        for command in [
            "git mv notes.txt ideas.txt",
            "git mv notes.txt ideas.txt && git status --short",
            "mv -n notes.txt ideas.txt && ls -la ideas.txt",
            "mkdir archive && mv -n todo.md old-plan.md archive/",
            "cd src && mv Button.jsx PrimaryButton.jsx && sed -i '' 's/Button/PrimaryButton/' App.jsx",
            "for f in *.jpeg; do mv \"$f\" \"${f%.jpeg}.jpg\"; done",
            "find . -name '*.md' | xargs -I{} mv {} docs/",
            "find . -name '*.md' -exec mv {} docs/ \\;",
            "git -C src mv a.js b.js",
            "if [ ! -e b.txt ]; then mv a.txt b.txt; fi",
            "LC_ALL=C command mv a.txt b.txt",
            "mkdir x &&\n  mv -v a.txt \\\n  x/",
            "mv *.jpg photos/",
            "mv \"$HOME/a.txt\" .",
            "/bin/mv -f a.txt b.txt",
            "mv a.txt b.txt; ls",
            "find . -name '*.jpeg' -exec sh -c 'mv \"$1\" \"${1%.jpeg}.jpg\"' _ {} \\;",
            "bash -c 'git mv a.md b.md'",
        ] {
            let answer = answer(&asked(command)).unwrap_or_else(|| panic!("no hint: {command}"));
            assert_eq!(
                answer,
                json!({"hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": {"behavior": "deny", "message": HINT},
                }}),
                "{command}"
            );
        }
    }

    /// The form the hint names is declined only for its paths, so repeating the hint would send
    /// the model round in circles. Claude Code's own reason names the path.
    #[test]
    fn a_move_in_the_hinted_form_is_left_to_claude_code() {
        for command in [
            "mv notes.txt ../notes.txt",
            "mv settings.json .claude/settings.json",
            "mv a.txt b.txt c.txt /tmp/elsewhere/",
            "mv 'My notes (1).txt' \"/tmp/It's here.txt\"",
            "mv docs/über.md /tmp/x.md",
            "mkdir -p /tmp/x && mv a.txt /tmp/x/a.txt",
            "mv a.txt /tmp/a.txt &&\n  mv b.txt /tmp/b.txt",
            "  mv a.txt /tmp/a.txt\n",
            "mv a.txt ~/Desktop/",
            "mv My\\ Report.pdf ~/Desktop/",
        ] {
            assert_eq!(answer(&asked(command)), None, "{command}");
        }
    }

    #[test]
    fn any_other_call_is_left_to_claude_code() {
        for command in [
            "npm test",
            "git commit -m 'Move the notes'",
            "git commit -m \"mv notes.txt to docs\"",
            "git commit -am 'Tidy up; mv a b' && git push",
            "docker exec app mv /a /b",
            "ssh server 'mv a b'",
            "grep -rn mv .",
            "# mv a b\nls",
            "mvn package",
            "rm -rf /tmp/mvn",
            "cat notes.mv.txt",
            "",
        ] {
            assert_eq!(answer(&asked(command)), None, "{command}");
        }
        let with = |field: &str, value: Value| {
            let mut call: Value = serde_json::from_slice(&asked("git mv a b")).unwrap();
            assert!(answer(call.to_string().as_bytes()).is_some());
            call[field] = value;
            answer(call.to_string().as_bytes())
        };
        assert_eq!(with("tool_name", json!("Write")), None);
        assert_eq!(with("hook_event_name", json!("PreToolUse")), None);
        assert_eq!(with("tool_input", json!({"file_path": "mv a b"})), None);
        assert_eq!(with("tool_input", json!({"command": ["mv", "-n"]})), None);
        assert_eq!(answer(b"mv -n a b"), None);
        assert_eq!(answer(b""), None);
    }

    /// Whether nothing is left of `declined` after the `later` commands.
    fn settled(declined: &str, later: &[&str]) -> bool {
        let mut left = Steps::of(declined);
        assert!(left.move_files(), "{declined}");
        later.iter().any(|later| left.settle(&Steps::of(later)))
    }

    /// The first are the model's own, for everyday requests (C.5).
    #[test]
    fn a_declined_move_is_settled_once_it_was_tried_again() {
        for (declined, later) in [
            (
                "ls ideas.txt 2>/dev/null; git mv notes.txt ideas.txt && git status --short",
                &["mv notes.txt ideas.txt"][..],
            ),
            (
                "ls -la; [ -e ideas.txt ] && echo EXISTS || mv -n notes.txt ideas.txt && ls -la",
                &["ls", "mv ./notes.txt ideas.txt"],
            ),
            (
                "mkdir archive && git mv todo.md old-plan.md archive/ && git status --short",
                &[
                    "mkdir archive && mv todo.md archive/todo.md",
                    "mv old-plan.md archive",
                ],
            ),
            (
                "cd src && mv Button.jsx PrimaryButton.jsx && sed -i '' 's/Button/PrimaryButton/' App.jsx && cat App.jsx",
                &["mv src/Button.jsx src/PrimaryButton.jsx"],
            ),
            (
                "git mv docs guide && grep -rn \"docs\" --exclude-dir=.git . || true",
                &["mv docs/ guide"],
            ),
            (
                "cd photos && for f in *.jpeg; do git mv -- \"$f\" \"${f%.jpeg}.jpg\"; done && git status --short",
                &[
                    "mv photos/a.jpeg photos/a.jpg && mv 'photos/Sea view.jpeg' 'photos/Sea view.jpg'",
                ],
            ),
            (
                "find . -iname '*.jpeg' -print0 | while IFS= read -r -d '' f; do mv -n \"$f\" \"${f%.*}.jpg\"; done",
                &["mv a.jpeg a.jpg"],
            ),
            (
                "git mv contributing.md tmp.md && git mv tmp.md CONTRIBUTING.md && git status --short",
                &["mv contributing.md t.md && mv t.md CONTRIBUTING.md"],
            ),
            // One way or another.
            (
                "[ -d .git ] && git mv a.md b.md 2>/dev/null || mv a.md b.md",
                &["mv a.md b.md"],
            ),
            (
                "if git ls-files --error-unmatch a.md; then git mv a.md b.md; else mv a.md b.md; fi",
                &["mv a.md b.md"],
            ),
            // Two names swapped, in one command and in several.
            (
                "tmp=$(mktemp -u) && mv a.txt \"$tmp\" && mv b.txt a.txt && mv \"$tmp\" b.txt",
                &["mv a.txt c.txt", "mv b.txt a.txt", "mv c.txt b.txt"],
            ),
            // From another folder than the later one.
            (
                "cd src/components && git mv Button.jsx ../ui/",
                &["mv src/components/Button.jsx src/ui/"],
            ),
            (
                "git -C src mv 'My notes.md' ../x.md && git -C src status --short",
                &["mv \"src/My notes.md\" x.md"],
            ),
            // Names only the shell knows, and what helps to make them.
            (
                "mkdir -p images && mv *.jpg *.png images/",
                &["mkdir -p images && mv cat.jpg images/"],
            ),
            (
                "cd photos && mv */* . && rmdir */",
                &["mv photos/a/1.jpg photos/"],
            ),
            (
                "i=1; for f in *' '*; do mv \"$f\" \"$i-$(echo \"$f\" | tr ' ' '-')\"; let i++; done",
                &["mv My\\ notes.md 1-My-notes.md"],
            ),
            // Text the Edit tool changes, files a plain `rm` deletes, and looks.
            (
                "git mv docs guide && grep -rl docs/ . | xargs -n 1 sed -i '' 's#docs/#guide/#g'",
                &["mv docs guide"],
            ),
            (
                "git mv docs guide && find . -name '*.md' -exec perl -pi -e 's#docs/#guide/#g' {} +",
                &["mv docs guide"],
            ),
            (
                "git rm b.md && git mv a.md b.md",
                &["rm b.md && mv a.md b.md"],
            ),
            (
                "git branch --show-current && git remote -v && git mv a.md b.md",
                &["mv a.md b.md"],
            ),
            // The rest was tried again too, before or after the move.
            (
                "git mv a.md b.md && git commit -m 'Rename'",
                &["mv a.md b.md", "git add -A && git commit -am 'Rename a.md'"],
            ),
            (
                "git mv a.js b.js && npm test",
                &["npm test -- b.test.js 2>&1 | tail -5", "mv a.js b.js"],
            ),
            (
                "git mv a.md docs/ && mv report.pdf ~/Desktop/",
                &["mv a.md docs/", "mv report.pdf ~/Desktop/report.pdf"],
            ),
        ] {
            assert!(settled(declined, later), "{declined}");
        }
    }

    #[test]
    fn a_declined_move_with_something_left_is_not_settled() {
        for (declined, later) in [
            // Another file, one of two, and one of the same name elsewhere.
            ("git mv a.md b.md", &["mv c.md d.md"][..]),
            ("git mv a.md b.md docs/", &["mv a.md docs/a.md"]),
            (
                "git mv app/index.js app/main.js",
                &["mv lib/index.js lib/main.js"],
            ),
            // Commands that name `mv` and move nothing.
            (
                "git mv a.md b.md",
                &["grep -rn mv a.md", "echo mv a.md b.md"],
            ),
            // To or from outside the folder, and moved inside it instead.
            ("mv -n report.pdf ~/Desktop/", &["mv report.pdf exports/"]),
            (
                "mv -n report.pdf \"$HOME/Desktop\"",
                &["mv report.pdf exports/"],
            ),
            (
                "mv -n old.md ../archive/",
                &["mkdir archive && mv old.md archive/"],
            ),
            ("mv -n a.md /tmp/b.md", &["mv a.md b.md"]),
            ("cd ~/Desktop && mv -n a.md b.md", &["mv a.md b.md"]),
            (
                "mv -n ~/Downloads/logo.png assets/",
                &["mv index.htm index.html"],
            ),
            (
                "find . -name '*.pdf' -exec mv {} ~/Desktop/ \\;",
                &["mv notes.txt ideas.txt"],
            ),
            (
                "DEST=~/Desktop/Invoices; for f in *.pdf; do mv \"$f\" \"$DEST/\"; done",
                &["mv notes.txt ideas.txt"],
            ),
            // What the move was joined with needs an approval of its own.
            (
                "git mv a.md b.md && git commit -m 'Rename'",
                &["mv a.md b.md", "git status"],
            ),
            (
                "git mv a.js b.js && npm run build",
                &["mv a.js b.js", "npm run lint"],
            ),
            (
                "mv -n a.md b.md && cp b.md ../backup/",
                &["mv a.md b.md && cp b.md backup/"],
            ),
            (
                "mv -n a.js b.js && find . -name '*.js' -exec npx prettier -w {} +",
                &["mv a.js b.js", "find . -name '*.js'"],
            ),
        ] {
            assert!(!settled(declined, later), "{declined}");
        }
    }

    /// The rule only from the version a run found it safe on, and nothing at all where a plain `mv` cannot be
    /// approved, since the hint would promise what Claude Code declines.
    #[test]
    fn the_settings_follow_what_each_version_approves() {
        let hook = "'/Applications/Instafy.app/runtime-agent' --claude-code-move-hint";
        let hooks = json!({"PermissionRequest": [{
            "matcher": "Bash",
            "hooks": [{"type": "command", "command": hook, "timeout": 30}],
        }]});
        let settings = |patch: u64| turn_settings(CliVersion::new(2, 1, patch), Some(hook));
        for patch in [325, 339] {
            assert_eq!(settings(patch), Some(json!({"hooks": hooks})), "{patch}");
        }
        for patch in [340, 347, 357] {
            assert_eq!(settings(patch), None, "{patch}");
        }
        for patch in [358, 400] {
            assert_eq!(
                settings(patch),
                Some(json!({"permissions": {"allow": ["Bash(mv *)"]}, "hooks": hooks})),
                "{patch}"
            );
        }
        assert_eq!(
            turn_settings(CliVersion::new(3, 0, 0), None),
            Some(json!({"permissions": {"allow": ["Bash(mv *)"]}}))
        );
        assert_eq!(turn_settings(CliVersion::new(2, 1, 325), None), None);
    }
}
