//! What a routing pre-observation may run, and how it runs.
//!
//! Before the main agent starts, the runtime may run a few short reads and hand it their output.
//! The commands are proposals of the routing model, or came with the message, and nobody is asked
//! first. So `git`, `instafy git` and `ls` run only when each of their arguments is on the lists
//! here ([`accepted_words`]) and every path stays in the space's folder ([`fits_workspace`]), and
//! no command gets input or runs past its limit ([`output_within`]).
//!
//! The lists hold the common ways to read, not all that git can do. A command that is refused
//! costs only this shortcut: none of the turn's proposals runs then, and the main agent makes the
//! observations itself, under its own permissions (docs/Multi-Agent-Evaluation.md, "Routing
//! Preflight Contract").

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::{Output, Stdio};
use std::time::Duration;

use futures_util::FutureExt;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;

/// The most commands one `&&` chain may hold.
pub(super) const MAX_CHAINED_COMMANDS: usize = 3;

/// How long the paths of one command may be, all together. To look one up takes longer the longer
/// it is, and that happens before the command runs, where no limit of time holds.
const MAX_PATHS_LENGTH: usize = 1_000;

/// How long a command that was told to end may take before it is killed.
#[cfg(unix)]
const GRACE: Duration = Duration::from_secs(2);

/// What `ls` or a git subcommand may be given. Nothing else is accepted: no shortened option, which
/// git takes for the full one, and no value in an argument of its own but the number of `-n`.
struct Accepted {
    /// Options, separated by spaces, each accepted exactly as it stands here.
    options: &'static [&'static str],
    /// Options of one letter, which may be joined behind one dash.
    letters: &'static str,
    /// Options with a value: what stands before the value, and which values are accepted.
    values: &'static [(&'static str, fn(&str) -> bool)],
    /// Whether words ([`is_word`]) are accepted, among the options and after `--`.
    words: bool,
}

/// How `diff`, `log` and `show` print a change.
const OUTPUT: &str = "--stat --shortstat --numstat --name-only --name-status --summary --patch -p \
                      --no-patch --no-color --no-renames --no-ext-diff --no-textconv";

/// What `log` and `show` may be given.
const HISTORY: Accepted = Accepted {
    options: &[
        OUTPUT,
        "--oneline --graph --decorate --no-decorate --abbrev-commit",
        "--all --branches --tags --remotes --merges --no-merges --first-parent --reverse",
        "--date=relative --date=local --date=iso --date=iso-strict --date=rfc --date=short",
        "--date=human --date=unix",
    ],
    letters: "",
    values: &[
        ("-", is_number),
        ("-n", is_number),
        ("--max-count=", is_number),
        ("--since=", is_date),
        ("--until=", is_date),
        ("--after=", is_date),
        ("--before=", is_date),
        ("--author=", is_text),
        ("--grep=", is_text),
        ("--format=", is_format),
        ("--pretty=", is_format),
    ],
    words: true,
};

/// The git subcommands and what each may be given. `remote` is in [`accepted_words`].
const GIT: &[(&str, Accepted)] = &[
    (
        "status",
        Accepted {
            options: &[
                "--short --branch --long --show-stash --ignored",
                "--porcelain --porcelain=v1 --porcelain=v2",
                "--untracked-files --untracked-files=no --untracked-files=normal",
                "--untracked-files=all -u -uno -unormal -uall",
            ],
            letters: "sb",
            values: &[],
            words: true,
        },
    ),
    (
        "diff",
        Accepted {
            options: &[OUTPUT, "--cached --staged"],
            letters: "",
            values: &[],
            words: true,
        },
    ),
    ("log", HISTORY),
    ("show", HISTORY),
    (
        "branch",
        Accepted {
            options: &["--all --remotes --verbose --list --show-current --no-color"],
            letters: "arv",
            values: &[],
            // A word here names a branch to create.
            words: false,
        },
    ),
    (
        "rev-parse",
        Accepted {
            options: &[
                "--short --verify --abbrev-ref --symbolic-full-name",
                "--show-toplevel --show-prefix --git-dir",
                "--is-inside-work-tree --is-bare-repository --is-shallow-repository",
            ],
            letters: "",
            values: &[("--short=", is_number)],
            words: true,
        },
    ),
    (
        "ls-files",
        Accepted {
            // `--deleted`, `--modified` and `--ignored` look behind a tracked folder that has
            // become a link.
            options: &["--cached --others --stage --exclude-standard"],
            letters: "cos",
            values: &[],
            words: true,
        },
    ),
];

const LS: Accepted = Accepted {
    options: &[],
    // With `-l`, GNU's `-F` tells what each link leads to.
    letters: "laAh1ptrSd",
    values: &[],
    words: true,
};

/// The words (revisions and paths) of a `git` or `instafy git` command and all arguments of an
/// `ls`, or `None` when one of the arguments is not accepted.
pub(super) fn accepted_words<'a>(command: &[&'a str]) -> Option<Vec<&'a str>> {
    match command {
        // macOS's `ls` reads an option that stands behind a path as one more path.
        ["ls", arguments @ ..] => LS.words_among(arguments).map(|_| arguments.to_vec()),
        ["instafy", "git", ..] => accepted_words(&command[1..]),
        // Every other subcommand of `git remote` changes the repository or asks the server.
        ["git", "remote"] | ["git", "remote", "-v" | "--verbose"] => Some(Vec::new()),
        ["git", "remote", "get-url", name] => is_remote_name(name).then(Vec::new),
        ["git", subcommand, arguments @ ..] => {
            let (_, accepted) = GIT.iter().find(|(name, _)| name == subcommand)?;
            accepted.words_among(arguments)
        }
        _ => None,
    }
}

impl Accepted {
    /// The words among `arguments`, or `None` when one of the arguments is not accepted.
    fn words_among<'a>(&self, arguments: &[&'a str]) -> Option<Vec<&'a str>> {
        let mut words = Vec::new();
        let mut only_words = false;
        let mut arguments = arguments.iter();
        while let Some(&argument) = arguments.next() {
            if only_words || !argument.starts_with('-') {
                if !self.words || !is_word(argument) {
                    return None;
                }
                words.push(argument);
            } else if argument == "--" && self.words {
                only_words = true;
            } else {
                // git reads `-n 5` as `-n5`.
                let option = match argument {
                    "-n" => format!("-n{}", arguments.next()?),
                    _ => argument.to_string(),
                };
                if !self.takes(&option) {
                    return None;
                }
            }
        }
        Some(words)
    }

    fn takes(&self, option: &str) -> bool {
        self.options
            .iter()
            .flat_map(|options| options.split_whitespace())
            .any(|listed| listed == option)
            || option.strip_prefix('-').is_some_and(|letters| {
                !letters.is_empty() && letters.chars().all(|letter| self.letters.contains(letter))
            })
            || self.values.iter().any(|(name, is_accepted)| {
                option
                    .strip_prefix(name)
                    .is_some_and(|value| is_accepted(value))
            })
    }
}

/// Whether `word` is accepted as a revision, a range, a `<revision>:<path>` or a path. Which of
/// these it is, git decides itself, so one rule holds for all: it is no option, no absolute path
/// and no pathspec magic, and no part of it goes up a folder. Windows drops the dots and spaces a
/// name ends in, so there `.. ` goes up as well.
fn is_word(word: &str) -> bool {
    !word.is_empty()
        && !word.starts_with(['-', '/', '\\', ':', '~'])
        && !word.contains(char::is_control)
        && word.split(['/', '\\', ':']).all(|piece| {
            piece.is_empty() || piece == "." || piece.contains(|c: char| c != '.' && c != ' ')
        })
}

fn is_number(value: &str) -> bool {
    (1..=6).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_date(value: &str) -> bool {
    is_plain(value, " .,:/+_-")
}

fn is_remote_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_alphanumeric()) && is_plain(name, "._-")
}

/// Whether `value` is made of letters, digits and `others`, 64 at most.
fn is_plain(value: &str, others: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || others.contains(c))
}

fn is_text(value: &str) -> bool {
    (1..=200).contains(&value.chars().count()) && !value.contains(char::is_control)
}

/// Whether `format` is empty, one of git's own formats, or a string with no placeholders but those
/// for what a commit and its refs say. Other placeholders start a program (`%G?`) or git itself
/// (`%(describe)`), and a name that git does not know it looks up in its configuration.
fn is_format(format: &str) -> bool {
    if format.is_empty()
        || "oneline short medium full fuller reference raw"
            .split(' ')
            .any(|name| name == format)
    {
        return true;
    }
    let is_string =
        format.starts_with("format:") || format.starts_with("tformat:") || format.contains('%');
    let mut rest = format.chars();
    while let Some(next) = rest.next() {
        let accepted = match next {
            '%' => match rest.next() {
                Some('a' | 'c') => rest.next().is_some_and(|part| "nedriIs".contains(part)),
                Some(placeholder) => "%nHhTtPpsfbBdD".contains(placeholder),
                None => false,
            },
            other => !other.is_control(),
        };
        if !accepted {
            return false;
        }
    }
    is_string
}

/// Whether an accepted `command` stays in the space's folder: the paths of `git` and `ls` and the
/// folder `find` starts in lie in it, and git has a repository to read there. That is the one the
/// folder's `.git` names, which for a linked worktree lies elsewhere, or without a `.git` the
/// folder's own `.instafy/.git`. `instafy git` needs the latter, which the runtime reads with git
/// itself; elsewhere the command would start the CLI.
pub(super) fn fits_workspace(workspace_dir: &Path, command: &str) -> bool {
    let all_inside = |paths: &[&str]| {
        paths.iter().map(|path| path.len()).sum::<usize>() <= MAX_PATHS_LENGTH
            && workspace_dir
                .canonicalize()
                .is_ok_and(|folder| paths.iter().all(|path| stays_inside(&folder, path)))
    };
    if let Some(arguments) = super::routing_pre_observation_find_count_args(command) {
        return all_inside(&[&arguments[0]]);
    }
    let Some(tokens) = super::split_routing_pre_observation_command(command) else {
        return false;
    };
    let tokens = tokens.iter().map(String::as_str).collect::<Vec<_>>();
    let can_run_here = match tokens.as_slice() {
        ["git", ..] | ["instafy", "git", ..]
            if super::workspace_uses_instafy_canonical_git(workspace_dir) =>
        {
            workspace_dir.join(".instafy/.git").is_dir() && all_inside(&[".instafy/.git"])
        }
        ["git", ..] => workspace_dir.join(".git").exists() && ceiling(workspace_dir).is_some(),
        ["instafy", "git", ..] => false,
        ["ls", ..] => true,
        // `pwd` and the other commands of the CLI name no path.
        _ => return true,
    };
    can_run_here && accepted_words(&tokens).is_some_and(|words| all_inside(&words))
}

/// Whether `word`, read as a path, lies in `folder`, and so does what follows each `:` in it. It
/// may be a `<revision>:<path>`, and git tells whether that path exists on the disk; the revision
/// may have a `:` of its own, as in `HEAD@{12:00}`.
fn stays_inside(folder: &Path, word: &str) -> bool {
    std::iter::once(word)
        .chain(word.match_indices(':').map(|(at, _)| &word[at + 1..]))
        .all(|path| resolves_inside(folder, path))
}

/// Whether `path` is the canonical `folder` or lies in it, with links followed. A path that does
/// not exist is judged by the nearest one above it that does. One that cannot be looked up is
/// outside: a link that leads nowhere, or a path that is too long from the root. From the folder,
/// where the command starts, it may still fit, and go through a link.
fn resolves_inside(folder: &Path, path: &str) -> bool {
    // Without the slash or dot it may end in, behind which a link that leads nowhere would look
    // like a path that does not exist.
    let path = folder.join(path).components().collect::<PathBuf>();
    for path in path.ancestors() {
        match path.symlink_metadata() {
            Ok(_) => {
                return path
                    .canonicalize()
                    .is_ok_and(|real| real.starts_with(folder));
            }
            Err(error) => match error.kind() {
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {}
                _ => return false,
            },
        }
    }
    false
}

/// What GIT_CEILING_DIRECTORIES has to say so that git uses no repository above the folder. `None`
/// where that cannot be said: in the variable, a `:` stands between two folders.
fn ceiling(workspace_dir: &Path) -> Option<OsString> {
    let folder = workspace_dir.canonicalize().ok()?;
    std::env::join_paths(folder.parent()).ok()
}

/// The command was still running at its limit and was stopped.
#[derive(Debug)]
pub(super) struct Stopped;

/// Runs `process`, a command in the space's folder, to its end or for as long as `limit`, and
/// returns what it wrote. It gets no input, and a git takes no lock it can do without, uses no
/// repository above the folder and asks no server for what a partial clone left out.
pub(super) async fn output_within(
    process: &mut Command,
    workspace_dir: &Path,
    limit: Duration,
) -> Result<io::Result<Output>, Stopped> {
    process
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Not every git knows the first of these two. The second lists the transports git may use,
        // and the one on it has a slash in its name, which no address can ask for. An empty list
        // would allow a transport with an empty name, and the address `::x` asks for that one.
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(ceiling) = ceiling(workspace_dir) {
        process.env("GIT_CEILING_DIRECTORIES", ceiling);
    }
    // A group of its own, so that what the command starts can be ended with it. A signal to the
    // runtime's own group does not reach it.
    #[cfg(unix)]
    process.process_group(0);
    let child = match process.spawn() {
        Ok(child) => child,
        Err(error) => return Ok(Err(error)),
    };
    // The command is watched in a task of its own, which goes on when the job is dropped: `_job`
    // is dropped with it, and the command is stopped as at its limit. The end of the runtime drops
    // that task as well, and then `kill_on_drop` ends the command.
    let (_job, job_dropped) = oneshot::channel::<()>();
    tokio::spawn(watch(child, limit, job_dropped))
        .await
        .unwrap_or_else(|error| Ok(Err(io::Error::other(error))))
}

async fn watch(
    mut child: Child,
    limit: Duration,
    job_dropped: oneshot::Receiver<()>,
) -> Result<io::Result<Output>, Stopped> {
    // The command is reaped only once both pipes are closed, and so nothing it started can still
    // write. Until then its process id stays taken, and with it the name of its group.
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let mut written = pin!(async { tokio::try_join!(read_all(stdout), read_all(stderr)) }.fuse());
    let ended = async {
        let (stdout, stderr) = written.as_mut().await?;
        let status = child.wait().await?;
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    };
    tokio::select! {
        output = ended => return Ok(output),
        _ = tokio::time::timeout(limit, job_dropped) => {}
    }

    // git removes a lock it holds when it is told to end, and leaves it when it is killed.
    #[cfg(unix)]
    {
        signal_group(&child, libc::SIGTERM);
        let _ = tokio::time::timeout(GRACE, written).await;
        signal_group(&child, libc::SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = child.kill().await;
    Err(Stopped)
}

async fn read_all(pipe: Option<impl AsyncRead + Unpin>) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    if let Some(mut pipe) = pipe {
        pipe.read_to_end(&mut bytes).await?;
    }
    Ok(bytes)
}

/// Signals the command and what it started, for as long as the command is not reaped: from then on
/// its process id may name another group.
#[cfg(unix)]
fn signal_group(child: &Child, signal: libc::c_int) {
    if let Some(id) = child.id() {
        // SAFETY: a plain system call; the command leads the group of its own process id.
        unsafe { libc::killpg(id as libc::pid_t, signal) };
    }
}

#[cfg(test)]
#[path = "routing_pre_observation_tests.rs"]
mod tests;
