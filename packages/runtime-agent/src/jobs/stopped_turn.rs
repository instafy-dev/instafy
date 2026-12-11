//! A turn the person stops keeps what it changed before it learned of the
//! stop, and its chat says so.
//!
//! A Stop cancels the job on the controller at once. The turn learns of it at
//! its next heartbeat, a second later at most, or when the controller refuses
//! one of its reports, and a step the model sent before then has run: an edit
//! is in the folder, and the job's own save at its end keeps it
//! (`rolling_saves`). A turn that lost its lease sends no completion, so
//! nothing recorded the edit: no row in Details, no Undo, and the card kept its
//! picture of the page as it was.
//!
//! So a turn that saves to the workspace records how its folder began
//! ([`TurnStart`]), and when it loses its lease, the paths whose `git status`
//! changed since go with its error ([`StoppedTurnChanges`]). The executor that
//! ran the turn then sends the controller one end report of them
//! ([`JobProcessor::report_stopped_turn`]). A Stop can also reach a job after
//! its model is done, while its changes are saved: the controller then refuses
//! the job's completion, and the job loop sends the same report of the files
//! the finished turn's reply would have listed, with its save
//! ([`StoppedTurnChanges::of_finished_turn`]). A Stop that reaches the
//! controller once the model is done but before the save is let in refuses
//! that save: the turn then ends as one that lost its lease, with its change
//! kept and never saved ([`a_stop_refused_the_save`]).
//!
//! The report is the turn's step that names the edit, as a finished turn's
//! step does, and the files, as a finished turn's reply lists them. The step
//! names the files by their place in the turn's folder, as the turn's own edit
//! steps do, so the controller can tell which of them the chat already shows.
//! The controller takes the report only from the runtime that held the job,
//! once, for a job it cancelled moments before, and only to record it: the
//! job stays cancelled and its charge stays as the Stop left it. The turn's
//! line then names the edit, with Review changes and Undo. A turn whose save
//! ran before the Stop reached it sent its sites' reload after that save, as
//! every saved change does; for one that never saved, every view open on a
//! site it changed loads it again now, as after an Undo, and the site's
//! preview is pictured again.
//!
//! A job whose lease was lost to a stop of this runtime is back in the queue,
//! not cancelled: the controller turns its report down, and the job's next
//! lease takes the work up as before (`turn_baseline`).
//!
//! Such a turn's report also says what the turn left in each file
//! ([`FolderUndo`]): Undo under its files puts them back as the saved version
//! has them, with no turn, but only while each still holds what the turn left
//! (`/git/revert` with `expected`, on this machine's own origin) and only
//! for files the turn found as saved; otherwise it would also take back work
//! that is not the turn's.
//! The chat's next turn puts such a change back itself before it changes
//! anything, by the same rule, so its save holds only its own change
//! (`stopped_change`).
//!
//! A local-engine turn's report (docs/Local-Engine-Turns.md 3.6, step 5)
//! leaves out what its saves leave out (`claude_code::saves`: `.claude/`,
//! `CLAUDE.local.md`, the root `.mcp.json`, files that hold a Claude key),
//! names its files by their folder-relative paths, as the lane's own steps
//! do, and says `claude-code` made them. One that the runtime's shutdown
//! ended reports nothing ([`ShutdownReportsNothing`]).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Result;
use parking_lot::Mutex;
use serde_json::{Value as JsonValue, json};
use tracing::info;

use super::preview_pictures::{changed_paths, reload_and_picture_changed_sites};
use super::{CodexFileDescriptor, GitStatusEntry, JobExecution, JobMessage, JobProcessor};
use crate::controller::{ControllerClient, LeaseJob, MAX_AGENT_METADATA_ARRAY_ITEMS, Registration};
use crate::job_cancel::JobCancelSignal;

/// The step's id in its turn: one per stopped turn.
const STOPPED_TURN_STEP_ID: &str = "stopped-turn-files";

/// How long a turn whose save failed waits to learn whether a Stop refused
/// it: the job's heartbeat asks the controller every second.
const STOP_NOTICE: Duration = Duration::from_secs(2);

/// Whether a Stop refused the save of a turn whose model was done. The
/// controller lets no save in for a job it stopped, so a Stop that reached it
/// before the save's lease (or the origin's token) was granted fails the
/// save, and the job's heartbeat sets `cancel` within about a second. Such a
/// turn ends as one that lost its lease: its report records the change it
/// kept, never saved, and sends that change's one reload. Any other failed
/// save fails the turn, as before.
pub(super) async fn a_stop_refused_the_save(cancel: Option<&JobCancelSignal>) -> bool {
    let Some(cancel) = cancel else {
        return false;
    };
    tokio::time::timeout(STOP_NOTICE, cancel.cancelled())
        .await
        .is_ok()
}

/// How a turn's folder began, for what the turn changed should it lose its
/// lease. Set once the turn has taken the folder's `git status`.
#[derive(Default)]
pub(super) struct TurnStart {
    began: Mutex<Option<RecordedStart>>,
    /// The space's folder to a Claude Code turn that runs in it alone
    /// (docs/Local-Engine-Turns.md 11.23). It goes with this, once the report
    /// has read the folder: a turn that waits for it writes its pages there as
    /// soon as it is free, and the report would name them as this turn's.
    space_folder: Mutex<Option<tokio::sync::OwnedRwLockWriteGuard<()>>>,
}

struct RecordedStart {
    workspace_dir: PathBuf,
    status: HashMap<String, GitStatusEntry>,
    /// A local-engine turn's: its report goes through the lane filter.
    local_engine: bool,
    /// A turn that worked in a folder of its own (docs/Local-Engine-Turns.md
    /// 11.23): the space's folder, which the report names and into which the
    /// turn put its changes, and the turn folder, which `workspace_dir` is and
    /// which stays until this record goes.
    turn_folder: Option<(PathBuf, super::turn_folder::TurnFolder)>,
}

/// The error of a local-engine turn that the runtime's shutdown ended: it
/// reads as a lost lease, so the job loop sends no completion, and nothing
/// reports what the turn changed (docs/Local-Engine-Turns.md 3.6, "Shutdown").
#[derive(Debug)]
pub(super) struct ShutdownReportsNothing;

impl std::fmt::Display for ShutdownReportsNothing {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("job lease lost: the runtime is shutting down")
    }
}

impl std::error::Error for ShutdownReportsNothing {}

impl TurnStart {
    /// Keeps the space's folder for the turn until this goes.
    pub(super) fn keep_the_space_folder(&self, alone: tokio::sync::OwnedRwLockWriteGuard<()>) {
        *self.space_folder.lock() = Some(alone);
    }

    pub(super) fn record(&self, workspace_dir: &Path, status: &HashMap<String, GitStatusEntry>) {
        self.record_turn(workspace_dir, status, false);
    }

    /// [`Self::record`] for a local-engine turn.
    pub(super) fn record_local_engine_turn(
        &self,
        workspace_dir: &Path,
        status: &HashMap<String, GitStatusEntry>,
    ) {
        self.record_turn(workspace_dir, status, true);
    }

    /// [`Self::record_local_engine_turn`] for a turn that works in `turn_folder`, a folder of
    /// its own (11.23). A stop's report reads what the turn changed there and names
    /// `space_folder`, into which the turn put those changes before it stopped. The turn folder
    /// is removed once the report is read, or once this record goes.
    pub(super) fn record_local_engine_turn_in(
        &self,
        turn_folder: super::turn_folder::TurnFolder,
        status: &HashMap<String, GitStatusEntry>,
        space_folder: &Path,
    ) {
        *self.began.lock() = Some(RecordedStart {
            workspace_dir: turn_folder.path().to_path_buf(),
            status: status.clone(),
            local_engine: true,
            turn_folder: Some((space_folder.to_path_buf(), turn_folder)),
        });
    }

    fn record_turn(
        &self,
        workspace_dir: &Path,
        status: &HashMap<String, GitStatusEntry>,
        local_engine: bool,
    ) {
        *self.began.lock() = Some(RecordedStart {
            workspace_dir: workspace_dir.to_path_buf(),
            status: status.clone(),
            local_engine,
            turn_folder: None,
        });
    }

    /// `result`, with what the turn changed in its folder on the error when
    /// it lost its lease and changed something.
    pub(super) async fn attach_to_lost_lease(
        &self,
        result: Result<JobExecution>,
    ) -> Result<JobExecution> {
        let error = match result {
            Err(error) if crate::agent_executor::is_lease_lost(&error) => error,
            other => return other,
        };
        if error.downcast_ref::<ShutdownReportsNothing>().is_some() {
            return Err(error);
        }
        let Some(start) = self.began.lock().take() else {
            return Err(error);
        };
        let RecordedStart {
            workspace_dir,
            status: before,
            local_engine,
            turn_folder,
        } = start;
        let Some(after) = super::collect_git_status_porcelain(&workspace_dir).await else {
            return Err(error);
        };
        let mut files =
            super::status_delta_files_for_checkpoint(&workspace_dir, &before, &after, &[]);
        if local_engine {
            let paths = files
                .iter()
                .map(|file| file.workspace_path.clone())
                .collect();
            let kept = crate::claude_code::saves::kept_off_all(&workspace_dir, paths).await;
            let mut kept = kept.into_iter();
            files.retain(|_| kept.next().flatten().is_none());
        }
        if files.is_empty() {
            return Err(error);
        }
        let undo = FolderUndo::read(&workspace_dir, &files, &before).await;
        // A turn folder's changes are in the space's folder now, which the report names.
        let workspace_dir = match turn_folder {
            Some((space_folder, _turn_folder)) => space_folder,
            None => workspace_dir,
        };
        Err(error.context(StoppedTurnChanges {
            workspace_dir,
            files,
            save: None,
            undo,
            local_engine,
        }))
    }
}

/// What a stopped turn left in each file it changed, read as it stopped:
/// the file's blob id, or `None` when it left nothing there. And which of
/// those files the folder already held changed when the turn began (the
/// person's own edits, an earlier turn's unsaved work): putting one of them
/// back as saved would take that back too.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FolderUndo {
    left_as: BTreeMap<String, Option<String>>,
    changed_before: HashSet<String>,
}

impl FolderUndo {
    /// Reads `files` in `workspace_dir`, which began the turn as `before`
    /// says. A file no blob id stands for (a folder, a link) has no entry,
    /// and Undo leaves the card's files to the agent.
    async fn read(
        workspace_dir: &Path,
        files: &[CodexFileDescriptor],
        before: &HashMap<String, GitStatusEntry>,
    ) -> Option<Self> {
        let workspace_dir = workspace_dir.to_path_buf();
        let paths: Vec<String> = files
            .iter()
            .map(|file| file.workspace_path.clone())
            .collect();
        let changed_before = paths
            .iter()
            .filter(|path| before.contains_key(*path))
            .cloned()
            .collect();
        let left_as = tokio::task::spawn_blocking(move || {
            let workspace =
                origin_http_server::workspace_fs::WorkspaceDir::open(&workspace_dir).ok()?;
            Some(
                paths
                    .into_iter()
                    .filter_map(|path| {
                        origin_http_server::workspace_git::workspace_path_blob(&workspace, &path)
                            .ok()
                            .map(|blob| (path, blob))
                    })
                    .collect::<BTreeMap<_, _>>(),
            )
        })
        .await
        .ok()
        .flatten()?;
        Some(Self {
            left_as,
            changed_before,
        })
    }

    /// The report's `undo`, for the files it lists and the runtime that ran
    /// the turn, whose origin serves the folder.
    fn to_json(&self, listed: &[CodexFileDescriptor], runtime_id: &uuid::Uuid) -> JsonValue {
        let mut left_as = serde_json::Map::new();
        let mut changed_before = Vec::new();
        for file in listed {
            let path = &file.workspace_path;
            if let Some(blob) = self.left_as.get(path) {
                left_as.insert(path.clone(), json!(blob));
            }
            if self.changed_before.contains(path) {
                changed_before.push(path.clone());
            }
        }
        json!({
            "runtimeId": runtime_id.to_string(),
            "leftAs": left_as,
            "changedBefore": changed_before,
        })
    }
}

/// What a stopped turn changed in its folder: the paths whose `git status`
/// changed during a turn that lost its lease, as its checkpoint would have
/// saved them, or the files a finished turn's reply lists when the Stop
/// reached it after its model was done.
#[derive(Debug)]
pub(crate) struct StoppedTurnChanges {
    workspace_dir: PathBuf,
    files: Vec<CodexFileDescriptor>,
    /// The turn's own save, as its reply carries it (`origin/apply`), when it
    /// ran before the Stop reached the turn. A turn that lost its lease never
    /// saved: its changes are unsaved work in the folder.
    save: Option<JsonValue>,
    /// What the turn left in its files, for Undo with no turn: known for a
    /// turn that lost its lease, whose start the folder's record holds.
    undo: Option<FolderUndo>,
    /// A local-engine turn's: its files are named by their folder-relative
    /// paths, and `claude-code` made them.
    local_engine: bool,
}

impl std::fmt::Display for StoppedTurnChanges {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "the turn changed {} file(s) before it stopped",
            self.files.len()
        )
    }
}

impl StoppedTurnChanges {
    /// What a turn that lost its lease changed, when it changed anything.
    pub(crate) fn of_lost_lease(error: &anyhow::Error) -> Option<&Self> {
        error.downcast_ref::<Self>()
    }

    /// What a turn whose model was done changed, from the execution its
    /// completion carried: the files its reply lists (not the ones it only
    /// read), and its save. None when it changed nothing.
    pub(crate) fn of_finished_turn(
        workspace_dir: PathBuf,
        execution: &JobExecution,
    ) -> Option<Self> {
        let of_kind = |kind: &str| {
            execution
                .artifacts
                .iter()
                .rev()
                .find(|artifact| artifact.get("kind").and_then(JsonValue::as_str) == Some(kind))
        };
        let files: Vec<CodexFileDescriptor> = of_kind("apply/files")?
            .get("files")
            .and_then(JsonValue::as_array)?
            .iter()
            .filter_map(super::parse_file_descriptor)
            .filter(|file| !file.is_read_reference())
            .filter_map(|mut file| {
                let relative = super::sanitize_relative_workspace_path(&file.workspace_path)?;
                let relative = relative.to_string_lossy().replace('\\', "/");
                if relative.is_empty() {
                    return None;
                }
                file.path = relative.clone();
                file.workspace_path = relative;
                Some(file)
            })
            .collect();
        if files.is_empty() {
            return None;
        }
        Some(Self {
            workspace_dir,
            files,
            save: of_kind("origin/apply").cloned(),
            undo: None,
            local_engine: execution.provider == crate::claude_code::events::PROVIDER,
        })
    }

    /// The files the report names, at most as many as a report carries.
    fn listed(&self) -> &[CodexFileDescriptor] {
        &self.files[..self.files.len().min(MAX_AGENT_METADATA_ARRAY_ITEMS)]
    }

    /// The end report: the step that names the edit, as a finished turn
    /// streams it, and the `apply/files` artifact a finished turn's reply
    /// carries, with the turn's save when it ran one. The step names each
    /// file by its place in the turn's folder, as the turn's own edit steps
    /// do: the controller leaves out of it what those already showed.
    fn report(&self, runtime_id: &uuid::Uuid) -> (JobMessage, Vec<JsonValue>) {
        let files = self.listed();
        // A local-engine turn's steps name files relative to its folder, with
        // any `sk-ant-` token replaced (docs/Local-Engine-Turns.md 3.6, 3.7).
        let paths: Vec<String> = files
            .iter()
            .map(|file| {
                if self.local_engine {
                    crate::claude_code::events::redact_tokens(&file.workspace_path)
                } else {
                    self.workspace_dir
                        .join(&file.workspace_path)
                        .display()
                        .to_string()
                }
            })
            .collect();
        let mut metadata = json!({
            "kind": "codex_file_change",
            "itemId": STOPPED_TURN_STEP_ID,
            "eventType": "item.completed",
            "status": "completed",
            "paths": paths,
        });
        if let Some(activity) = super::activity_labels::file_change_activity(paths.len()) {
            metadata["activity"] = activity;
        }
        let step = super::with_runtime_metadata(
            JobMessage {
                content: format!("Applied file changes: {}", paths.join(", ")),
                message_type: Some("file_change".to_string()),
                metadata: Some(metadata),
            },
            runtime_id,
        );
        let provider = if self.local_engine {
            crate::claude_code::events::PROVIDER
        } else {
            "codex-embedded"
        };
        let mut artifact_metadata = json!({ "provider": provider });
        if self.save.is_none() {
            // No save took these: Studio marks them Not saved.
            artifact_metadata["stoppedBeforeSave"] = json!(true);
            // And Undo puts them back with no turn while they hold what the
            // turn left.
            if let Some(undo) = self.undo.as_ref() {
                artifact_metadata["undo"] = undo.to_json(files, runtime_id);
            }
        }
        let mut artifacts = vec![json!({
            "kind": "apply/files",
            "files": files.iter().map(super::apply_files_entry).collect::<Vec<_>>(),
            "metadata": artifact_metadata,
        })];
        artifacts.extend(self.save.clone());
        (step, artifacts)
    }
}

impl JobProcessor {
    /// The folder `job`'s turn runs in.
    pub(crate) fn workspace_dir_for_job(&self, job: &LeaseJob) -> Option<PathBuf> {
        self.project_id_for_job(job)
            .ok()
            .map(|project_id| self.config.project_workspace_dir(&project_id))
    }

    /// What a stopped turn changed goes to the controller in one end report.
    /// A Stop cancelled the job, and the controller records the report on its
    /// turn; the job then ended here, and, unless the turn's own save ran and
    /// reloaded them, the open views of the sites it changed reload and their
    /// previews are pictured again ([`reload_and_picture_changed_sites`]). A
    /// job a stop of this runtime put back in the queue is turned down, and
    /// keeps its record of how its turn began for its next lease. Whether the
    /// controller recorded it.
    pub(crate) async fn report_stopped_turn(
        &self,
        client: &ControllerClient,
        registration: &Registration,
        job: &LeaseJob,
        changes: &StoppedTurnChanges,
    ) -> bool {
        let (step, artifacts) = changes.report(&registration.runtime_id);
        let metadata = step.metadata.clone().unwrap_or(JsonValue::Null);
        match client
            .report_stopped_turn(
                registration,
                job.id,
                &step.content,
                step.message_type.as_deref().unwrap_or("file_change"),
                &metadata,
                &artifacts,
            )
            .await
        {
            Ok(()) => {
                info!(
                    job_id = %job.id,
                    files = changes.files.len(),
                    "recorded what the stopped turn changed"
                );
                super::turn_baseline::forget(&changes.workspace_dir, job.id);
                // The change is kept in the folder. A turn whose save ran
                // reloaded the open views of the sites it changed after that
                // save; one that never saved did not: every open view of a
                // site it changed loads it, then the site is pictured again,
                // as after an Undo.
                if changes.save.is_none()
                    && let Ok(project_id) = self.project_id_for_job(job)
                {
                    reload_and_picture_changed_sites(
                        changes.workspace_dir.clone(),
                        project_id,
                        changed_paths(&changes.files),
                        self.picture_sender(),
                    );
                }
                true
            }
            Err(report_error) => {
                info!(
                    job_id = %job.id,
                    error = %report_error,
                    "the controller recorded nothing of the stopped turn"
                );
                false
            }
        }
    }
}

#[cfg(test)]
#[path = "stopped_turn_tests.rs"]
mod tests;
