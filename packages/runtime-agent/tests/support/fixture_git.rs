//! Plain git for the fixtures of the runtime-agent integration tests.

use std::process::Command;

/// `git` without the inherited variables that would point it at another repository, index or
/// object store ([`origin_http_server::git::REPOSITORY_ENV`]). git exports GIT_DIR, as an absolute
/// path in a linked worktree, to the commands `git rebase --exec` runs and to hooks, and
/// GIT_INDEX_FILE to commit hooks, so a test started from one would otherwise read and write the
/// repository that started it.
pub fn git_command() -> Command {
    let mut command = Command::new("git");
    for key in origin_http_server::git::REPOSITORY_ENV {
        command.env_remove(key);
    }
    command
}
