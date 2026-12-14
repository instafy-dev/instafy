//! A local-engine turn (docs/Local-Engine-Turns.md 3.1, 11.12, 11.19, 11.23): the person's own
//! Claude Code, signed in on this computer in the folder of the login the turn's lease took,
//! carries out one turn of their agent, in the space's folder or, on a computer that runs turns at
//! once, in a folder of its own cloned from it (`turn_folder`), and the turn saves what it
//! changed, unless it only plans (`plan_only`). In order:
//!
//! 1. The space's folder as the runtime's Claude Code turns share it (`space_folder_turns`): a
//!    turn that may have a folder of its own shares it with the others until it ends, and one
//!    without has it to itself, with the job's process-environment lock, as for every turn, and
//!    keeps it until a Stop's report has read what it changed there. A Stop or the runtime's
//!    shutdown ends the wait. Then whether its lease still holds.
//! 2. The workspace token, verified: the end-of-turn save needs it, and a lane job has no
//!    controller token to fall back on.
//! 3. The folder: made if missing, brought up to date, its scaffold, the controller's pages. A
//!    pre-turn refresh that refuses saves ends the turn before anything starts. A turn of its own
//!    folder is cloned from the space's folder then, unless a Stop came meanwhile, and runs there
//!    from here on. One whose clone fails lets the others go, waits until it has the space's folder
//!    alone, as a turn without one does, takes steps 2 and 3 again, since that wait can be long,
//!    runs there and says why in a note.
//! 4. The pre-flight of 3.9 (`claude_code::preflight`), which a Stop ends.
//! 5. The starting point: the folder's `git status` (without one the turn ends here), the record a
//!    Stop reports from, and the pages of other chats the turn holds.
//! 6. The per-turn probe of the program and the turn's login, which decides, and which a plan
//!    limit's hold of that login fails (11.11); then whether the lease still holds, as the last
//!    step before the spawn.
//! 7. `claude`, with the login's `CLAUDE_CONFIG_DIR` (none for Claude Code's usual folder), run and
//!    stopped by `claude_code::supervise`, its steps and reply draft streamed through the handler
//!    every turn shares. It resumes the lane's session whichever computer saved it; when this one
//!    does not have it, `claude` starts once more in a new session (11.9).
//! 8. The save of a successful run that applies its changes, through the lane filter
//!    (`claude_code::saves`), and the turn's [`JobExecution`]: provider `claude-code`, the lane's
//!    conversation state, `apply/files`, `origin/apply`, `claude-code/usage` and
//!    `claude-code/run-log`, never a `codex/run-log`. A `plan_only` turn saves nothing.
//!
//! A turn of its own folder saves by merging into the space's folder
//! (`workspace_commit::save_turn_folder`), and what the space changed meanwhile is kept aside, on
//! a recovery ref. When it saves nothing (it failed, was stopped, or its save failed), its changes
//! are put into the space's folder unsaved, so they stay there as after a turn that ran there.
//!
//! However `claude` ended, what it changed under another chat's page is put back first. A failure
//! saves nothing and fails the job with its `claude-code/failure` code; one at the Claude plan's
//! limit also holds the turn's login until the limit resets, while the person's other logins keep
//! taking turns (11.11, 11.19). A save that fails after a run that went well fails nothing: the
//! reply is delivered, with a note that the changes stayed on this computer (D-C/D-V). A Stop ends
//! as a lost lease, and the executor reports what the turn changed. While the runtime shuts down,
//! the turn reports nothing.
//!
//! Every status step the turn sends as a note (what stayed on this computer, what was not saved,
//! permission denials, programs stopped) carries `presentation.placement: "reply_note"`: Studio
//! shows it under the reply once the turn is done, whether Details is open or not.

use super::*;
use crate::claude_code::command::{McpConfigFile, StartAgain, turn_command};
use crate::claude_code::events::{EventAdapter, LaneFailure, PROVIDER, Redactor};
use crate::claude_code::events::{redact_tokens, reply_note};
use crate::claude_code::job::{
    LaneJob, failure_artifacts, not_ready_failure, plan_limit_hold_failure, resume_session,
};
use crate::claude_code::saves::{KeptOff, kept_off_all, kept_off_sentence};
use crate::claude_code::supervise::{TurnEnd, TurnSpec, supervise};
use crate::claude_code::{FailureCode, Readiness};

/// A lane failure as the job's error: its `claude-code/failure` artifact, when it has a code, and
/// `extra` artifacts. Its text has any `sk-ant-` token replaced, as every string the lane sends
/// (3.6).
fn lane_error(failure: LaneFailure, extra: Vec<JsonValue>) -> anyhow::Error {
    let mut artifacts = failure_artifacts(&failure);
    artifacts.extend(extra);
    anyhow::Error::new(JobFailureWithArtifacts {
        message: redact_tokens(&failure.message),
        artifacts,
    })
}

/// The note of a turn that went well whose save failed: its changes are in the folder on this
/// computer only (D-C/D-V). Details holds the error (`origin/apply-error`).
const CHANGES_NOT_SAVED: &str =
    "Claude Code's changes stayed on this computer and weren't saved to the space.";

/// The note of a turn whose other changes, the ones no save sends, could not all go into the
/// space's folder, which stayed locked or could not take a copy: they wait in the turn's folder
/// for the runtime's next start (11.23).
const REST_WAITS: &str = "Some of Claude Code's changes wait in this turn's folder: the space's folder stayed busy or couldn't take them. They go into it when Instafy starts again on this computer.";

/// The note of a turn whose folder keeps `waits` of its changes for the runtime's next start: its
/// other changes, and the versions of files that nothing kept ([`REST_WAITS`]); none when nothing
/// waits.
fn rest_waits_step(waits: usize) -> Option<JobMessage> {
    (waits > 0).then(|| {
        status_step(
            REST_WAITS.to_string(),
            "claude_code_rest_waiting",
            json!({ "count": waits }),
        )
    })
}

/// The note of a turn that ran in the space's folder because it could have no folder of its own
/// (11.23), naming the entry that refused the clone when there is one, so the person can fix it.
fn no_folder_of_its_own(
    unreadable: Option<&turn_folder::Unreadable>,
    redactor: &Redactor,
) -> JobMessage {
    let (content, details) = match unreadable {
        Some(turn_folder::Unreadable(entry)) => {
            let entry = redact_tokens(entry);
            (
                format!(
                    "Instafy can't read {entry}, so this turn had no folder of its own: Claude Code worked in the space's folder, one turn at a time."
                ),
                json!({ "path": entry }),
            )
        }
        None => (
            "Instafy couldn't make this turn a folder of its own, so Claude Code worked in the space's folder, one turn at a time.".to_string(),
            json!({}),
        ),
    };
    status_step(
        redactor.text(&content),
        "claude_code_no_turn_folder",
        details,
    )
}

/// Waits for this process's origin's own writes of the space's folder, when it runs here, before a
/// turn folder's other changes go in (`turn_folder::bring_back`), or the bundled files' saved
/// versions.
pub(super) async fn queue_behind_origin(
    hold: Option<origin_http_server::server::TurnFolders>,
) -> Option<tokio::sync::OwnedMutexGuard<()>> {
    match hold {
        Some(hold) => Some(hold.queue().await),
        None => None,
    }
}

/// A failure with no code of 5.5's table: its own words, in Details.
fn uncoded(message: impl Into<String>) -> LaneFailure {
    LaneFailure {
        code: None,
        message: message.into(),
        resets_at: None,
    }
}

/// A status step of the turn: a note under its reply, never part of it (3.7), which Studio shows
/// there once the turn is done ([`reply_note`]).
pub(super) fn status_step(content: String, kind: &str, details: JsonValue) -> JobMessage {
    let mut metadata = json!({ "kind": kind, "presentation": reply_note() });
    if let (Some(map), JsonValue::Object(details)) = (metadata.as_object_mut(), details) {
        map.extend(details);
    }
    JobMessage {
        content,
        message_type: Some("status".to_string()),
        metadata: Some(metadata),
    }
}

/// The status step of a turn that left programs running, which the runtime stopped as the turn
/// ended (3.6). Background commands and helpers a turn starts do not outlive it.
pub(super) fn programs_stopped_step(count: usize) -> Option<JobMessage> {
    let sentence = match count {
        0 => return None,
        1 => "Claude Code left 1 program running when it finished; Instafy stopped it.".to_string(),
        count => format!(
            "Claude Code left {count} programs running when it finished; Instafy stopped them."
        ),
    };
    Some(status_step(
        sentence,
        "claude_code_programs_stopped",
        json!({ "count": count }),
    ))
}

/// The `apply/files` artifact of a lane save: the files it saved, by their folder-relative paths,
/// as Studio's file list and Undo read them (3.8).
fn apply_files_artifact(files: &[CodexFileDescriptor], file_conflict: bool) -> JsonValue {
    let mut artifact = json!({
        "kind": "apply/files",
        "files": files.iter().map(apply_files_entry).collect::<Vec<_>>(),
        "metadata": { "provider": PROVIDER },
    });
    // A turn folder can keep a conflicting version aside before /apply
    // runs. Let the controller hold dependent work even if no file applied.
    if file_conflict {
        artifact["metadata"]["fileConflict"] = json!(true);
    }
    artifact
}

/// `wait`, a wait for the space's folder, unless the turn is stopped or the runtime shuts down
/// first (11.23). A Stop ends the turn as a Stop during the pre-flight does, and a shutdown as it
/// ends a running turn, which reports nothing.
async fn until_stopped<T>(
    wait: impl std::future::Future<Output = T>,
    stop: &JobCancelSignal,
    shutdown: &crate::agent::ShutdownSignal,
) -> Result<T> {
    tokio::select! {
        biased;
        () = stop.cancelled() => bail!("job lease lost while the turn waited for the space's folder"),
        () = shutdown.cancelled() => Err(anyhow::Error::new(stopped_turn::ShutdownReportsNothing)),
        taken = wait => Ok(taken),
    }
}

/// The space's folder as a turn found it ready ([`JobProcessor::ready_the_space_folder`]).
struct ReadySpaceFolder {
    path: PathBuf,
    workspace_token: String,
    /// The "Not saved: …" sentences of its refresh: work of earlier turns it could not bring in.
    not_saved: Vec<String>,
}

impl JobProcessor {
    /// The space's folder to a turn that runs in it, alone (11.23): once every turn that may have a
    /// folder of its own has ended, so nothing of theirs comes in while it runs, and with one turn's
    /// process environment at a time (3.4). `turn_start` keeps the folder for it until a Stop's
    /// report has read what it changed there. A Stop or the runtime's shutdown ends the wait.
    async fn alone_in_the_space_folder(
        &self,
        turn_start: &stopped_turn::TurnStart,
        stop: &JobCancelSignal,
        shutdown: &crate::agent::ShutdownSignal,
    ) -> Result<tokio::sync::MutexGuard<'static, ()>> {
        let space_folder = until_stopped(
            self.space_folder_turns.clone().write_owned(),
            stop,
            shutdown,
        )
        .await?;
        turn_start.keep_the_space_folder(space_folder);
        until_stopped(JOB_PROCESS_ENV_LOCK.lock(), stop, shutdown).await
    }

    /// Steps 2 and 3 of a turn ([`Self::run_claude_code_turn`]), once it has its hold on the
    /// space's folder: the workspace token, and the folder, up to date, with its scaffold and the
    /// controller's pages. A turn that then waits for another hold takes them again.
    async fn ready_the_space_folder(
        &self,
        registration: &Registration,
        job: &LeaseJob,
        project_id: Uuid,
        commit_to_workspace: bool,
        mode: crate::claude_code::ExecutionMode,
    ) -> Result<ReadySpaceFolder> {
        // The workspace token: required, since nothing else can save the turn.
        let workspace_token = match self.verified_workspace_token(registration, job).await {
            Ok(Some(token)) => token,
            Ok(None) => {
                return Err(lane_error(
                    uncoded(
                        "Instafy couldn't confirm this turn may save to the space, so Claude Code didn't start.",
                    ),
                    Vec::new(),
                ));
            }
            Err(error) => {
                return Err(lane_error(
                    uncoded(format!(
                        "Instafy couldn't confirm this turn may save to the space, so Claude Code didn't start.\n{error:#}"
                    )),
                    Vec::new(),
                ));
            }
        };
        let path = self.prepare_workspace_dir(&project_id)?;
        let pre_turn_refresh = if commit_to_workspace {
            Some(
                Box::pin(self.refresh_workspace_before_turn(
                    registration,
                    job,
                    project_id,
                    Some(workspace_token.as_str()),
                    None,
                ))
                .await,
            )
        } else {
            None
        };
        // A turn whose save would be refused ends before anything starts. Every lane turn that
        // applies its changes may write files, so the lane asks as a turn that must write them
        // does; a `plan_only` turn saves nothing, so a refused save does not end it.
        let writes_files = RuntimeJobExpectations {
            workspace_file_changes: mode.saves(),
            ..RuntimeJobExpectations::default()
        };
        if let Some(failure) = turn_that_cannot_save(
            job,
            commit_to_workspace,
            false,
            writes_files,
            pre_turn_refresh.as_ref(),
        ) {
            warn!(
                job_id = %job.id,
                "this space refuses this Claude Code turn's saves; it ends before Claude Code starts"
            );
            return Err(failure.into());
        }
        learn::ensure_project_memory_scaffold_in(&path, self.scaffold_scope());
        space_pages::take_the_controllers_pages(&path, &job.payload);
        Ok(ReadySpaceFolder {
            path,
            workspace_token,
            not_saved: pre_turn_refresh
                .as_ref()
                .map(workspace_commit::PreTurnRefreshOutcome::not_saved_sentences)
                .unwrap_or_default(),
        })
    }

    /// Runs a local-engine turn: see the module's description for its steps.
    pub(super) async fn run_claude_code_turn(
        &self,
        registration: &Registration,
        job: &LeaseJob,
        commit_to_workspace: bool,
        progress: Option<JobProgress>,
        cancel_signal: Option<JobCancelSignal>,
        turn_start: &stopped_turn::TurnStart,
    ) -> Result<JobExecution> {
        // The checks of 3.9 that need only the job and the grant, again as the turn starts.
        let lane = self
            .claude_code_lane()
            .map_err(|reason| lane_error(not_ready_failure(reason), Vec::new()))?;
        let lane_job =
            LaneJob::of(job, lane.grant()).map_err(|failure| lane_error(failure, Vec::new()))?;
        let mode = lane_job.mode();
        let login = lane_job.login();

        // 1. A turn that may work in a folder of its own (11.23) runs beside this runtime's other
        // Claude Code turns: its `claude` gets an environment of its own (3.4), and it shares the
        // space's folder with them from here on, so its refresh, scaffold and pages never go in
        // while a turn runs there. Without one, it has the space's folder to itself, and one
        // turn's process environment at a time, as for every turn. A Stop or the runtime's
        // shutdown ends either wait.
        let project_id = self.project_id_for_job(job)?;
        let turn_folders = (project_id == self.config.project_id)
            .then(|| self.turn_folder_place().cloned().zip(self.turn_folders()))
            .flatten()
            .and_then(|(place, hold)| {
                turn_folder::TurnRepo::of(&self.config.project_workspace_dir(&project_id))
                    .map(|repo| (place, hold, repo))
            });
        let stop = cancel_signal.clone().unwrap_or_default();
        let shutdown = self.shutdown_signal();
        let (mut beside_the_others, mut _job_process_env_guard) = if turn_folders.is_some() {
            let beside = until_stopped(
                self.space_folder_turns.clone().read_owned(),
                &stop,
                &shutdown,
            )
            .await?;
            (Some(beside), None)
        } else {
            (
                None,
                Some(
                    self.alone_in_the_space_folder(turn_start, &stop, &shutdown)
                        .await?,
                ),
            )
        };
        ensure_lease_held(
            cancel_signal.as_ref(),
            "before the folder was brought up to date",
        )?;

        // 2 and 3. The workspace token, and the folder, up to date.
        let mut ready = self
            .ready_the_space_folder(registration, job, project_id, commit_to_workspace, mode)
            .await?;
        // A turn of its own folder runs in a clone of the space's folder as it is now (11.23),
        // beside the others until it ends. It reads how the folder begins and writes it beside it,
        // so what the turn changed reaches the space's folder whatever happens to this process
        // (`turn_folder::TurnFolder::begin`). One whose clone fails, or whose start git cannot
        // read, runs in the space's folder instead, alone there as a turn without one is, and says
        // why. A clone refused for want of permission keeps this runtime to one turn at a time
        // until a clone is made again (`note_turn_folder_clone`). A Stop that came meanwhile ends
        // the turn before it clones.
        let mut without_a_folder = None;
        let isolated = match turn_folders.as_ref() {
            Some((place, _, repo)) => {
                ensure_lease_held(cancel_signal.as_ref(), "before the turn's folder was made")?;
                let begun = async {
                    let name = turn_folder_name(job);
                    let turn_folder = turn_folder::TurnFolder::clone_of(place, repo, &name).await?;
                    let started = turn_folder.begin().await?;
                    Ok::<_, anyhow::Error>((turn_folder, started))
                };
                match begun.await {
                    Ok(begun) => {
                        self.note_turn_folder_clone(lane, false);
                        Some(begun)
                    }
                    Err(error) => {
                        drop(beside_the_others.take());
                        if turn_folder::refused_for_want_of_permission(&error) {
                            self.note_turn_folder_clone(lane, true);
                        }
                        let redactor = Redactor::new(&ready.path, lane.grant().snapshot().home());
                        warn!(
                            job_id = %job.id,
                            error = %redactor.text(&format!("{error:#}")),
                            "a Claude Code turn has no folder of its own; it runs in the space's folder, alone"
                        );
                        without_a_folder = Some(no_folder_of_its_own(
                            error.downcast_ref::<turn_folder::Unreadable>(),
                            &redactor,
                        ));
                        // The wait can last as long as the turns it waits for, so the token may be
                        // too old by then, and the folder has their changes: both are made ready
                        // again, as for a turn that waited before it began.
                        _job_process_env_guard = Some(
                            self.alone_in_the_space_folder(turn_start, &stop, &shutdown)
                                .await?,
                        );
                        ensure_lease_held(
                            cancel_signal.as_ref(),
                            "before the folder was brought up to date",
                        )?;
                        // The first refresh named what it could not bring in, and the second one
                        // finds it kept already: both refreshes' sentences go under the reply.
                        let first = ready.not_saved;
                        ready = self
                            .ready_the_space_folder(
                                registration,
                                job,
                                project_id,
                                commit_to_workspace,
                                mode,
                            )
                            .await?;
                        ready.not_saved.extend(first);
                        None
                    }
                }
            }
            None => None,
        };
        let ReadySpaceFolder {
            path: space_folder,
            workspace_token,
            mut not_saved,
        } = ready;
        let folder: PathBuf = isolated
            .as_ref()
            .map(|(turn_folder, _)| turn_folder.path().to_path_buf())
            .unwrap_or_else(|| space_folder.clone());

        // 4. The pre-flight: no project configuration, unsafe import or link (3.9). It refuses a
        // folder it cannot check within its own deadline, and a Stop ends it as a Stop ends the
        // rest of the turn: no completion, and the job's locks are released. What it says goes
        // through the turn's redactor, as every string the lane sends does (3.6): git's own words
        // can name the folder or the home folder.
        tokio::select! {
            biased;
            () = stop.cancelled() => bail!("job lease lost while the folder was checked"),
            checked = crate::claude_code::preflight::check(&folder) => {
                checked.map_err(|mut failure| {
                    failure.message = Redactor::new(&folder, lane.grant().snapshot().home())
                        .text(&failure.message);
                    lane_error(failure, Vec::new())
                })?;
            }
        }

        // 5. Where the turn starts from. Without the folder's status nothing could say what the
        // turn changed, so it never starts.
        let Some(git_status_before) = collect_git_status_porcelain(&folder).await else {
            return Err(lane_error(
                LaneFailure::new(
                    FailureCode::PreflightFailed,
                    "Instafy couldn't read the state of this space's folder, so Claude Code didn't start.",
                ),
                Vec::new(),
            ));
        };
        match isolated.as_ref() {
            Some((turn_folder, _)) => turn_start.record_local_engine_turn_in(
                turn_folder.clone(),
                &git_status_before,
                &space_folder,
            ),
            None => turn_start.record_local_engine_turn(&folder, &git_status_before),
        }
        let mut held_pages = space_pages::HeldPages::of_turn(
            &folder,
            job.conversation_id.as_ref(),
            &space_pages::installed_page_commands(),
            Some(&git_status_before),
        );

        // 6. The per-turn probe of the program and the turn's login decides. One that disagrees
        // with the registered capability publishes the new value, and the registration loop
        // registers again (3.2). While a plan limit holds the login, a turn that was leased on it
        // all the same fails as `plan_limit` (11.11, 11.19).
        let probe = lane.probe_and_publish(login).await;
        if probe.capability_changed {
            tracing::info!(
                job_id = %job.id,
                %login,
                ready = probe.readiness.is_ready(),
                "the Claude Code capability changed at a turn's probe; this runtime registers again"
            );
        }
        let ready = match probe.readiness {
            Readiness::Ready(ready) => ready,
            Readiness::NotReady(reason) => {
                return Err(lane_error(not_ready_failure(reason), Vec::new()));
            }
            Readiness::Held(hold) => {
                return Err(lane_error(plan_limit_hold_failure(&hold), Vec::new()));
            }
        };
        confirm_lease_held(cancel_signal.as_ref(), "before Claude Code started").await?;

        // 7. `claude`, supervised, with the environment of the login the probe checked. It
        // resumes the lane's session whichever computer saved it; when this one does not have it,
        // the turn starts `claude` once more without `--resume`, in a new session (11.9).
        let resume = resume_session(job.payload.get("provider_conversation_state"));
        let mcp_config = McpConfigFile::create(lane.grant()).map_err(|error| {
            lane_error(
                uncoded(format!(
                    "Instafy couldn't write Claude Code's settings for this turn, so it didn't start: {error}"
                )),
                Vec::new(),
            )
        })?;
        let command = turn_command(lane.grant(), &ready, &mcp_config, mode, resume, &folder);
        let start_again = resume.map(|_| StartAgain {
            grant: lane.grant(),
            ready: &ready,
            mcp_config: &mcp_config,
            mode,
            folder: &folder,
        });
        let mut adapter = EventAdapter::for_turn(lane.grant(), &folder, mode);
        let mut reply_draft = progress
            .as_ref()
            .and_then(|progress| progress.reply_draft.clone())
            .map(|sender| reply_draft::ReplyDraftStream::start(sender, true, false));
        let mut steps = progress.as_ref().map(StepStream::of);
        let mut events: Vec<JsonValue> = Vec::new();
        let runtime_id = registration.runtime_id;
        let job_id = job.id;
        let limits = self.claude_code_turn_limits();
        tracing::info!(
            job_id = %job.id,
            %login,
            cli = %ready.cli(),
            mode = mode.as_str(),
            resumed = resume.is_some(),
            "starting the person's Claude Code for a local-engine turn"
        );
        // From here Claude Code may write in the turn's folder, which then stays until the turn's
        // changes are in the space's folder. A turn that ended before this removed it (11.23).
        if let Some((turn_folder, _)) = isolated.as_ref() {
            turn_folder.running();
        }
        let outcome = {
            let mut on_event = |event: &JsonValue| {
                events.push(event.clone());
                stream_turn_event(
                    event,
                    reply_draft.as_mut(),
                    steps.as_mut(),
                    &extract_codex_messages,
                    &runtime_id,
                    job_id,
                );
            };
            supervise(
                command,
                TurnSpec {
                    prompt: lane_job.prompt(),
                    start_again,
                    stop: &stop,
                    shutdown: &shutdown,
                },
                &limits,
                &mut adapter,
                &mut on_event,
            )
            .await
        };
        drop(mcp_config);
        drop(reply_draft);
        tracing::info!(
            job_id = %job.id,
            end = ?outcome.end,
            exit = ?outcome.exit_status,
            cleanup_confirmed = outcome.cleanup_confirmed,
            started_again = outcome.started_again,
            "Claude Code's turn ended"
        );
        // However the run ended, the runtime's shutdown included, a page another chat made is as
        // it was before anything reads the folder (3.8, step 2). It is a change on this computer
        // only, so a turn that reports nothing still makes it.
        held_pages
            .put_back(
                &folder,
                Some(&git_status_before),
                space_pages::TurnSteps::of_events(&folder, &events),
            )
            .await;
        // A turn of its own folder that will not save puts what it changed into the space's
        // folder, unsaved, where a turn that ran there would have left it (11.23).
        let saves = commit_to_workspace && mode.saves();
        let mut rest_waits = None;
        if let Some((turn_folder, started)) = isolated.as_ref()
            && !(saves && matches!(outcome.end, TurnEnd::Succeeded))
        {
            let (kept_aside, waits) = self
                .put_turn_folder_changes(turn_folder, started, &space_folder, &held_pages, job)
                .await;
            not_saved.extend(kept_aside);
            rest_waits = waits;
        }
        if matches!(outcome.end, TurnEnd::Shutdown) {
            return Err(anyhow::Error::new(stopped_turn::ShutdownReportsNothing));
        }
        let mut artifacts: Vec<JsonValue> = Vec::new();
        artifacts.extend(adapter.usage_artifact());
        artifacts.push(adapter.run_log().artifact());
        let programs_stopped = outcome.programs_stopped;
        match outcome.end {
            TurnEnd::Succeeded => {}
            TurnEnd::Shutdown | TurnEnd::Stopped => {
                // No completion: the executor reports what the turn changed (3.6, step 5).
                bail!("job lease lost while Claude Code ran");
            }
            TurnEnd::Failed(failure) => {
                warn!(
                    job_id = %job.id,
                    code = ?failure.code,
                    "Claude Code's turn failed; nothing is saved"
                );
                // The person's other waiting turns on this login wait for its plan's limit to
                // reset, instead of each starting and failing in turn; their other logins keep
                // taking turns (11.11, 11.19).
                if failure.code == Some(FailureCode::PlanLimit) {
                    lane.hold_for_plan_limit(login, failure.resets_at);
                }
                return Err(lane_error(failure, artifacts));
            }
        }

        // 8. The save, of a turn that applies its changes: a `plan_only` turn saves nothing, and
        // its reply is delivered all the same (11.12).
        let progress_sender = progress.as_ref().map(|progress| progress.sender.clone());
        let mut status_steps: Vec<JobMessage> =
            without_a_folder.into_iter().chain(rest_waits).collect();
        let mut files: Vec<CodexFileDescriptor> = Vec::new();
        let mut saved = false;
        let mut file_conflict = false;
        if let Some((turn_folder, started)) = isolated.as_ref()
            && saves
        {
            let saving = self
                .save_turn_folder(TurnFolderTurn {
                    registration,
                    job,
                    project_id,
                    turn_folder,
                    space_folder: &space_folder,
                    started,
                    workspace_token: &workspace_token,
                    progress_sender: progress_sender.clone(),
                    cancel_signal: cancel_signal.as_ref(),
                    held_pages: &held_pages,
                    redactor: adapter.redactor(),
                })
                .await?;
            files = saving.files;
            saved = saving.saved;
            file_conflict = saving.file_conflict;
            artifacts.extend(saving.artifacts);
            not_saved.extend(saving.not_saved);
            status_steps.extend(saving.status_steps);
        } else if saves {
            match collect_git_status_porcelain(&folder).await {
                Some(after) => {
                    files =
                        status_delta_files_for_checkpoint(&folder, &git_status_before, &after, &[]);
                }
                None => status_steps.push(changes_unreadable_step()),
            }
            held_pages.leave_out_held(&mut files);
            let reasons = kept_off_all(
                &folder,
                files
                    .iter()
                    .map(|file| file.workspace_path.clone())
                    .collect(),
            )
            .await;
            let mut kept: Vec<(String, KeptOff)> = Vec::new();
            let mut reasons = reasons.into_iter();
            files.retain(|file| match reasons.next().flatten() {
                Some(reason) => {
                    kept.push((file.workspace_path.clone(), reason));
                    false
                }
                None => true,
            });
            if let Some(sentence) = kept_off_sentence(&kept) {
                status_steps.push(status_step(
                    adapter.redactor().text(&sentence),
                    "claude_code_not_saved",
                    json!({
                        "paths": kept
                            .iter()
                            .map(|(path, _)| redact_tokens(path))
                            .collect::<Vec<_>>(),
                    }),
                ));
            }
            if !files.is_empty() {
                if let Some(sender) = progress_sender.as_ref() {
                    let _ = sender.send(JobMessage {
                        content: "Syncing workspace changes…".to_string(),
                        message_type: Some("status".to_string()),
                        metadata: Some(json!({
                            "kind": "workspace_commit",
                            "status": "started",
                            "activity": activity_labels::runtime_status_activity("workspace_commit"),
                        })),
                    });
                }
                match workspace_commit::commit_to_hosted_origin(
                    &self.config.controller_base_url,
                    &workspace_token,
                    project_id,
                    registration.runtime_id,
                    job.id,
                    job.run_id,
                    &folder,
                    &files,
                    None,
                    progress_sender.clone(),
                    self.local_origin_sync(),
                    &workspace_commit::version_title(job),
                )
                .await
                {
                    Ok(Some(result)) => {
                        artifacts.push(origin_apply_artifact(&result, None));
                        saved = true;
                        not_saved.extend(result.not_saved_sentences());
                        if let Some(sender) = progress_sender.as_ref() {
                            let _ = sender.send(workspace_commit_progress_message(&result));
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        // A Stop that came before the save was let in: the turn ends as a
                        // stopped one, with its change kept.
                        if stopped_turn::a_stop_refused_the_save(cancel_signal.as_ref()).await {
                            return Err(
                                error.context("job lease lost before its changes were saved")
                            );
                        }
                        // The run went well, so its reply is delivered: the turn is not failed.
                        // Its changes stay on this computer, a note says so, and Details has the
                        // error. Nothing was saved, so `apply/files` lists nothing (D-C/D-V).
                        let error = adapter.redactor().text(&format!("{error:#}"));
                        warn!(
                            job_id = %job.id,
                            %error,
                            "Claude Code's changes couldn't be saved to the space; they stay on this computer"
                        );
                        artifacts.push(json!({
                            "kind": "origin/apply-error",
                            "metadata": { "error": error },
                        }));
                        status_steps.push(status_step(
                            CHANGES_NOT_SAVED.to_string(),
                            "claude_code_changes_not_saved",
                            json!({
                                "reason": "save_failed",
                                "paths": files
                                    .iter()
                                    .map(|file| redact_tokens(&file.workspace_path))
                                    .collect::<Vec<_>>(),
                            }),
                        ));
                        files.clear();
                    }
                }
            }
        }
        // The open views of the sites the save changed reload, and their previews are pictured
        // again; the reply waits for neither. There are no page cards in v1 (3.8, step 5).
        preview_pictures::reload_and_picture_turn_sites(
            &space_folder,
            project_id,
            false,
            &files,
            saved,
            cancel_signal.clone(),
            self.picture_sender(),
        );
        artifacts.insert(0, apply_files_artifact(&files, file_conflict));
        artifacts.extend(held_pages.artifact());

        // What stayed on this computer, and what was not saved: notes of their own, never lines
        // appended to the reply (3.7).
        let mut held_lines = String::new();
        held_pages.reply(&mut held_lines, &files);
        if !held_lines.trim().is_empty() {
            status_steps.push(status_step(
                adapter.redactor().text(held_lines.trim()),
                "claude_code_held_pages",
                json!({}),
            ));
        }
        let mut not_saved_text = String::new();
        save_report::append_not_saved(&mut not_saved_text, &not_saved);
        if !not_saved_text.trim().is_empty() {
            status_steps.push(status_step(
                adapter.redactor().text(not_saved_text.trim()),
                "claude_code_save_not_saved",
                json!({}),
            ));
        }
        status_steps.extend(adapter.permission_denials_step());
        status_steps.extend(programs_stopped_step(programs_stopped));
        status_steps.extend(super::put_back_edit_messages(
            &held_pages,
            &folder,
            &[&events],
        ));

        let messages = with_runtime_metadata_vec(extract_codex_messages(&events), &runtime_id);
        let messages_streamed = steps.as_ref().is_some_and(StepStream::all_streamed);
        Ok(JobExecution {
            summary: adapter.reply().unwrap_or_default().to_string(),
            suggested_replies: Vec::new(),
            provider: PROVIDER.to_string(),
            artifacts,
            provider_conversation_state: adapter.conversation_state(registration.runtime_id),
            messages,
            messages_streamed,
            final_messages: with_runtime_metadata_vec(status_steps, &runtime_id),
        })
    }
}

/// What a turn that works in a folder of its own needs for its save (docs/Local-Engine-Turns.md
/// 11.23).
struct TurnFolderTurn<'a> {
    registration: &'a Registration,
    job: &'a LeaseJob,
    project_id: Uuid,
    turn_folder: &'a turn_folder::TurnFolder,
    /// The space's folder, which the save merges into.
    space_folder: &'a Path,
    /// How the turn folder began (`turn_folder::TurnFolder::begin`).
    started: &'a turn_folder::Started,
    workspace_token: &'a str,
    progress_sender: Option<JobMessageSender>,
    cancel_signal: Option<&'a JobCancelSignal>,
    held_pages: &'a space_pages::HeldPages,
    redactor: &'a Redactor,
}

impl TurnFolderTurn<'_> {
    /// What goes into the space's folder beside this turn's save, unsaved, as it is (11.23):
    /// `rest`, the files of `kept_off`, and the files of `files` past what one `/apply` of
    /// `limits` takes, which leave `files` and are named in a note of `saving`'s, all without any
    /// file the save still sends. Where the space's folder changed one of those past it too, the
    /// turn's version goes beside it (`turn_folder::rest_past_room`).
    fn rest_beside_the_save(
        &self,
        saving: &mut TurnFolderSaving,
        files: &mut Vec<CodexFileDescriptor>,
        kept_off: &[(String, KeptOff)],
        mut rest: Vec<turn_folder::RestChange>,
        limits: Option<turn_folder::ApplyLimits>,
    ) -> Vec<turn_folder::RestChange> {
        let folder = self.turn_folder.path();
        let past_room = limits.map_or_else(Vec::new, |limits| {
            turn_folder::past_room(folder, files, self.started, limits)
        });
        saving.status_steps.extend(not_saved_step(
            &past_room,
            NotSaved::PastRoom,
            self.held_pages,
            self.redactor,
        ));
        let kept_off: Vec<String> = kept_off.iter().map(|(path, _)| path.clone()).collect();
        rest.extend(turn_folder::rest_of_files(folder, &kept_off, self.started));
        rest.extend(turn_folder::rest_past_room(
            folder,
            &past_room,
            self.started,
        ));
        let sent: HashSet<&str> = files
            .iter()
            .map(|file| file.workspace_path.as_str())
            .collect();
        rest.retain(|change| !sent.contains(change.path.as_str()));
        rest
    }
}

/// What the save of a turn of its own folder gives its reply.
#[derive(Default)]
struct TurnFolderSaving {
    /// The files it saved, as `apply/files` lists them.
    files: Vec<CodexFileDescriptor>,
    saved: bool,
    /// The space kept its version of a file the turn also changed.
    file_conflict: bool,
    artifacts: Vec<JsonValue>,
    /// "Not saved: …" sentences.
    not_saved: Vec<String>,
    status_steps: Vec<JobMessage>,
}

/// The name of a turn's folder: its agent's id, so the agent's Claude Code sessions stay in one
/// place, else its handle, else the job's id (11.23).
fn turn_folder_name(job: &LeaseJob) -> String {
    let agent = job.payload.pointer("/metadata/agent");
    agent
        .and_then(|agent| agent.get("id"))
        .and_then(JsonValue::as_str)
        .or_else(|| {
            agent
                .and_then(|agent| agent.get("handle"))
                .and_then(JsonValue::as_str)
        })
        .map(str::to_string)
        .unwrap_or_else(|| job.id.to_string())
}

/// The turn's agent's handle, which a merged file's conflict labels would name.
fn turn_agent_handle(job: &LeaseJob) -> String {
    job.payload
        .pointer("/metadata/agent/handle")
        .and_then(JsonValue::as_str)
        .unwrap_or("agent")
        .to_string()
}

/// The note of a turn whose changes git could not read at its end, so no save sent them (3.8, step
/// 1). They are in the space's folder, also those of a turn of its own folder (11.23).
fn changes_unreadable_step() -> JobMessage {
    status_step(
        "Claude Code's changes stayed on this computer and weren't saved to the space: Instafy couldn't read what changed in this space's folder.".to_string(),
        "claude_code_changes_not_saved",
        json!({ "reason": "status_unreadable" }),
    )
}

/// The note of a save that merged the turn's changes with the space's (11.23).
fn merged_sentence(paths: &[String]) -> String {
    format!(
        "Claude Code's changes to {} were merged with changes made in the space while it worked.",
        paths.join(", ")
    )
}

/// `paths` as a note names them: the first ten, then how many more.
fn named(paths: &[&str]) -> String {
    const NAMED: usize = 10;
    let mut named = paths
        .iter()
        .take(NAMED)
        .copied()
        .collect::<Vec<_>>()
        .join(", ");
    if paths.len() > NAMED {
        named.push_str(&format!(" and {} more", paths.len() - NAMED));
    }
    named
}

/// The note of a turn's other changes (its ignored files, Claude Code's own files) that stayed out
/// of the space's folder, since the space's folder changed them too while the turn worked, or holds
/// a link above them or another kind of entry where they go.
fn not_brought_back_sentence(paths: &[String]) -> Option<String> {
    if paths.is_empty() {
        return None;
    }
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    Some(format!(
        "Claude Code's changes to {} stayed out of the space's folder, which changed them too while it worked or holds a link or another kind of entry there.",
        named(&paths)
    ))
}

/// Why files of a turn of its own folder go with the rest, unsaved (11.23).
#[derive(Clone, Copy)]
enum NotSaved {
    /// Their names, which `/apply` refuses (`turn_folder::TurnChanges::refused`).
    NameRefused,
    /// They are past what one `/apply` takes (`turn_folder::past_room`).
    PastRoom,
}

/// The status step that names files of a turn of its own folder that go with the rest, unsaved,
/// and why, a deletion as any other change. One under another chat's page goes back nowhere, and
/// is not named. Redacted as the lane filter's step is (3.8).
fn not_saved_step(
    paths: &[String],
    why: NotSaved,
    held_pages: &space_pages::HeldPages,
    redactor: &Redactor,
) -> Option<JobMessage> {
    let (one, several, reason) = match why {
        NotSaved::NameRefused => (
            "a space can't save a file with that name",
            "a space can't save files with those names",
            "name_refused",
        ),
        NotSaved::PastRoom => {
            let why = "past what one save can take";
            (why, why, "over_limits")
        }
    };
    let paths: Vec<&str> = paths
        .iter()
        .map(String::as_str)
        .filter(|path| !held_pages.holds(path))
        .collect();
    let sentence = match paths.as_slice() {
        [] => return None,
        [path] => format!("Not saved: {path} ({one})."),
        many => format!("Not saved: {} ({several}).", named(many)),
    };
    Some(status_step(
        redactor.text(&sentence),
        "claude_code_not_saved",
        json!({
            "reason": reason,
            "paths": paths.iter().map(|path| redact_tokens(path)).collect::<Vec<_>>(),
        }),
    ))
}

/// Where a turn's versions of files the space changed too were kept.
pub(super) enum KeptAt {
    /// A recovery ref of the space's repository, which History lists.
    Ref(String),
    /// Copies beside the files, in the space's folder, for a space whose origin keeps no history.
    Copies(Vec<String>),
    /// Nothing kept them, or nothing had to: the last saved version holds them already.
    Nowhere,
}

/// The bytes of the regular file at `path`, opened without following a link or waiting on a
/// pipe, and `None` for anything else: the lane filter read a link's own text, never what it
/// points to (3.8).
fn file_bytes(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    if !std::fs::symlink_metadata(path)?.is_file() {
        return Ok(None);
    }
    let mut file = crate::claude_code::saves::open_without_following(path)?;
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes)?;
    Ok(Some(bytes))
}

/// Whether `folder`, a turn's, holds a folder at `path`.
fn a_folder_is_at(folder: &Path, path: &str) -> bool {
    std::fs::symlink_metadata(folder.join(path)).is_ok_and(|metadata| metadata.is_dir())
}

impl JobProcessor {
    /// The turn's versions of `paths`, which the space's folder changed too, kept from its folder
    /// (11.23): on a `conflict` recovery ref of the space's repository, else, when the origin
    /// cannot make one, as where it keeps no history, as copies beside the files, unsaved
    /// (`turn_folder::kept_copy_name`). Versions that HEAD holds already need neither. With where
    /// they went, the paths whose versions went nowhere, sorted: every path with no origin here, a
    /// version that could not be read, and a copy the put left out or refused. A file the turn
    /// removed or made something else, a link say, has no version to keep, nor one the space's
    /// folder holds as the turn left it.
    pub(super) async fn keep_turn_folder_versions(
        &self,
        folder: &Path,
        paths: &[String],
    ) -> (KeptAt, Vec<String>) {
        let Some(hold) = self.turn_folders() else {
            return (KeptAt::Nowhere, paths.to_vec());
        };
        // A folder the turn made where the file was holds no version of it, and named here it would
        // bring every file in it, one the lane filter kept off among them: a save sends its files by
        // themselves.
        let versions: Vec<String> = paths
            .iter()
            .filter(|path| !a_folder_is_at(folder, path))
            .cloned()
            .collect();
        if versions.is_empty() {
            return (KeptAt::Nowhere, Vec::new());
        }
        match hold.keep(folder.to_path_buf(), versions).await {
            Ok(Some(kept)) => return (KeptAt::Ref(kept.reference), Vec::new()),
            // Nothing to keep: HEAD holds them all already, or a person dismissed them before.
            Ok(None) => return (KeptAt::Nowhere, Vec::new()),
            Err(error) => warn!(
                %error,
                "a turn folder's versions could not go onto a recovery ref; they go beside the files"
            ),
        }
        let space_folder = self.config.project_workspace_dir(&self.config.project_id);
        let mut copies = Vec::new();
        let mut unkept = Vec::new();
        let mut locked = false;
        for path in paths {
            if !turn_folder::under_folders(folder, path) {
                continue;
            }
            let bytes = match file_bytes(&folder.join(path)) {
                Ok(Some(bytes)) => bytes,
                // The turn removed the file, or made it or a folder above it something else: no
                // version of it to keep.
                Ok(None) => continue,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    continue;
                }
                Err(_) => {
                    unkept.push(path.clone());
                    continue;
                }
            };
            // The space's folder holds that version already, as after a save whose end a stopped
            // process could not record.
            if file_bytes(&space_folder.join(path)).ok().flatten().as_ref() == Some(&bytes) {
                continue;
            }
            // Once the space's folder stayed locked, the other copies do not wait for it in turn.
            if locked {
                unkept.push(path.clone());
                continue;
            }
            // A put of its own, so a copy the put refuses leaves the others kept.
            let name = turn_folder::kept_copy_name(&space_folder, path);
            let expected = std::collections::BTreeMap::from([(name.clone(), None)]);
            match hold.put_unsaved(vec![(name, Some(bytes))], expected).await {
                Ok(put) if !put.put.is_empty() => copies.extend(put.put),
                Ok(_) => unkept.push(path.clone()),
                Err(error) => {
                    warn!(%error, "a turn folder's version could not be kept beside its file");
                    locked = matches!(error, origin_http_server::error::OriginError::Conflict(_));
                    unkept.push(path.clone());
                }
            }
        }
        unkept.sort();
        let kept_at = if copies.is_empty() {
            KeptAt::Nowhere
        } else {
            KeptAt::Copies(copies)
        };
        (kept_at, unkept)
    }

    /// The "Not saved: …" sentences of `paths`, the files of `folder` a save left as the space has
    /// them: those whose turn's versions are at `kept_at`, then those in `unkept`, and those the
    /// turn made a folder, of which there is no version ([`Self::keep_turn_folder_versions`]).
    fn kept_aside_sentences(
        folder: &Path,
        paths: &[String],
        kept_at: &KeptAt,
        unkept: &[String],
    ) -> Vec<String> {
        let (nowhere, kept): (Vec<String>, Vec<String>) = paths
            .iter()
            .cloned()
            .partition(|path| unkept.contains(path) || a_folder_is_at(folder, path));
        let mut sentences = Self::kept_sentences(&kept, kept_at);
        sentences.extend(Self::kept_sentences(&nowhere, &KeptAt::Nowhere));
        sentences
    }

    /// The "Not saved: …" sentence of the turn's versions of `paths` and where they are kept.
    fn kept_sentences(paths: &[String], kept_at: &KeptAt) -> Vec<String> {
        if paths.is_empty() {
            return Vec::new();
        }
        match kept_at {
            KeptAt::Copies(copies) => vec![format!(
                "Not saved: {} (Claude Code's version is beside it, as {})",
                paths.join(", "),
                copies.join(", ")
            )],
            KeptAt::Ref(reference) => save_report::SaveReport {
                recovery_ref: Some(reference.clone()),
                conflicted_paths: paths.iter().map(|path| redact_tokens(path)).collect(),
                ..save_report::SaveReport::default()
            }
            .not_saved_sentences(&[], None),
            KeptAt::Nowhere => save_report::SaveReport {
                conflicted_paths: paths.iter().map(|path| redact_tokens(path)).collect(),
                ..save_report::SaveReport::default()
            }
            .not_saved_sentences(&[], None),
        }
    }

    /// Puts what a turn of its own folder changed into the space's folder, unsaved, where a turn
    /// that ran there would have left it (11.23): when it failed, was stopped, saves nothing, or
    /// its save failed. The files a save sends go through the origin, each only while the space's
    /// folder still holds what the turn found there, and the turn's versions of those the space
    /// changed too are kept; the rest goes in as it is ([`turn_folder::bring_back`]). Once that is
    /// done the folder is too; otherwise it stays for the runtime's next start. Returned are the
    /// sentences that name the files whose versions were kept aside, since the space's folder holds
    /// its own there, and the note of what waits in the turn's folder.
    async fn put_turn_folder_changes(
        &self,
        turn_folder: &turn_folder::TurnFolder,
        started: &turn_folder::Started,
        space_folder: &Path,
        held_pages: &space_pages::HeldPages,
        job: &LeaseJob,
    ) -> (Vec<String>, Option<JobMessage>) {
        let mut kept_aside = Vec::new();
        let Some(hold) = self.turn_folders() else {
            warn!(job_id = %job.id, "a turn folder's changes have no origin to go to");
            return (kept_aside, None);
        };
        let Some(mut changes) = turn_folder.changes(started).await else {
            warn!(job_id = %job.id, "a turn folder's changes could not be read");
            return (kept_aside, None);
        };
        let held = leave_out_held(held_pages, &mut changes);
        // Claude Code's own files, and files that hold a Claude key, go in with the rest, as
        // they are (3.8).
        let reasons = kept_off_all(
            turn_folder.path(),
            changes
                .files
                .iter()
                .map(|file| file.workspace_path.clone())
                .collect(),
        )
        .await;
        let mut reasons = reasons.into_iter();
        let mut kept_off_paths = Vec::new();
        changes.files.retain(|file| match reasons.next().flatten() {
            Some(_) => {
                kept_off_paths.push(file.workspace_path.clone());
                false
            }
            None => true,
        });
        // So do files past what one `/apply` takes (11.23).
        let past_room = turn_folder::past_room(
            turn_folder.path(),
            &mut changes.files,
            started,
            turn_folder::ApplyLimits::of(&hold),
        );
        let (files, expected) =
            turn_folder::unsaved_changes(turn_folder.path(), &changes.files, &changes.found);
        let mut unkept = Vec::new();
        if !files.is_empty() {
            match hold.put_unsaved(files, expected).await {
                Ok(put) if !put.changed.is_empty() => {
                    let folder = turn_folder.path();
                    let (kept_at, left) =
                        self.keep_turn_folder_versions(folder, &put.changed).await;
                    kept_aside = Self::kept_aside_sentences(folder, &put.changed, &kept_at, &left);
                    unkept = left;
                }
                Ok(_) => {}
                Err(error) => {
                    warn!(job_id = %job.id, %error, "a turn folder's changes could not be put into the space's folder");
                    return (kept_aside, None);
                }
            }
        }
        let mut rest = rest_outside_held(changes.rest, &held, held_pages);
        rest.extend(turn_folder::rest_of_files(
            turn_folder.path(),
            &kept_off_paths,
            started,
        ));
        rest.extend(turn_folder::rest_past_room(
            turn_folder.path(),
            &past_room,
            started,
        ));
        let (_, waits) = turn_folder
            .bring_in_rest(started, space_folder, &rest, &unkept, hold.queue())
            .await;
        (kept_aside, rest_waits_step(waits))
    }

    /// The save of a turn of its own folder (11.23): what it changed merges into the space's
    /// folder (`workspace_commit::save_turn_folder`), the turn's versions of files the space
    /// changed too are kept, and the rest of its changes (Claude Code's own files, ignored files)
    /// goes into the space's folder as it is. A save that fails puts the changes into the space's
    /// folder unsaved, with a note, as a failed save of a turn there leaves them (3.8).
    async fn save_turn_folder(&self, turn: TurnFolderTurn<'_>) -> Result<TurnFolderSaving> {
        let mut saving = TurnFolderSaving::default();
        let Some(mut changes) = turn.turn_folder.changes(turn.started).await else {
            saving.status_steps.push(status_step(
                "Claude Code's changes weren't saved to the space: Instafy couldn't read what changed in this turn's folder. They stay in it until Instafy starts again on this computer.".to_string(),
                "claude_code_changes_not_saved",
                json!({ "reason": "status_unreadable" }),
            ));
            return Ok(saving);
        };
        // Git could not read how the folder ended: all of it goes in with the rest, unsaved, as a
        // turn that ran in the space's folder leaves it there.
        if changes.unread {
            saving.status_steps.push(changes_unreadable_step());
        }
        let held = leave_out_held(turn.held_pages, &mut changes);
        // Claude Code's own files, and files that hold a Claude key, never reach the save: they
        // go into the space's folder with the rest, and stay on this computer (3.8).
        let reasons = kept_off_all(
            turn.turn_folder.path(),
            changes
                .files
                .iter()
                .map(|file| file.workspace_path.clone())
                .collect(),
        )
        .await;
        let mut kept_off: Vec<(String, KeptOff)> = Vec::new();
        let mut reasons = reasons.into_iter();
        let mut files = std::mem::take(&mut changes.files);
        files.retain(|file| match reasons.next().flatten() {
            Some(reason) => {
                kept_off.push((file.workspace_path.clone(), reason));
                false
            }
            None => true,
        });
        if let Some(sentence) = kept_off_sentence(&kept_off) {
            saving.status_steps.push(status_step(
                turn.redactor.text(&sentence),
                "claude_code_not_saved",
                json!({
                    "paths": kept_off
                        .iter()
                        .map(|(path, _)| redact_tokens(path))
                        .collect::<Vec<_>>(),
                }),
            ));
        }
        // Files no save sends for their names go in with the rest too, and are named, as do files
        // past what one `/apply` takes.
        saving.status_steps.extend(not_saved_step(
            &changes.refused,
            NotSaved::NameRefused,
            turn.held_pages,
            turn.redactor,
        ));
        let limits = self
            .turn_folders()
            .map(|hold| turn_folder::ApplyLimits::of(&hold));
        let rest = rest_outside_held(changes.rest, &held, turn.held_pages);
        let rest = turn.rest_beside_the_save(&mut saving, &mut files, &kept_off, rest, limits);
        if !files.is_empty()
            && let Some(sender) = turn.progress_sender.as_ref()
        {
            let _ = sender.send(JobMessage {
                content: "Syncing workspace changes…".to_string(),
                message_type: Some("status".to_string()),
                metadata: Some(json!({
                    "kind": "workspace_commit",
                    "status": "started",
                    "activity": activity_labels::runtime_status_activity("workspace_commit"),
                })),
            });
        }
        let agent = turn_agent_handle(turn.job);
        let saved = workspace_commit::save_turn_folder(
            &self.config.controller_base_url,
            turn.workspace_token,
            turn.project_id,
            turn.registration.runtime_id,
            turn.job.id,
            turn.job.run_id,
            workspace_commit::TurnFolderSave {
                turn_folder: turn.turn_folder,
                space_folder: turn.space_folder,
                found: &changes.found,
                agent: &agent,
            },
            &files,
            turn.progress_sender.clone(),
            self.local_origin_sync(),
            &workspace_commit::version_title(turn.job),
        )
        .await;
        match saved {
            Ok(outcome) => {
                if let Some(result) = outcome.result.as_ref() {
                    saving.artifacts.push(origin_apply_artifact(result, None));
                    saving.saved = true;
                    saving.not_saved.extend(result.not_saved_sentences());
                    if let Some(sender) = turn.progress_sender.as_ref() {
                        let _ = sender.send(workspace_commit_progress_message(result));
                    }
                }
                // The versions nothing kept wait in the turn's folder, which stays for them.
                let mut unkept = Vec::new();
                if !outcome.kept.is_empty() {
                    saving.file_conflict = true;
                    let (kept_at, left) = self
                        .keep_turn_folder_versions(turn.turn_folder.path(), &outcome.kept)
                        .await;
                    saving.not_saved.extend(Self::kept_aside_sentences(
                        turn.turn_folder.path(),
                        &outcome.kept,
                        &kept_at,
                        &left,
                    ));
                    unkept = left;
                }
                if !outcome.merged.is_empty() {
                    saving.status_steps.push(status_step(
                        turn.redactor.text(&merged_sentence(&outcome.merged)),
                        "claude_code_merged",
                        json!({
                            "paths": outcome
                                .merged
                                .iter()
                                .map(|path| redact_tokens(path))
                                .collect::<Vec<_>>(),
                        }),
                    ));
                }
                // The rest of the turn's changes goes into the space's folder as it is; the files
                // the save sent are there already.
                let queue = queue_behind_origin(self.turn_folders());
                let (brought, waits) = turn
                    .turn_folder
                    .bring_in_rest(turn.started, turn.space_folder, &rest, &unkept, queue)
                    .await;
                if let Some(brought) = brought.as_ref() {
                    // The turn's versions of files no save took that the space changed too, beside
                    // them, are named as the other copies are.
                    let (paths, copies): (Vec<String>, Vec<String>) =
                        brought.kept_beside.iter().cloned().unzip();
                    saving
                        .not_saved
                        .extend(Self::kept_sentences(&paths, &KeptAt::Copies(copies)));
                    if let Some(sentence) = not_brought_back_sentence(&brought.changed_meanwhile) {
                        saving.status_steps.push(status_step(
                            turn.redactor.text(&sentence),
                            "claude_code_not_brought_back",
                            json!({ "count": brought.changed_meanwhile.len() }),
                        ));
                    }
                }
                saving.status_steps.extend(rest_waits_step(waits));
                files.retain(|file| outcome.saved.contains(&file.workspace_path));
                saving.files = files;
            }
            Err(error) => {
                // A Stop that came before the save was let in: the turn ends as a stopped one,
                // with its change kept in the space's folder.
                if stopped_turn::a_stop_refused_the_save(turn.cancel_signal).await {
                    self.put_turn_folder_changes(
                        turn.turn_folder,
                        turn.started,
                        turn.space_folder,
                        turn.held_pages,
                        turn.job,
                    )
                    .await;
                    return Err(error.context("job lease lost before its changes were saved"));
                }
                // The run went well, so its reply is delivered: the turn is not failed. Its
                // changes go into the space's folder unsaved, a note says so, and Details has
                // the error (D-C/D-V).
                let error = turn.redactor.text(&format!("{error:#}"));
                warn!(
                    job_id = %turn.job.id,
                    %error,
                    "a turn folder's changes couldn't be saved to the space; they go into its folder unsaved"
                );
                let (kept_aside, rest_waits) = self
                    .put_turn_folder_changes(
                        turn.turn_folder,
                        turn.started,
                        turn.space_folder,
                        turn.held_pages,
                        turn.job,
                    )
                    .await;
                saving.file_conflict = !kept_aside.is_empty();
                saving.not_saved.extend(kept_aside);
                saving.artifacts.push(json!({
                    "kind": "origin/apply-error",
                    "metadata": { "error": error },
                }));
                saving.status_steps.push(status_step(
                    CHANGES_NOT_SAVED.to_string(),
                    "claude_code_changes_not_saved",
                    json!({
                        "reason": "save_failed",
                        "paths": files
                            .iter()
                            .map(|file| redact_tokens(&file.workspace_path))
                            .collect::<Vec<_>>(),
                    }),
                ));
                saving.status_steps.extend(rest_waits);
            }
        }
        Ok(saving)
    }
}

/// `changes` without the files under another chat's page, which the turn put back in its folder
/// (3.8, step 2): the paths it left out, which go back nowhere.
fn leave_out_held(
    held_pages: &space_pages::HeldPages,
    changes: &mut turn_folder::TurnChanges,
) -> HashSet<String> {
    let before: HashSet<String> = changes
        .files
        .iter()
        .map(|file| file.workspace_path.clone())
        .collect();
    held_pages.leave_out_held(&mut changes.files);
    let after: HashSet<String> = changes
        .files
        .iter()
        .map(|file| file.workspace_path.clone())
        .collect();
    before.difference(&after).cloned().collect()
}

/// The rest of a turn's changes without what goes back nowhere: the paths [`leave_out_held`] left
/// out (`held`), and each change to a file of another chat's page, whatever the file's name (3.8,
/// step 2). Instafy's own `.bind` and `.git` folders are not a page's files
/// (`space_pages::HeldPages::holds`).
fn rest_outside_held(
    rest: Vec<turn_folder::RestChange>,
    held: &HashSet<String>,
    held_pages: &space_pages::HeldPages,
) -> Vec<turn_folder::RestChange> {
    rest.into_iter()
        .filter(|change| !held.contains(&change.path) && !held_pages.holds(&change.path))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_in(folder: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .current_dir(folder)
            .output()
            .expect("git");
        assert!(output.status.success(), "git {args:?}: {output:?}");
    }

    fn read(root: &Path, path: &str) -> Option<String> {
        std::fs::read_to_string(root.join(path)).ok()
    }

    /// A save names each file it leaves out for its name or past what one save takes: ten at
    /// most, then how many more, with a Claude key in a name replaced, in the note and in its
    /// paths alike.
    #[test]
    fn the_files_a_space_cannot_save_by_their_names_are_named() {
        let redactor = Redactor::new(Path::new("/nonexistent/space"), None);
        let no_pages = space_pages::HeldPages::default();
        let refused = NotSaved::NameRefused;
        assert!(not_saved_step(&[], refused, &no_pages, &redactor).is_none());

        let one = not_saved_step(
            &["reports/run-2026-12-10T09:30:00.json".to_string()],
            refused,
            &no_pages,
            &redactor,
        )
        .expect("a note");
        assert_eq!(
            one.content,
            "Not saved: reports/run-2026-12-10T09:30:00.json (a space can't save a file with that name)."
        );
        assert_eq!(
            one.metadata,
            Some(json!({
                "kind": "claude_code_not_saved",
                "presentation": { "placement": "reply_note" },
                "reason": "name_refused",
                "paths": ["reports/run-2026-12-10T09:30:00.json"],
            }))
        );

        let two = not_saved_step(
            &[
                "cache/sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV:1.json".to_string(),
                "notes:old.md".to_string(),
            ],
            refused,
            &no_pages,
            &redactor,
        )
        .expect("a note");
        assert_eq!(
            two.content,
            "Not saved: cache/[redacted]:1.json, notes:old.md (a space can't save files with those names)."
        );
        assert_eq!(
            two.metadata.expect("metadata")["paths"],
            json!(["cache/[redacted]:1.json", "notes:old.md"])
        );

        let many: Vec<String> = (1..=12)
            .map(|hour| format!("reports/run-{hour}:00.json"))
            .collect();
        let note = not_saved_step(&many, refused, &no_pages, &redactor).expect("a note");
        assert!(
            note.content
                .starts_with("Not saved: reports/run-1:00.json, reports/run-2:00.json, "),
            "{}",
            note.content
        );
        assert!(
            note.content.ends_with(
                ", reports/run-10:00.json and 2 more (a space can't save files with those names)."
            ),
            "{}",
            note.content
        );
        assert_eq!(
            note.metadata.expect("metadata")["paths"]
                .as_array()
                .map(Vec::len),
            Some(12)
        );

        let past =
            not_saved_step(&many[..1], NotSaved::PastRoom, &no_pages, &redactor).expect("a note");
        assert_eq!(
            past.content,
            "Not saved: reports/run-1:00.json (past what one save can take)."
        );
        assert_eq!(past.metadata.expect("metadata")["reason"], "over_limits");
        let past = not_saved_step(&many, NotSaved::PastRoom, &no_pages, &redactor).expect("a note");
        assert!(
            past.content
                .ends_with(", reports/run-10:00.json and 2 more (past what one save can take)."),
            "{}",
            past.content
        );
    }

    /// An origin of `processor`'s over `space`, its turn folders `processor`'s, whose `/apply`
    /// takes archives of `max_archive_bytes` at most.
    async fn origin_of(
        processor: &JobProcessor,
        space: &Path,
        max_archive_bytes: u64,
    ) -> origin_http_server::server::OriginHttpServer {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
        let port = listener.local_addr().expect("an address").port();
        drop(listener);
        let controller = reqwest::Url::parse("http://127.0.0.1:9/").expect("a url");
        let mut server = origin_http_server::server::OriginHttpServer::new(
            origin_http_server::config::ServerConfig {
                project_id: processor.config.project_id,
                origin_id: Uuid::new_v4(),
                workspace_root: space.to_path_buf(),
                git_remote_url: None,
                git_remote_base_url: None,
                git_branch: "main".into(),
                git_remote_name: "origin".into(),
                git_author_name: "Instafy Origin".into(),
                git_author_email: "origin@instafy.dev".into(),
                bind_host: "127.0.0.1".into(),
                bind_port: port,
                controller_base_url: controller.clone(),
                controller_internal_token: None,
                controller_token_source: None,
                jwks_url: controller.join("/.well-known/jwks.json").expect("a url"),
                skip_auth: true,
                enable_presence_heartbeat: false,
                presence_interval: std::time::Duration::from_secs(60),
                max_archive_bytes,
                staging_base: None,
                multi_tenant: false,
                hosted_checkout: false,
            },
        )
        .expect("an origin");
        server.start().await.expect("started");
        processor.set_turn_folders(server.turn_folders());
        server
    }

    /// A turn of its own folder over a repository of `found`, with the space's folder of
    /// `processor` holding the same files at the same times, as a clone keeps them; and text of
    /// `len` bytes that deflate shrinks to little more than half.
    async fn a_turn_folder_beside(
        processor: &JobProcessor,
        root: &Path,
        found: &[&str],
        len: usize,
    ) -> (
        PathBuf,
        PathBuf,
        turn_folder::TurnFolder,
        turn_folder::Started,
        String,
    ) {
        let space = processor
            .config
            .project_workspace_dir(&processor.config.project_id);
        let turn = root.join("turn");
        for folder in [&space, &turn] {
            std::fs::create_dir_all(folder).expect("a folder");
            for path in found {
                std::fs::write(folder.join(path), "found\n").expect("found");
            }
        }
        for path in found {
            let time = std::fs::metadata(turn.join(path))
                .and_then(|metadata| metadata.modified())
                .expect("a time");
            std::fs::File::options()
                .write(true)
                .open(space.join(path))
                .and_then(|file| file.set_modified(time))
                .expect("set");
        }
        git_in(&turn, &["init", "-q", "-b", "main"]);
        git_in(&turn, &["add", "-A"]);
        git_in(&turn, &["commit", "-q", "-m", "first"]);
        let folder = turn_folder::TurnFolder::at(&turn);
        let started = folder.begin().await.expect("began");
        let mut text = String::new();
        while text.len() < len {
            text.push_str(&Uuid::new_v4().to_string());
        }
        (space, turn, folder, started, text)
    }

    /// Waits for the turn folder at `turn` to be removed in the background, as one is once its
    /// changes reached the space's folder.
    fn removed(turn: &Path) -> bool {
        for _ in 0..100 {
            if !turn.exists() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    /// The save sends only what one `/apply` takes: a file past it leaves the save, a note names
    /// it, and it goes into the space's folder with the rest, unsaved, the turn's version beside
    /// the space's own where the space's folder changed it meanwhile. A file kept off the save
    /// (3.8) goes with the rest too, but never beside a file the space changed.
    #[tokio::test]
    async fn the_save_leaves_out_what_one_apply_cannot_take_and_brings_it_in_with_the_rest() {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        let found = ["big.md", "edited.md", "keys.md", "small.md"];
        let (space, turn, folder, started, text) =
            a_turn_folder_beside(&processor, root.path(), &found, 4000).await;
        for path in ["big.md", "edited.md", "keys.md"] {
            std::fs::write(turn.join(path), &text).expect("turn");
        }
        std::fs::write(turn.join("small.md"), "small\n").expect("turn");
        // Meanwhile the space's folder edits two of them.
        for path in ["edited.md", "keys.md"] {
            std::fs::write(space.join(path), "the space's\n").expect("space");
        }
        let mut server = origin_of(&processor, &space, 1024).await;
        let changes = folder.changes(&started).await.expect("changes");
        let mut files = changes.files;
        let kept_off = vec![("keys.md".to_string(), KeptOff::HoldsAToken)];
        files.retain(|file| file.workspace_path != "keys.md");
        let registration = super::super::tests::test_registration_with_proxy();
        let job = super::super::tests::test_lease_job(None, json!({}));
        let held_pages = space_pages::HeldPages::default();
        let redactor = Redactor::new(&turn, None);
        let saving_turn = TurnFolderTurn {
            registration: &registration,
            job: &job,
            project_id: processor.config.project_id,
            turn_folder: &folder,
            space_folder: &space,
            started: &started,
            workspace_token: "token",
            progress_sender: None,
            cancel_signal: None,
            held_pages: &held_pages,
            redactor: &redactor,
        };
        let mut saving = TurnFolderSaving::default();
        let limits = processor
            .turn_folders()
            .map(|hold| turn_folder::ApplyLimits::of(&hold));
        let rest = saving_turn.rest_beside_the_save(
            &mut saving,
            &mut files,
            &kept_off,
            changes.rest,
            limits,
        );
        server.stop().await.expect("stopped");
        let sent: Vec<&str> = files
            .iter()
            .map(|file| file.workspace_path.as_str())
            .collect();
        assert_eq!(sent, ["small.md"]);
        let [note] = saving.status_steps.as_slice() else {
            panic!("one note: {:?}", saving.status_steps);
        };
        assert_eq!(
            note.content,
            "Not saved: big.md, edited.md (past what one save can take)."
        );
        assert_eq!(
            note.metadata.as_ref().expect("metadata")["reason"],
            "over_limits"
        );
        let mut paths: Vec<&str> = rest.iter().map(|change| change.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["big.md", "edited.md", "keys.md"]);

        // As the save brings its rest in, once it sent small.md.
        let (brought, waits) = folder
            .bring_in_rest(&started, &space, &rest, &[], async {})
            .await;
        let brought = brought.expect("the space's folder was free");
        assert_eq!(brought.put, ["big.md"]);
        assert_eq!(
            brought.kept_beside,
            [(
                "edited.md".to_string(),
                "edited (Claude Code's version).md".to_string()
            )]
        );
        assert_eq!(brought.changed_meanwhile, ["keys.md"]);
        assert_eq!(waits, 0);
        assert_eq!(read(&space, "big.md").as_deref(), Some(text.as_str()));
        assert_eq!(read(&space, "edited.md").as_deref(), Some("the space's\n"));
        assert_eq!(
            read(&space, "edited (Claude Code's version).md").as_deref(),
            Some(text.as_str())
        );
        assert_eq!(read(&space, "keys.md").as_deref(), Some("the space's\n"));
        assert!(!space.join("keys (Claude Code's version).md").exists());
        drop(folder);
        assert!(removed(&turn));
    }

    /// The put of a turn that saves nothing sends only what one `/apply` takes, to an origin
    /// that would refuse all of it otherwise: a file past it goes into the space's folder with
    /// the rest, unsaved, and one the space's folder changed meanwhile keeps the space's edit,
    /// with the turn's version beside it. The turn's folder is then done.
    #[tokio::test]
    async fn the_put_of_a_turn_brings_in_what_one_apply_cannot_take_with_the_rest() {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        let found = ["big.md", "edited.md", "small.md"];
        let (space, turn, folder, started, text) =
            a_turn_folder_beside(&processor, root.path(), &found, 4000).await;
        for path in ["big.md", "edited.md"] {
            std::fs::write(turn.join(path), &text).expect("turn");
        }
        std::fs::write(turn.join("small.md"), "small\n").expect("turn");
        std::fs::write(space.join("edited.md"), "the space's\n").expect("space");
        let mut server = origin_of(&processor, &space, 1024).await;
        let job = super::super::tests::test_lease_job(None, json!({}));
        let (_, waits) = processor
            .put_turn_folder_changes(
                &folder,
                &started,
                &space,
                &space_pages::HeldPages::default(),
                &job,
            )
            .await;
        server.stop().await.expect("stopped");
        assert!(waits.is_none(), "{waits:?}");
        assert_eq!(read(&space, "small.md").as_deref(), Some("small\n"));
        assert_eq!(read(&space, "big.md").as_deref(), Some(text.as_str()));
        assert_eq!(read(&space, "edited.md").as_deref(), Some("the space's\n"));
        assert_eq!(
            read(&space, "edited (Claude Code's version).md").as_deref(),
            Some(text.as_str())
        );
        drop(folder);
        assert!(removed(&turn));
    }

    /// A save that fails names the files whose turn's versions are kept aside, as one that goes well
    /// does, since the space's folder changed them too: the note says that the turn's changes are
    /// there, and these are not.
    #[tokio::test]
    async fn a_save_that_fails_names_the_versions_it_keeps_aside() {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        // No controller answers there, so no save gets its lease.
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|listener| listener.local_addr())
            .expect("a port");
        let processor = JobProcessor::new(Arc::new(Config {
            controller_base_url: format!("http://{closed}/").parse().expect("a url"),
            ..processor.config.as_ref().clone()
        }));
        let found = ["both.md", "one.md"];
        let (space, turn, folder, started, _) =
            a_turn_folder_beside(&processor, root.path(), &found, 0).await;
        for path in found {
            std::fs::write(turn.join(path), "the turn's\n").expect("turn");
        }
        std::fs::write(space.join("both.md"), "the space's\n").expect("space");
        let mut server = origin_of(&processor, &space, 1024 * 1024).await;
        let saving = processor
            .save_turn_folder(TurnFolderTurn {
                registration: &super::super::tests::test_registration_with_proxy(),
                job: &super::super::tests::test_lease_job(None, json!({})),
                project_id: processor.config.project_id,
                turn_folder: &folder,
                space_folder: &space,
                started: &started,
                workspace_token: "token",
                progress_sender: None,
                cancel_signal: None,
                held_pages: &space_pages::HeldPages::default(),
                redactor: &Redactor::new(&turn, None),
            })
            .await
            .expect("a reply");
        server.stop().await.expect("stopped");
        let [note] = saving.status_steps.as_slice() else {
            panic!("one note: {:?}", saving.status_steps);
        };
        assert_eq!(note.content, CHANGES_NOT_SAVED);
        assert!(saving.file_conflict);
        assert_eq!(
            apply_files_artifact(&saving.files, saving.file_conflict)["metadata"]["fileConflict"],
            true,
        );
        assert!(
            apply_files_artifact(&[], false)["metadata"]
                .get("fileConflict")
                .is_none()
        );
        assert_eq!(
            saving.not_saved,
            [
                "Not saved: both.md (Claude Code's version is beside it, as both (Claude Code's version).md)"
            ]
        );
        for (path, left) in [
            ("both (Claude Code's version).md", "the turn's\n"),
            ("both.md", "the space's\n"),
            ("one.md", "the turn's\n"),
        ] {
            assert_eq!(read(&space, path).as_deref(), Some(left), "{path}");
        }
        drop(folder);
        assert!(removed(&turn));
    }

    /// The note of a put, and of a save, counts a version that nothing kept, which waits in the
    /// turn's folder as the rest does: here one under a folder the space made a link, in a space
    /// without history.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_note_of_a_turn_counts_a_version_nothing_kept() {
        // A controller that grants the save its lease and its token.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port");
        let controller = format!("http://{}/", listener.local_addr().expect("an address"));
        let granted = json!({
            "leaseId": Uuid::new_v4(),
            "originId": Uuid::new_v4(),
            "endpoint": controller,
            "mode": "hosted",
            "token": "token",
        });
        let app = axum::Router::new().fallback(move || async move { axum::Json(granted) });
        let serving = tokio::spawn(async move { axum::serve(listener, app).await });
        for saves in [false, true] {
            let root = tempfile::tempdir().expect("root");
            let processor = super::super::tests::test_job_processor(root.path());
            let processor = JobProcessor::new(Arc::new(Config {
                controller_base_url: controller.parse().expect("a url"),
                ..processor.config.as_ref().clone()
            }));
            let space = processor
                .config
                .project_workspace_dir(&processor.config.project_id);
            for folder in [&space, &root.path().join("turn")] {
                std::fs::create_dir_all(folder.join("lib")).expect("a folder");
            }
            let (space, turn, folder, started, _) =
                a_turn_folder_beside(&processor, root.path(), &["lib/notes.md"], 0).await;
            std::fs::write(turn.join("lib/notes.md"), "the turn's\n").expect("turn");
            let elsewhere = root.path().join("elsewhere");
            std::fs::rename(space.join("lib"), &elsewhere).expect("space");
            std::os::unix::fs::symlink(&elsewhere, space.join("lib")).expect("a link");
            let mut server = origin_of(&processor, &space, 1024 * 1024).await;
            let job = super::super::tests::test_lease_job(None, json!({}));
            let held_pages = space_pages::HeldPages::default();
            let notes = if saves {
                let saving = processor
                    .save_turn_folder(TurnFolderTurn {
                        registration: &super::super::tests::test_registration_with_proxy(),
                        job: &job,
                        project_id: processor.config.project_id,
                        turn_folder: &folder,
                        space_folder: &space,
                        started: &started,
                        workspace_token: "token",
                        progress_sender: None,
                        cancel_signal: None,
                        held_pages: &held_pages,
                        redactor: &Redactor::new(&turn, None),
                    })
                    .await
                    .expect("a save");
                assert!(saving.artifacts.is_empty(), "{:?}", saving.artifacts);
                assert!(saving.file_conflict);
                saving.status_steps
            } else {
                let (_, waits) = processor
                    .put_turn_folder_changes(&folder, &started, &space, &held_pages, &job)
                    .await;
                Vec::from_iter(waits)
            };
            server.stop().await.expect("stopped");
            let [note] = notes.as_slice() else {
                panic!("one note, saves: {saves}: {notes:?}");
            };
            assert_eq!(note.content, REST_WAITS, "saves: {saves}");
            let metadata = note.metadata.as_ref().expect("metadata");
            assert_eq!(metadata["count"], json!(1), "saves: {saves}");
            drop(folder);
            assert_eq!(
                read(&turn, "lib/notes.md").as_deref(),
                Some("the turn's\n"),
                "saves: {saves}"
            );
        }
        serving.abort();
    }

    /// A change to a file of another chat's page goes back nowhere, whatever the file's name: a
    /// file there whose name `/apply` refuses, which goes with the rest, changed by a command that
    /// pointed at no page, stays as it was in the space's folder, and no note names it. The same
    /// change under a page this chat made goes in, and the note names it.
    #[tokio::test]
    async fn a_change_to_a_file_of_another_chats_page_goes_back_nowhere_whatever_its_name() {
        let turn = tempfile::tempdir().expect("turn");
        let space = tempfile::tempdir().expect("space");
        let this_chat = Uuid::new_v4();
        let theirs = "sites/trip/data/2026-12-10T09:00.json";
        let ours = "sites/mine/data/2026-12-10T09:00.json";
        let record = json!({ "version": 1, "pages": [
            {
                "folder": "sites/trip",
                "title": "Trip",
                "server": ["instafy", "bind", "serve"],
                "conversationId": Uuid::new_v4().to_string(),
            },
            {
                "folder": "sites/mine",
                "title": "Mine",
                "server": ["instafy", "bind", "serve"],
                "conversationId": this_chat.to_string(),
            },
        ] })
        .to_string();
        let files = [
            (theirs, "{\"day\": 1}\n"),
            (ours, "{\"day\": 1}\n"),
            (".instafy/pages/.gitignore", "*\n"),
            (".instafy/pages/pages.json", record.as_str()),
        ];
        for root in [turn.path(), space.path()] {
            for (path, content) in files {
                let target = root.join(path);
                std::fs::create_dir_all(target.parent().expect("parent")).expect("dir");
                std::fs::write(&target, content).expect("write");
            }
        }
        // The space's folder holds what the turn found, with the times a clone keeps.
        for path in [theirs, ours] {
            let time = std::fs::metadata(turn.path().join(path))
                .and_then(|metadata| metadata.modified())
                .expect("a time");
            std::fs::File::options()
                .write(true)
                .open(space.path().join(path))
                .and_then(|file| file.set_modified(time))
                .expect("set");
        }
        git_in(turn.path(), &["init", "-q", "-b", "main"]);
        git_in(turn.path(), &["add", "-A"]);
        git_in(turn.path(), &["commit", "-q", "-m", "first"]);

        let status = collect_git_status_porcelain(turn.path())
            .await
            .expect("a status");
        let mut held_pages = space_pages::HeldPages::of_turn(
            turn.path(),
            Some(&this_chat),
            &space_pages::installed_page_commands(),
            Some(&status),
        );
        let folder = turn_folder::TurnFolder::at(turn.path());
        let started = folder.begin().await.expect("began");
        // A command at the folder's top rewrote both files; no step of the turn reached a page.
        for path in [theirs, ours] {
            std::fs::write(turn.path().join(path), "{\"day\": 2}\n").expect("turn");
        }
        held_pages
            .put_back(
                turn.path(),
                Some(&status),
                space_pages::TurnSteps::of_events(turn.path(), &[]),
            )
            .await;
        assert_eq!(
            read(turn.path(), theirs).as_deref(),
            Some("{\"day\": 2}\n"),
            "no step reached the page, so its change stays in the turn's folder"
        );

        let mut changes = folder.changes(&started).await.expect("changes");
        assert_eq!(changes.refused, [ours, theirs]);
        let held = leave_out_held(&held_pages, &mut changes);
        assert!(
            changes.rest.iter().any(|change| change.path == theirs),
            "a name /apply refuses goes with the rest"
        );
        let rest = rest_outside_held(changes.rest, &held, &held_pages);
        let brought = folder
            .bring_in_rest(&started, space.path(), &rest, &[], async {})
            .await
            .0
            .expect("brought in");
        assert_eq!(brought.put, [ours]);
        assert_eq!(
            read(space.path(), theirs).as_deref(),
            Some("{\"day\": 1}\n")
        );
        assert_eq!(read(space.path(), ours).as_deref(), Some("{\"day\": 2}\n"));
        let note = not_saved_step(
            &changes.refused,
            NotSaved::NameRefused,
            &held_pages,
            &Redactor::new(turn.path(), None),
        )
        .expect("a note");
        assert_eq!(
            note.content,
            format!("Not saved: {ours} (a space can't save a file with that name).")
        );
    }

    /// An origin that keeps no history makes no recovery ref, whether it has no repository or an
    /// empty one, so the turn's versions go beside the files as copies, unsaved, a copy of
    /// `.env.example` with the words first, and a long name's cut to the 255 bytes a name takes.
    /// What is not kept is exactly what landed nowhere: a copy the put leaves out, here a secret's,
    /// one it refuses, here for its name, which keeps no other from going in, and a version that
    /// cannot be read. A file the turn removed or made a folder or a link, one under a link, and
    /// one the space's folder holds as the turn left it have no version to keep, and no link is
    /// followed.
    async fn versions_go_beside_the_files(empty_history: bool) {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        let space = processor
            .config
            .project_workspace_dir(&processor.config.project_id);
        let turn = root.path().join("turn");
        for folder in [&space, &turn] {
            std::fs::create_dir_all(folder).expect("a folder");
            std::fs::write(folder.join("same.md"), "the same\n").expect("same");
        }
        if empty_history {
            std::fs::create_dir_all(space.join(".instafy")).expect("a folder");
            git_in(&space.join(".instafy"), &["init", "-q", "--bare", ".git"]);
        }
        let long = format!("{}.md", "n".repeat(240));
        for name in ["notes.md", "odd:name.md", long.as_str()] {
            std::fs::write(space.join(name), "the space's\n").expect("space");
            std::fs::write(turn.join(name), "the turn's\n").expect("turn");
        }
        std::fs::write(space.join(".env.example"), "A=\n").expect("space");
        std::fs::write(turn.join(".env.example"), "A=\nB=\n").expect("turn");
        std::fs::write(turn.join(".env"), "A=2\n").expect("turn");
        std::fs::create_dir_all(turn.join("docs")).expect("turn");
        let outside = root.path().join("outside.md");
        std::fs::write(&outside, "elsewhere\n").expect("outside");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, turn.join("linked.md")).expect("a link");
            std::os::unix::fs::symlink(root.path(), turn.join("under")).expect("a link");
        }
        std::fs::write(turn.join("locked.md"), "x\n").expect("turn");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                turn.join("locked.md"),
                std::fs::Permissions::from_mode(0o000),
            )
            .expect("mode");
        }
        // Where permissions do not bind (root), the version is read and kept like any other.
        let locked = std::fs::read(turn.join("locked.md")).is_err();
        let mut server = origin_of(&processor, &space, 1024 * 1024).await;
        let paths = [
            "odd:name.md",
            "notes.md",
            long.as_str(),
            ".env",
            ".env.example",
            "same.md",
            "linked.md",
            "under/outside.md",
            "removed.md",
            "docs",
            "locked.md",
        ]
        .map(str::to_string);
        let (kept_at, unkept) = processor.keep_turn_folder_versions(&turn, &paths).await;
        server.stop().await.expect("stopped");
        let copy = "notes (Claude Code's version).md";
        let long_copy = format!("{} (Claude Code's version).md", "n".repeat(228));
        assert_eq!(long_copy.len(), 255);
        let example = "Claude Code's version of .env.example";
        let KeptAt::Copies(mut put) = kept_at else {
            panic!("the versions went beside the files");
        };
        put.sort();
        let locked_copy = "locked (Claude Code's version).md";
        if locked {
            assert_eq!(put, [example, long_copy.as_str(), copy]);
            assert_eq!(unkept, [".env", "locked.md", "odd:name.md"]);
        } else {
            assert_eq!(put, [example, locked_copy, long_copy.as_str(), copy]);
            assert_eq!(unkept, [".env", "odd:name.md"]);
        }
        for copy in [copy, long_copy.as_str()] {
            assert_eq!(read(&space, copy).as_deref(), Some("the turn's\n"));
        }
        assert_eq!(read(&space, example).as_deref(), Some("A=\nB=\n"));
        assert_eq!(read(&space, "notes.md").as_deref(), Some("the space's\n"));
        assert!(!space.join("same (Claude Code's version).md").exists());
        assert!(!space.join("linked (Claude Code's version).md").exists());
        assert!(!space.join("under").exists());
    }

    #[tokio::test]
    async fn versions_no_repository_keeps_go_beside_the_files_and_only_what_landed_nowhere_is_unkept()
     {
        versions_go_beside_the_files(false).await;
    }

    #[tokio::test]
    async fn versions_an_empty_history_keeps_go_beside_the_files_and_only_what_landed_nowhere_is_unkept()
     {
        versions_go_beside_the_files(true).await;
    }

    /// A folder the turn made where a file was holds no version of that file, and a recovery ref
    /// named by it would hold every file in it, one a save keeps off for a Claude key among them.
    #[tokio::test]
    async fn a_folder_the_turn_made_of_a_file_puts_none_of_its_files_onto_a_ref() {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        let (space, turn, _folder, _started, _) =
            a_turn_folder_beside(&processor, root.path(), &["config"], 0).await;
        std::fs::create_dir_all(space.join(".instafy")).expect("a folder");
        let saved = turn.to_str().expect("utf8");
        git_in(&space, &["clone", "-q", "--bare", saved, ".instafy/.git"]);
        std::fs::write(space.join("config"), "the space's\n").expect("space");
        std::fs::remove_file(turn.join("config")).expect("turn");
        std::fs::create_dir(turn.join("config")).expect("turn");
        std::fs::write(
            turn.join("config/anthropic.json"),
            "{\"key\":\"sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV\"}\n",
        )
        .expect("turn");
        let mut server = origin_of(&processor, &space, 1024 * 1024).await;
        let (kept, unkept) = processor
            .keep_turn_folder_versions(&turn, &["config".to_string()])
            .await;
        server.stop().await.expect("stopped");
        assert!(matches!(kept, KeptAt::Nowhere));
        assert!(unkept.is_empty(), "{unkept:?}");
    }

    /// A turn's version that is the space's last saved one, as of a file the turn took back to it,
    /// is kept already: it gets no copy beside the file, and the turn's folder does not wait for
    /// it. Any other version goes onto a recovery ref of that history.
    #[tokio::test]
    async fn a_version_the_space_saved_last_gets_no_copy() {
        let root = tempfile::tempdir().expect("root");
        let processor = super::super::tests::test_job_processor(root.path());
        let (space, turn, _folder, _started, _) =
            a_turn_folder_beside(&processor, root.path(), &["notes.md"], 0).await;
        std::fs::create_dir_all(space.join(".instafy")).expect("a folder");
        let saved = turn.to_str().expect("utf8");
        git_in(&space, &["clone", "-q", "--bare", saved, ".instafy/.git"]);
        std::fs::write(space.join("notes.md"), "the space's\n").expect("space");
        let mut server = origin_of(&processor, &space, 1024 * 1024).await;
        let paths = ["notes.md".to_string()];
        let as_saved = processor.keep_turn_folder_versions(&turn, &paths).await;
        std::fs::write(turn.join("notes.md"), "the turn's\n").expect("turn");
        let edited = processor.keep_turn_folder_versions(&turn, &paths).await;
        server.stop().await.expect("stopped");
        assert!(matches!(as_saved.0, KeptAt::Nowhere));
        assert!(as_saved.1.is_empty(), "{:?}", as_saved.1);
        assert!(matches!(edited.0, KeptAt::Ref(_)));
        assert!(edited.1.is_empty(), "{:?}", edited.1);
        assert!(!space.join("notes (Claude Code's version).md").exists());
    }

    /// A path the turn made a folder has no version on the recovery ref, so a save names it by
    /// itself, as it names one whose version nothing kept.
    #[test]
    fn a_folder_the_turn_made_of_a_file_is_not_said_to_be_on_the_ref() {
        let folder = tempfile::tempdir().expect("folder");
        std::fs::create_dir(folder.path().join("config")).expect("a folder");
        for path in ["a.md", "b.md"] {
            std::fs::write(folder.path().join(path), "the turn's\n").expect("a file");
        }
        let paths = ["a.md", "b.md", "config"].map(str::to_string);
        let kept_at = KeptAt::Ref("refs/instafy/local-recovery/one".to_string());
        let sentences = JobProcessor::kept_aside_sentences(
            folder.path(),
            &paths,
            &kept_at,
            &["b.md".to_string()],
        );
        assert_eq!(sentences.len(), 2, "{sentences:?}");
        assert!(
            sentences[0].contains("a.md")
                && sentences[0].contains("refs/instafy/local-recovery/one"),
            "{sentences:?}"
        );
        assert!(
            !sentences[0].contains("config") && !sentences[0].contains("b.md"),
            "{sentences:?}"
        );
        assert!(
            sentences[1].contains("b.md, config") && !sentences[1].contains("refs/"),
            "{sentences:?}"
        );
    }

    /// A turn's other changes that wait in its folder get a note, the same one whether the
    /// space's folder stayed busy or could not take a copy; none when nothing waits.
    #[test]
    fn a_rest_that_waits_is_noted_with_how_much_waits() {
        assert!(rest_waits_step(0).is_none());
        let note = rest_waits_step(2).expect("a note");
        assert_eq!(note.content, REST_WAITS);
        assert_eq!(note.metadata.expect("metadata")["count"], json!(2));
    }
}
