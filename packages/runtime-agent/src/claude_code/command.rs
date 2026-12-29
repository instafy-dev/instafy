//! The exact `claude` command of a local-engine turn, and the environment it and the probe run
//! with (docs/Local-Engine-Turns.md, 3.3 and 3.4).
//!
//! The process starts with no shell, one argv element per item, in the space's folder, with the
//! prompt on stdin followed by EOF (3.5) and nothing in argv but flags. Its environment is built
//! from scratch for one of the person's Claude Code logins (11.19): the launch snapshot's
//! allowlist, that login's folder as `CLAUDE_CONFIG_DIR` (none for Claude Code's usual folder),
//! the values Desktop granted every login, a `PATH` built from values captured at startup, and
//! `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Nothing else crosses, however the process environment
//! looks by then: granted secrets of other jobs, the proxy key, `CONTROLLER_ACCESS_TOKEN`, a
//! changed `HOME`, another `CLAUDE_CONFIG_DIR`, or anything `$CODEX_HOME/.env` loaded.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::AsyncWriteExt;
use tokio::process::{ChildStdin, Command};
use uuid::Uuid;

use super::events::LaneFailure;
use super::job::not_ready_failure;
use super::{
    CONFIG_DIR_KEY, CheckedLaunch, CheckedLogin, CliVersion, ExecutionMode, LaunchGrant, ReadyLane,
    moves,
};

/// The one value Instafy sets (3.4). Documented by Claude Code: it only stops claude.ai
/// connectors from loading, and does not depend on `--strict-mcp-config`.
pub const ENABLE_CLAUDEAI_MCP_SERVERS: &str = "ENABLE_CLAUDEAI_MCP_SERVERS";

/// The strict MCP configuration: no server (3.3, D7).
pub const EMPTY_MCP_CONFIG: &str = r#"{"mcpServers":{}}"#;

/// The argv after the program (3.3). The permission mode is the turn's
/// ([`ExecutionMode::permission_mode`]): `acceptEdits` to apply, `plan` to plan only (11.12).
/// `--settings` only with the file that lets a turn rename and move files ([`moves`]),
/// `--no-bare` only when `--help` lists it, `--resume` only with a session id the lane loader
/// returned. Never `--bare`, `--dangerously-skip-permissions`, another permission mode, a system
/// prompt, tool lists, `--add-dir`, `--model`, `--max-turns`, `--continue`, `--fork-session` or a
/// prompt.
pub fn lane_argv(
    no_bare: bool,
    mcp_config: &Path,
    settings: Option<&Path>,
    mode: ExecutionMode,
    resume: Option<Uuid>,
) -> Vec<OsString> {
    let mut argv: Vec<OsString> = [
        "--print",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        mode.permission_mode(),
        "--permission-prompts",
        "none",
        "--setting-sources",
        "user",
        "--strict-mcp-config",
        "--mcp-config",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    argv.push(mcp_config.as_os_str().to_owned());
    if let Some(settings) = settings {
        argv.push("--settings".into());
        argv.push(settings.as_os_str().to_owned());
    }
    argv.push("--include-partial-messages".into());
    if no_bare {
        argv.push("--no-bare".into());
    }
    if let Some(session) = resume {
        argv.push("--resume".into());
        argv.push(session.to_string().into());
    }
    argv
}

/// Every variable the child of a turn or probe on `login` gets, in a fixed order (3.4, 11.19):
/// the snapshot's allowlisted values, the login's folder as `CLAUDE_CONFIG_DIR` (nothing for
/// Claude Code's usual folder), the granted D26 values every login shares that passed their
/// checks, `PATH` and `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Logins differ in `CLAUDE_CONFIG_DIR`
/// alone. It is the only `CLAUDE_*` name the child can hold, and only with the person's granted
/// folder: never one from `INSTAFY_CLAUDE_CODE_ENV_JSON`, the process environment or another
/// login.
pub fn lane_environment(
    grant: &LaunchGrant,
    launch: &CheckedLaunch,
    login: &CheckedLogin,
) -> Vec<(OsString, OsString)> {
    let mut environment: Vec<(OsString, OsString)> = grant
        .snapshot()
        .values()
        .iter()
        .map(|(name, value)| (OsString::from(name), value.clone()))
        .collect();
    if let Some(folder) = login.config_dir() {
        environment.push((CONFIG_DIR_KEY.into(), folder.as_os_str().to_owned()));
    }
    environment.extend(
        launch
            .granted_env()
            .iter()
            .map(|(name, value)| (OsString::from(name), value.clone())),
    );
    environment.push(("PATH".into(), lane_path(grant, launch)));
    environment.push((ENABLE_CLAUDEAI_MCP_SERVERS.into(), "false".into()));
    environment
}

/// The child's `PATH` (3.4), from these sources in order: the granted path's own folder,
/// Desktop's login-shell entries, then the launch `PATH` from before the skill-pack shims joined
/// it. Entries are deduplicated, and one that fails [`LaunchGrant::path_entry_is_safe`] (not
/// absolute, missing, in the workspace, or writable by others) is dropped.
pub fn lane_path(grant: &LaunchGrant, launch: &CheckedLaunch) -> OsString {
    let launch_path = grant
        .snapshot()
        .path()
        .map(|path| std::env::split_paths(path).collect::<Vec<_>>())
        .unwrap_or_default();
    let candidates = std::iter::once(launch.granted_dir().to_path_buf())
        .chain(grant.path_entries().iter().cloned())
        .chain(launch_path);
    let mut entries: Vec<PathBuf> = Vec::new();
    for entry in candidates {
        if !entries.contains(&entry) && grant.path_entry_is_safe(&entry) {
            entries.push(entry);
        }
    }
    std::env::join_paths(entries).unwrap_or_default()
}

/// A turn's configuration files, with mode 0600, in a runtime-owned folder outside every space
/// folder: `--mcp-config`, which holds `{"mcpServers":{}}`, and `--settings`, for a turn that
/// applies its changes on a version that [`moves::turn_settings`] has some for. Dropping it removes
/// the folder, when the turn ends (3.3).
pub struct TurnConfig {
    _folder: tempfile::TempDir,
    mcp_config: PathBuf,
    settings: Option<PathBuf>,
}

impl TurnConfig {
    /// The files of a turn in `mode` on Claude Code `version`.
    pub fn create(
        grant: &LaunchGrant,
        version: CliVersion,
        mode: ExecutionMode,
    ) -> io::Result<Self> {
        let folder = super::runtime_owned_dir(grant, "instafy-claude-code-turn-")?;
        let write = |name: &str, content: &str| -> io::Result<PathBuf> {
            let path = folder.path().join(name);
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&path)?;
            io::Write::write_all(&mut file, content.as_bytes())?;
            Ok(path)
        };
        let mcp_config = write("mcp.json", EMPTY_MCP_CONFIG)?;
        // A turn that only plans changes nothing, so it moves nothing either (11.12).
        let settings = match mode {
            ExecutionMode::Apply => moves::turn_settings(version, moves::hook_command().as_deref()),
            ExecutionMode::PlanOnly => None,
        };
        let settings = settings
            .map(|settings| write("settings.json", &settings.to_string()))
            .transpose()?;
        Ok(Self {
            _folder: folder,
            mcp_config,
            settings,
        })
    }

    pub fn mcp_config(&self) -> &Path {
        &self.mcp_config
    }

    pub fn settings(&self) -> Option<&Path> {
        self.settings.as_deref()
    }
}

/// The turn's `claude` process, unspawned (3.3, 3.6): the checked target the probe ran, the
/// exact argv for the turn's mode, a cleared environment holding only [`lane_environment`] of the
/// login the probe checked, the space's folder as working directory, piped stdio and
/// `kill_on_drop`. It stays in runtime-agent's own process group, which Desktop signals and
/// proves gone as a unit, so there is no `process_group(0)`.
pub fn turn_command(
    grant: &LaunchGrant,
    ready: &ReadyLane,
    config: &TurnConfig,
    mode: ExecutionMode,
    resume: Option<Uuid>,
    folder: &Path,
) -> Command {
    let mut command = Command::new(ready.launch().program());
    command
        .args(lane_argv(
            ready.help().lists_no_bare(),
            config.mcp_config(),
            config.settings(),
            mode,
            resume,
        ))
        .env_clear()
        .envs(lane_environment(grant, ready.launch(), ready.login()))
        .current_dir(folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

/// A turn's second start (11.9): when `claude`, started with `--resume`, reported its session
/// missing before its first `init`, the same command without `--resume` starts the turn again,
/// in a new session, but only once the grant's checks, and its login's folder's, pass again, as
/// before every spawn (3.2, 11.19).
pub struct StartAgain<'a> {
    pub grant: &'a LaunchGrant,
    /// The turn's probe, whose checked binary and login the first start ran.
    pub ready: &'a ReadyLane,
    pub config: &'a TurnConfig,
    pub mode: ExecutionMode,
    pub folder: &'a Path,
}

impl StartAgain<'_> {
    /// The second start's command, the first one's without `--resume`, once the grant's checks
    /// pass again on the binary the turn's probe vetted, and the login's folder passes its own.
    /// Otherwise why it may not start: the checks' reason, as a turn's probe gives it, or a binary
    /// that changed since the probe, which no probe vetted.
    pub fn command(&self) -> Result<Command, LaneFailure> {
        let checked = self.grant.check().map_err(not_ready_failure)?;
        self.grant
            .recheck_login(self.ready.login())
            .map_err(not_ready_failure)?;
        if checked.identity() != self.ready.launch().identity() {
            return Err(LaneFailure {
                code: None,
                message: "Claude Code changed on this computer as this turn started, so it didn't start again in a new session.".to_string(),
                resets_at: None,
            });
        }
        Ok(turn_command(
            self.grant,
            self.ready,
            self.config,
            self.mode,
            None,
            self.folder,
        ))
    }
}

/// Writes the prompt, exactly the UTF-8 bytes of the person's recorded message, then closes
/// stdin so `claude` reads EOF (3.5). Nothing is added to it.
pub async fn write_prompt(mut stdin: ChildStdin, prompt: &str) -> io::Result<()> {
    stdin.write_all(prompt.as_bytes()).await?;
    stdin.flush().await?;
    drop(stdin);
    Ok(())
}

/// A probe command (3.2): the same program and environment as a turn, stdin from null, and a
/// fresh, empty, runtime-owned working directory, so no project settings can load.
pub(super) fn probe_command(
    launch: &CheckedLaunch,
    environment: &[(OsString, OsString)],
    args: &[&str],
    folder: &Path,
) -> Command {
    let mut command = Command::new(launch.program());
    command
        .args(args)
        .env_clear()
        .envs(environment.iter().map(|(name, value)| (name, value)))
        .current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude_code::{Confinement, LaunchEnvSnapshot, RawLaunchGrant, Trust};

    const FLAGS_WITH_VALUES: [&str; 7] = [
        "--output-format",
        "--permission-mode",
        "--permission-prompts",
        "--setting-sources",
        "--mcp-config",
        "--settings",
        "--resume",
    ];

    fn strings(argv: &[OsString]) -> Vec<String> {
        argv.iter()
            .map(|arg| arg.to_str().unwrap().to_string())
            .collect()
    }

    /// The argv of each mode (3.3, 11.12): the same flags, but for the permission mode, which is
    /// `acceptEdits` to apply and Claude Code's own `plan` to plan only.
    #[test]
    fn the_argv_is_exactly_that_of_3_3_in_either_mode() {
        let mcp_config = Path::new("/private/tmp/instafy-claude-code-turn-x/mcp.json");
        let settings = Path::new("/private/tmp/instafy-claude-code-turn-x/settings.json");
        for (mode, permission_mode) in [
            (ExecutionMode::Apply, "acceptEdits"),
            (ExecutionMode::PlanOnly, "plan"),
        ] {
            assert_eq!(
                strings(&lane_argv(false, mcp_config, None, mode, None)),
                [
                    "--print",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--permission-mode",
                    permission_mode,
                    "--permission-prompts",
                    "none",
                    "--setting-sources",
                    "user",
                    "--strict-mcp-config",
                    "--mcp-config",
                    "/private/tmp/instafy-claude-code-turn-x/mcp.json",
                    "--include-partial-messages",
                ],
                "{mode:?}"
            );
            assert_eq!(
                strings(&lane_argv(false, mcp_config, Some(settings), mode, None))[11..],
                [
                    "--mcp-config",
                    "/private/tmp/instafy-claude-code-turn-x/mcp.json",
                    "--settings",
                    "/private/tmp/instafy-claude-code-turn-x/settings.json",
                    "--include-partial-messages",
                ]
            );
            let session = Uuid::new_v4();
            let resumed = strings(&lane_argv(true, mcp_config, None, mode, Some(session)));
            assert_eq!(resumed[5], permission_mode);
            assert_eq!(
                resumed[14..],
                [
                    "--no-bare".to_string(),
                    "--resume".to_string(),
                    session.to_string()
                ]
            );
            assert_eq!(
                strings(&lane_argv(true, mcp_config, None, mode, None))[14..],
                ["--no-bare"]
            );
        }
    }

    #[test]
    fn the_argv_holds_flags_and_their_values_and_nothing_forbidden() {
        const FORBIDDEN: [&str; 16] = [
            "--bare",
            "--dangerously-skip-permissions",
            "bypassPermissions",
            "dontAsk",
            "auto",
            "--system-prompt",
            "--append-system-prompt",
            "--allowedTools",
            "--allowed-tools",
            "--disallowedTools",
            "--disallowed-tools",
            "--add-dir",
            "--model",
            "--max-turns",
            "--continue",
            "--fork-session",
        ];
        let mcp_config = Path::new("/private/tmp/instafy-claude-code-turn-x/mcp.json");
        let settings = Path::new("/private/tmp/instafy-claude-code-turn-x/settings.json");
        for no_bare in [false, true] {
            for (mode, settings) in [
                (ExecutionMode::Apply, Some(settings)),
                (ExecutionMode::Apply, None),
                (ExecutionMode::PlanOnly, None),
            ] {
                for resume in [None, Some(Uuid::new_v4())] {
                    let argv = strings(&lane_argv(no_bare, mcp_config, settings, mode, resume));
                    let mut args = argv.iter();
                    while let Some(arg) = args.next() {
                        assert!(arg.starts_with("--"), "{arg} is not a flag in {argv:?}");
                        assert!(
                            !FORBIDDEN.contains(&arg.as_str())
                                && !arg.contains("system-prompt")
                                && !arg.starts_with("--permission-mode="),
                            "{arg} is never passed"
                        );
                        if FLAGS_WITH_VALUES.contains(&arg.as_str()) {
                            let value = args.next().expect("a flag value");
                            assert!(!FORBIDDEN.contains(&value.as_str()), "{value}");
                            if arg == "--permission-mode" {
                                // Only the two modes a lane turn runs in (11.12).
                                assert!(["acceptEdits", "plan"].contains(&value.as_str()));
                            }
                        }
                    }
                    assert_eq!(
                        argv.iter()
                            .filter(|arg| *arg == "--permission-mode")
                            .count(),
                        1
                    );
                }
            }
        }
    }

    #[cfg(unix)]
    fn folder(path: &Path, mode: u32) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        path.to_path_buf()
    }

    /// Each login's child gets the same environment but for `CLAUDE_CONFIG_DIR` (3.4, 11.19):
    /// its own folder, or none at all for Claude Code's usual folder, and never the one
    /// `INSTAFY_CLAUDE_CODE_ENV_JSON` names.
    #[cfg(unix)]
    #[test]
    fn the_environment_is_the_allowlist_the_logins_folder_the_granted_values_path_and_one_constant()
    {
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let bin = folder(&root.join("bin"), 0o755);
        let workspace = folder(&root.join("workspace"), 0o755);
        let in_workspace = folder(&workspace.join("space/node_modules/.bin"), 0o755);
        let writable = folder(&root.join("writable"), 0o777);
        let tmp = folder(&root.join("tmp"), 0o700);
        let work_folder = folder(&root.join("home/.claude-work"), 0o700);
        let (work, usual) = (Uuid::new_v4(), Uuid::new_v4());
        let snapshot = LaunchEnvSnapshot::from_lookup(|key| {
            let value = match key {
                "HOME" => "/home/person".to_string(),
                "USER" => "person".to_string(),
                "TMPDIR" => tmp.display().to_string(),
                "LANG" => "en_US.UTF-8".to_string(),
                "PATH" => format!(
                    "{}:/usr/bin:relative/bin:/bin:/usr/bin:",
                    in_workspace.display()
                ),
                _ => return None,
            };
            Some(value.into())
        });
        let raw = RawLaunchGrant {
            bin: Some(bin.join("claude").into()),
            path: Some(
                std::env::join_paths([
                    writable.clone(),
                    PathBuf::from("/usr/bin"),
                    root.join("missing"),
                    bin.clone(),
                ])
                .unwrap(),
            ),
            user_id: Some(Uuid::new_v4().to_string().into()),
            env_json: Some(
                r#"{"HTTPS_PROXY": "http://proxy.example:3128", "NO_PROXY": "localhost", "ANTHROPIC_BASE_URL": "http://gateway.example", "CLAUDE_CONFIG_DIR": "/elsewhere/.claude"}"#
                    .into(),
            ),
            logins_json: Some(
                serde_json::json!([
                    { "id": work, "configDir": work_folder },
                    { "id": usual, "configDir": null },
                ])
                .to_string()
                .into(),
            ),
        };
        let grant = LaunchGrant::parse(
            raw,
            snapshot,
            Confinement::new([workspace.clone()]),
            Trust::current(),
        )
        .unwrap()
        .unwrap();
        let launch = CheckedLaunch {
            program: bin.join("claude"),
            granted_dir: bin.clone(),
            identity: crate::claude_code::BinaryIdentity {
                canonical: bin.join("claude"),
                size: 0,
                modified: None,
            },
            granted_env: grant.granted_env().to_vec(),
        };
        let expected_path = format!("{}:/usr/bin:/bin", bin.display());
        let expected = |config_dir: Option<&str>| -> Vec<(OsString, OsString)> {
            [
                ("HOME", Some("/home/person")),
                ("USER", Some("person")),
                ("LANG", Some("en_US.UTF-8")),
                ("TMPDIR", tmp.to_str()),
                ("CLAUDE_CONFIG_DIR", config_dir),
                ("HTTPS_PROXY", Some("http://proxy.example:3128")),
                ("NO_PROXY", Some("localhost")),
                ("PATH", Some(expected_path.as_str())),
                ("ENABLE_CLAUDEAI_MCP_SERVERS", Some("false")),
            ]
            .into_iter()
            .filter_map(|(name, value)| Some((name.into(), value?.into())))
            .collect()
        };
        let checked = |login: Uuid| grant.check_login(grant.login(login).unwrap()).unwrap();
        assert_eq!(
            lane_environment(&grant, &launch, &checked(work)),
            expected(work_folder.to_str())
        );
        assert_eq!(
            lane_environment(&grant, &launch, &checked(usual)),
            expected(None)
        );
    }

    /// `mcp.json` in every turn, and `settings.json` only in one that applies its changes, on a
    /// version that approves a plain `mv` with them (3.3).
    #[cfg(unix)]
    #[test]
    fn a_turns_configuration_files_are_private_and_go_with_the_turn() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let tmp = folder(&root.join("tmp"), 0o700);
        let grant_with_tmp = |tmp: &Path, workspace: &Path| {
            let tmp = tmp.to_path_buf();
            LaunchGrant::parse(
                RawLaunchGrant {
                    bin: Some("/usr/local/bin/claude".into()),
                    user_id: Some(Uuid::new_v4().to_string().into()),
                    logins_json: Some(
                        format!(r#"[{{"id": "{}", "configDir": null}}]"#, Uuid::new_v4()).into(),
                    ),
                    ..RawLaunchGrant::default()
                },
                LaunchEnvSnapshot::from_lookup(|key| {
                    (key == "TMPDIR").then(|| tmp.clone().into_os_string())
                }),
                Confinement::new([workspace.to_path_buf()]),
                Trust::current(),
            )
            .unwrap()
            .unwrap()
        };
        let grant = grant_with_tmp(&tmp, &root.join("workspace"));
        let mode_of = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let newest = CliVersion::new(2, 1, 358);
        let config = TurnConfig::create(&grant, newest, ExecutionMode::Apply).unwrap();
        let mcp_config = config.mcp_config().to_path_buf();
        let settings = config.settings().unwrap().to_path_buf();
        assert!(mcp_config.starts_with(&tmp));
        assert_eq!(mcp_config.parent(), settings.parent());
        assert_eq!(
            std::fs::read_to_string(&mcp_config).unwrap(),
            EMPTY_MCP_CONFIG
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(&settings).unwrap())
                .unwrap(),
            moves::turn_settings(newest, moves::hook_command().as_deref()).unwrap()
        );
        assert_eq!(mode_of(&mcp_config), 0o600);
        assert_eq!(mode_of(&settings), 0o600);
        assert_eq!(mode_of(settings.parent().unwrap()), 0o700);
        drop(config);
        assert!(!settings.parent().unwrap().exists());

        for (version, mode) in [
            (newest, ExecutionMode::PlanOnly),
            (CliVersion::new(2, 1, 340), ExecutionMode::Apply),
        ] {
            let config = TurnConfig::create(&grant, version, mode).unwrap();
            assert_eq!(config.settings(), None, "{version} {mode:?}");
            let files = std::fs::read_dir(config.mcp_config().parent().unwrap()).unwrap();
            assert_eq!(files.count(), 1);
        }

        // Never inside a space folder, even when the runtime's temporary folder is.
        let inside = grant_with_tmp(&tmp, &root);
        assert!(TurnConfig::create(&inside, newest, ExecutionMode::Apply).is_err());
        assert_eq!(std::fs::read_dir(&tmp).unwrap().count(), 0);
    }
}
