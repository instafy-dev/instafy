//! Instafy's pins on the embedded Codex engine.
//!
//! Every runtime run applies this policy to its loaded Codex `Config` before a
//! thread manager or thread sees it. It keeps billing fixed across Codex bumps
//! (no paid service tier, a 272k context window), keeps OpenAI's hosted web
//! search scoped to controller-authorized ChatGPT turns, blocks experimental tools the
//! runtime cannot deliver, composes the instructions of every lane (upstream's
//! prompt without its Codex-product sections, or the runtime's own, plus
//! Instafy's Destructive Actions section), and sets every Codex feature through
//! one exhaustive match, so a new upstream feature fails the build until
//! someone decides its value.

use anyhow::{Context, Result, bail};
use codex_core::config::{Config, ManagedFeatures};
use codex_features::{FEATURES, Feature};
use codex_protocol::config_types::{
    EnvironmentVariablePattern, ShellEnvironmentPolicy, WebSearchMode,
};
use codex_protocol::openai_models::{ModelInfo, ModelsResponse, ReasoningEffort};
use runtime_contracts::multi_agent::NativeSubagentLimit;

/// The largest context window Instafy bills for. Upstream's catalog lets some
/// models grow to 872k tokens on request; runtime turns never do.
pub(crate) const MAX_BILLED_CONTEXT_WINDOW: i64 = 272_000;

/// Appended after the model's own time guidance on a Persistent turn. The proxy
/// and controller enforce the shared cap even if the model overlooks this note.
const PERSISTENT_LIMITS: &str = "Instafy limits this job to 50 model requests in total, including routing, retries and any helpers. Reserve enough requests to verify your work and answer. The 24-hour horizon can refresh and does not have to be used up. Finish as soon as the goal is met and verified. Honor any earlier user deadline. Native subagents, sleep and Up Next are unavailable here. Never busy-poll or simulate sleep. If progress depends on waiting for an external event, report what you verified and what remains pending.";

/// Experimental model tools the runtime cannot deliver: async user messages and
/// questions would reach nobody in a background job. `clock` follows upstream;
/// with `Feature::SleepTool` pinned off it exposes only `curr_time`.
pub(crate) const BLOCKED_MODEL_TOOLS: &[&str] = &[
    "send_user_message_async",
    "request_user_input_async",
    // Newer name for the same async user-messaging capability.
    "send_message_to_user_async",
];

/// Instafy's "Destructive Actions" section, verbatim from the GPT-6 prompt the runtime shipped
/// before rust-v0.159.2 (instafy-dev/codex 99f24c873). Upstream's GPT-6 prompt dropped it; some
/// other catalog prompts (gpt-5.6-sol) still carry the same text as "# Destructive actions".
// Instafy-specific: agents run approval Never + DangerFullAccess, Desktop on the user's machine.
const DESTRUCTIVE_ACTIONS_SECTION: &str = include_str!("codex_destructive_actions.md");
const DESTRUCTIVE_ACTIONS_TITLE: &str = "Destructive Actions";

/// Sections of Codex's catalog prompts that describe Codex-product features,
/// removed by exact heading line (with everything up to the next heading of the
/// same or a higher level) on every lane that uses a catalog or fallback prompt.
///
/// - `# Plugins and Apps` (formerly separate sections) describes ChatGPT apps and Codex plugins.
///   Instafy has its own connectors and skills.
/// - `# Using skills`: runtime-agent does not use Codex's native skill loading.
///   Its extension registry (`codex::codex_extension_registry`) holds only the
///   run's instructions and project preferences (World State sections), the native
///   search extension, the turn-usage recorder, the required-execution gate and the whole-reads
///   caps. It never installs `codex_skills_extension`, which renders the
///   "## Skills" / "### Available skills" catalog this section refers to and
///   serves `skills.list` / `skills.read`. Instafy skills under `.agents/skills`
///   reach the model through the runtime's own prompt instead (workspace memory
///   snapshot, focused skill snapshots, "Apply skills silently"), which the
///   section's "inform the user in the commentary channel" contradicts. Bounded
///   browser turns also turn skill instructions off. Core's host-skill discovery
///   can still inline a `SKILL.md` for an explicit `$skill-name` mention; the
///   runtime does not rely on it.
///
/// A test pins which of these headings each model Instafy uses carries, so a
/// bump that renames or drops one fails instead of silently keeping the text.
const REMOVED_CATALOG_SECTIONS: &[&str] = &[
    "# Apps (Connectors)",
    "# Plugins",
    "# Plugins and Apps",
    "# Using skills",
];

/// The Destructive Actions section every lane's prompt carries exactly once.
fn destructive_actions_section() -> &'static str {
    DESTRUCTIVE_ACTIONS_SECTION.trim_end()
}

/// The level and title of a Markdown heading line (`#` to `######`).
fn heading(line: &str) -> Option<(usize, &str)> {
    let line = line.trim_end_matches(['\n', '\r']);
    let title = line.trim_start_matches('#');
    let level = line.len() - title.len();
    ((1..=6).contains(&level) && title.starts_with(' ')).then(|| (level, title.trim()))
}

/// Whether a line opens or closes a fenced code block, whose `#` lines are not
/// headings.
fn is_fence(line: &str) -> bool {
    let line = line.trim_start();
    line.starts_with("```") || line.starts_with("~~~")
}

/// The heading lines of `instructions`, outside fenced code blocks.
fn headings(instructions: &str) -> Vec<(usize, &str)> {
    let mut in_fence = false;
    let mut found = Vec::new();
    for line in instructions.lines() {
        if is_fence(line) {
            in_fence = !in_fence;
        } else if !in_fence && let Some(heading) = heading(line) {
            found.push(heading);
        }
    }
    found
}

/// Whether `instructions` already has a section with this title, at any heading level and in
/// any letter case (upstream's gpt-5.6-sol prompt says "Destructive actions").
fn has_section(instructions: &str, title: &str) -> bool {
    headings(instructions)
        .iter()
        .any(|(_, heading)| heading.eq_ignore_ascii_case(title))
}

/// Removes each section whose heading line is exactly one of `removed_headings`,
/// through the line before the next heading of the same or a higher level.
fn remove_sections(instructions: &str, removed_headings: &[&str]) -> String {
    let mut kept = String::with_capacity(instructions.len());
    let mut in_fence = false;
    let mut removing_level = None;
    for line in instructions.split_inclusive('\n') {
        if is_fence(line) {
            in_fence = !in_fence;
        } else if !in_fence && let Some((level, _)) = heading(line) {
            if removing_level.is_some_and(|removing| level <= removing) {
                removing_level = None;
            }
            if removed_headings.contains(&line.trim_end_matches(['\n', '\r'])) {
                removing_level = Some(level);
            }
        }
        if removing_level.is_none() {
            kept.push_str(line);
        }
    }
    kept
}

/// Appends the Destructive Actions section unless `instructions` already has a
/// section with that title.
fn append_destructive_actions(instructions: &mut String) {
    let trimmed = instructions.trim_end().len();
    instructions.truncate(trimmed);
    if has_section(instructions, DESTRUCTIVE_ACTIONS_TITLE) {
        return;
    }
    if !instructions.is_empty() {
        instructions.push_str("\n\n");
    }
    instructions.push_str(destructive_actions_section());
}

/// The prompt of a lane that uses a Codex catalog or fallback prompt: upstream's
/// template without [`REMOVED_CATALOG_SECTIONS`], plus the Destructive Actions
/// section. Composing an already composed prompt changes nothing.
fn compose_catalog_instructions(template: &str) -> String {
    let mut instructions = remove_sections(template, REMOVED_CATALOG_SECTIONS);
    append_destructive_actions(&mut instructions);
    instructions
}

/// Applies the runtime policy to a freshly loaded Codex configuration.
///
/// `bounded` marks a turn whose only tools are one trusted broker's MCP server:
/// a Shared or Personal Browser turn's browser, or a granted turn's
/// `provider-mcp`.
pub(crate) fn apply_runtime_codex_policy(
    config: &mut Config,
    bounded: bool,
    native_search: bool,
) -> Result<()> {
    // Billing: never request a paid service tier. Codex does not apply a model's
    // default tier on its own; FastMode (below) is the other way to select one.
    config.service_tier = None;
    // The spawn tool can now request a service tier independently of the parent.
    config.multi_agent_v2.expose_spawn_agent_service_tier = false;

    // Billing: pin the effective window whether or not a config file chose one.
    // Codex applies it on top of the catalog entry, clamped to the entry's max.
    config.model_context_window = Some(
        config
            .model_context_window
            .map_or(MAX_BILLED_CONTEXT_WINDOW, |window| {
                window.min(MAX_BILLED_CONTEXT_WINDOW)
            }),
    );
    config.model_auto_compact_token_limit = config
        .model_auto_compact_token_limit
        .map(|limit| limit.min(MAX_BILLED_CONTEXT_WINDOW));

    let mut catalog = match config.model_catalog.take() {
        Some(catalog) => catalog,
        None => codex_models_manager::bundled_models_response()
            .context("failed to load the bundled Codex model catalog")?,
    };
    let persistent = !bounded
        && config.model.as_deref() == Some(crate::job_model::ASTRA_MODEL)
        && config.model_reasoning_effort == Some(ReasoningEffort::Persistent);
    apply_model_catalog_policy(&mut catalog, bounded, persistent);
    config.model_catalog = Some(catalog);

    // Ordinary lanes and team plan workers replace the model prompt with the
    // runtime's own non-interactive automation contract (or an operator's), so
    // it only gains the Destructive Actions section.
    if let Some(instructions) = config.base_instructions.as_mut() {
        append_destructive_actions(instructions);
    }

    // A run's developer text reaches the model only through the run's own World State section
    // (`codex::run_instructions`), which a resumed thread is given again whenever it changes.
    // Codex sends a config's `developer_instructions` only when a thread starts, so text a
    // config file set there would stay with the thread whatever a later run says.
    config.developer_instructions = None;

    // Model traffic uses only the configured provider route (the Instafy proxy).
    config.respect_system_proxy = false;

    // Only a controller-authorized ChatGPT job may use provider-hosted retrieval. Config files,
    // environment variables and client metadata cannot enable it. Browser and granted turns
    // still have only their broker's tools. The proxy independently verifies the credential.
    let search_mode = if native_search && !bounded {
        WebSearchMode::Live
    } else {
        WebSearchMode::Disabled
    };
    config
        .web_search_mode
        .set(search_mode)
        .context("Codex web-search requirements conflict with the authorized runtime policy")?;
    // Instafy's native search goes through its proxy. Never offer the separate Apps MCP
    // search route, which by default can run even when native search is disabled.
    config.use_search_mcp = Some(false);
    // The run's commands are told whether it has that search, from this mode alone.
    mark_commands_of_a_run_that_searches(
        &mut config.permissions.shell_environment_policy,
        search_mode == WebSearchMode::Live,
    );
    // Native search follows the controller capability, including a custom-named proxy provider.
    // The feature flag below still lets the model choose its normal search transport.
    config.model_provider.supports_standalone_web_search = search_mode == WebSearchMode::Live;
    if let Some(provider) = config.model_providers.get_mut(&config.model_provider_id) {
        provider.supports_standalone_web_search =
            config.model_provider.supports_standalone_web_search;
    }

    if bounded || persistent {
        // A model whose catalog entry selects multi-agent v2 (gpt-6-luna) gets the child-agent
        // tools even with the Collab and MultiAgentV2 features off; only `[agents]` disables them.
        // A native child would also inherit its parent's Persistent effort without a grant.
        config.agents_enabled = false;
    }

    apply_feature_policy(&mut config.features, bounded, native_search)
}

/// Ultra is a Codex preset. Astra translates it into xhigh for Responses
/// and keeps native helpers on the same job. Refuse catalog drift before sampling.
pub(crate) fn enforce_support_subscription(config: &mut Config) -> Result<()> {
    let astra = crate::job_model::ASTRA_MODEL;
    let model = config
        .model_catalog
        .as_ref()
        .and_then(|catalog| catalog.models.iter().find(|model| model.slug == astra))
        .context("Support subscription requires the Astra model catalog")?;
    if config.model.as_deref() != Some(astra)
        || config.model_provider_id != "openai"
        || config.model_provider.wire_api != codex_model_provider_info::WireApi::Responses
        || config.model_reasoning_effort != Some(ReasoningEffort::Ultra)
        || !model
            .multi_agent_version
            .is_some_and(|version| version.uses_v2_runtime())
        || !model
            .supported_reasoning_levels
            .iter()
            .any(|level| level.effort == ReasoningEffort::Ultra)
        || model.resolve_reasoning_effort(ReasoningEffort::Ultra) != ReasoningEffort::XHigh
    {
        bail!("Support subscription requires Astra Ultra over Responses");
    }
    // Let native helpers inherit the effective parent model and effort. A
    // role or global child default must never select a separate provider.
    config.agent_default_subagent_model = None;
    config.agent_default_subagent_reasoning_effort = None;
    config.agent_roles.clear();
    config.multi_agent_v2.expose_spawn_agent_model_overrides = false;
    Ok(())
}

/// The mark on the commands of a run that has the AI's own web search, as
/// [`apply_runtime_codex_policy`] decides its search mode: the job's grant allows it, and the run
/// is no routing step, no bounded turn and no run that leaves search off. `instafy web search`
/// reads it: with no search key in the space it then points to that search, where it otherwise
/// tells the turn to go on without one. Turns that had their own search ran the command first,
/// read "Go on without it", and never searched (a local test, Nov 20).
///
/// A fact about the run, never a credential, and only the runtime sets it: a run without that
/// search passes none on, whatever the machine's, the space's or a config file's variables say.
/// A grant that loses search while the run goes on (`JobProxyAuth`) leaves the mark until the
/// run ends, and the proxy then answers the run's searches as not run, so the command's words
/// promise nothing of the search and keep the way on without one.
const AI_WEB_SEARCH_ENV: &str = "INSTAFY_TURN_AI_WEB_SEARCH";

fn mark_commands_of_a_run_that_searches(policy: &mut ShellEnvironmentPolicy, searches: bool) {
    policy
        .r#set
        .retain(|key, _| !key.eq_ignore_ascii_case(AI_WEB_SEARCH_ENV));
    // `exclude` is applied before `set`: an inherited value never reaches a command, however
    // it is spelled.
    policy
        .exclude
        .push(EnvironmentVariablePattern::new_case_insensitive(
            AI_WEB_SEARCH_ENV,
        ));
    if searches {
        policy
            .r#set
            .insert(AI_WEB_SEARCH_ENV.to_string(), "1".to_string());
    }
}

/// Pin the controller's child capacity after local configuration has loaded. V2
/// and V3 count the parent as well; V1 counts only children. This changes no tool or
/// permission gate, so browser and isolated-worker turns remain unable to spawn.
pub(crate) fn apply_native_subagent_limit(config: &mut Config, limit: Option<NativeSubagentLimit>) {
    // Standalone embedded callers have no controller lease and retain their
    // operator config. Every leased job supplies a validated value, including
    // the default for legacy controllers or the minimum when its settings fetch fails.
    let Some(limit) = limit else { return };
    let children = limit.get() as usize;
    config.agent_max_threads = Some(children);
    config.multi_agent_v2.max_concurrent_threads_per_session = children + 1;
}

/// Applies the catalog part of the policy to every model the run could select,
/// including subagents that switch models.
fn apply_model_catalog_policy(catalog: &mut ModelsResponse, bounded: bool, persistent: bool) {
    for model in &mut catalog.models {
        if bounded {
            // A bounded turn requests no execution environment, yet Codex offers `apply_patch`
            // to every model whose entry names a patch tool: since rust-v0.166 its environment
            // tools stay advertised without one. The entry is the only switch for this tool.
            model.apply_patch_tool_type = None;
            // Since rust-v0.180 the catalog, not DeferEnvironmentContext, controls the
            // environment-info tool. Pathless host skills likewise override their feature
            // flag and install host filesystem reads even without a selected environment.
            model.defer_environment_context = false;
            model.pathless_host_skills = Some(false);
        }
        for window in [&mut model.context_window, &mut model.max_context_window] {
            if let Some(window) = window.as_mut() {
                *window = (*window).min(MAX_BILLED_CONTEXT_WINDOW);
            }
        }
        // Codex derives the auto-compact limit from the window above; clamp an
        // explicit one too so no entry names a limit beyond it.
        if let Some(limit) = model.auto_compact_token_limit.as_mut() {
            *limit = (*limit).min(MAX_BILLED_CONTEXT_WINDOW);
        }
        model.default_service_tier = None;
        // Offer Persistent only for an authorized main turn, never to a worker picker.
        if !persistent || model.slug != crate::job_model::ASTRA_MODEL {
            model
                .supported_reasoning_levels
                .retain(|level| level.effort != ReasoningEffort::Persistent);
        } else if let Some(budget) = model
            .model_messages
            .as_mut()
            .and_then(|messages| messages.persistent_turn_budget.as_mut())
            && !budget.instructions.ends_with(PERSISTENT_LIMITS)
        {
            budget.instructions = format!("{}\n\n{PERSISTENT_LIMITS}", budget.instructions).into();
        }
        // When the parent chooses just a model, Codex takes its default directly.
        // Respect the catalog's order, leaving the effort unset if none remain.
        if model.default_reasoning_level == Some(ReasoningEffort::Persistent) {
            model.default_reasoning_level = model
                .supported_reasoning_levels
                .iter()
                .find(|level| level.effort != ReasoningEffort::Persistent)
                .map(|level| level.effort.clone());
        }
        model
            .experimental_supported_tools
            .retain(|tool| !BLOCKED_MODEL_TOOLS.contains(&tool.as_str()));
        let template = model
            .model_messages
            .get_or_insert_default()
            .instructions_template
            .get_or_insert_default();
        *template = compose_catalog_instructions(template).into();
    }
}

/// Composes the prompt of a lane that uses the model's own prompt when the model
/// resolved to Codex's fallback metadata, which does not come from the catalog.
/// Call with the model info Codex resolved for `config`; a catalog model's prompt
/// is already composed and stays untouched.
pub(crate) fn pin_instructions_for_resolved_model(config: &mut Config, model_info: &ModelInfo) {
    if config.base_instructions.is_some() {
        return;
    }
    let template = model_info
        .model_messages
        .as_ref()
        .and_then(|messages| messages.instructions_template.as_deref())
        .unwrap_or_default();
    let composed = compose_catalog_instructions(template);
    if composed != template {
        config.base_instructions = Some(composed);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FeaturePin {
    /// Keep the value Codex resolved from its defaults and config.
    Upstream,
    /// On for every runtime turn.
    On,
    /// Off for every runtime turn.
    Off,
    /// Off for bounded turns. A browser page's content is untrusted, so it must
    /// not reach local files, child agents, another network tool, plugins, or
    /// image generation through prompt injection; a granted turn acts with a
    /// person's device, so its tools are its broker's and nothing else.
    OffInBounded,
    /// Provider-hosted search authorized by the job's controller grant, outside bounded turns.
    NativeSearch,
}

/// Every Codex feature, with no catch-all arm: a feature added upstream fails
/// the build until its runtime value is chosen here.
fn feature_pin(feature: Feature) -> FeaturePin {
    use FeaturePin::{NativeSearch, Off, OffInBounded, On, Upstream};
    match feature {
        // Billing: Fast mode selects the paid priority tier, Ultra Fast mode the paid
        // `ultrafast` tier (on by default upstream), even from an agent role's config.
        Feature::FastMode | Feature::UltrafastMode => Off,
        // A sleeping turn idles while it holds a runtime lease.
        Feature::SleepTool => Off,
        // A child agent's message would start a new turn on a root thread whose run has
        // finished: billed, and read by nobody.
        Feature::WakeOnAgentMessages => Off,
        // Would probe the runtime's stdio MCP servers (the provider broker and both browsers)
        // with the 2026-07-28 discovery handshake instead of a 2025-06-18 `initialize`, and share
        // a run's servers, with their grants and browser authority, across threads.
        Feature::McpConnectionSharing => Off,
        // A runtime job uses its own proxy credentials and immutable controller settings.
        Feature::RuntimeAgentInstances
        | Feature::StatsigGates
        | Feature::ConfigTools
        | Feature::ChatgptAccountSwitching => Off,
        // The runtime resumes by rollout path. Migrating or compressing those files breaks
        // the next run's legacy history lookup.
        Feature::BackgroundPaginatedRolloutMigration
        | Feature::LocalThreadStoreCompression
        | Feature::RealtimeFramesLocal => Off,
        // Keep image payloads inline until path-based resume and export/replay readers are
        // validated with the new external blob format.
        Feature::RolloutImageBlobs => Off,
        // Model traffic uses only the configured provider route.
        Feature::RespectSystemProxy | Feature::SystemProxyFallback => Off,
        // Both the session and executor can snapshot exported variables, including job
        // credentials. The executor's prewarm path checks only ShellSnapshotV2.
        Feature::ShellSnapshot | Feature::ShellSnapshotV2 => Off,
        // Runtime jobs carry their own instructions; kept off although upstream
        // retired the flag.
        Feature::Personality => Off,
        // This would re-expose the blocked async-message tools.
        Feature::SendMessageToUserAsync | Feature::DeferAsyncUserMessaging => Off,
        // Current-time reminders only add context; follow upstream.
        Feature::CurrentTimeReminder => Upstream,
        // Upstream retries a refused or dropped connection forever (5s to 60s backoff), ignoring
        // the bounded proxy retry budget; an unreachable proxy would hold the job's lease until
        // the run timeout instead of failing with the connection error.
        Feature::UnboundedConnectionRetries => Off,

        // Let each model select hosted Responses search or native web.run (Responses Lite).
        // Do not force the experimental standalone path for other models.
        Feature::StandaloneWebSearch
        | Feature::WebSearchCached
        | Feature::WebSearchIndexedDefault
        | Feature::PreferSearchMcp => Off,
        Feature::WebSearchRequest => NativeSearch,

        // rust-v0.180 enables granular exec catalog updates by default: later tool changes
        // travel as developer text instead of full `additional_tools` declarations. Keep
        // the existing declaration format until the proxy's tool controls and resumed
        // histories are validated against that representation. Ordinary incremental tool
        // declarations remain at their upstream setting.
        Feature::IncrementalExecTools => Off,

        // Only changes how the same authorized MCP result is represented (content plus
        // structured JSON); it adds no tool or host access. Default remains off upstream.
        Feature::McpDirectCallMixedOutput => Upstream,

        // Upstream removed the in-process V8 runtime, so code-mode-only models (the catalog's
        // `code_mode_only` entries, GPT-6 Luna and the own-AI default among them) run every
        // tool through this host, in bounded turns too.
        Feature::CodeModeHost => On,

        // These pick code mode only for a model whose catalog entry names no tool mode (gpt-5.5,
        // a model outside the catalog): Codex takes the entry's tool mode first
        // (`requested_tool_mode` in codex-rs/core/src/tools/mod.rs). A code-mode-only model keeps
        // code mode in a bounded turn, where a cell can call only the tools Codex declares for
        // the turn: the host's `tools` object holds just those, every import is refused, and the
        // isolate has no console, file system or network (no `console`, `fetch`, `require` or
        // `process`). The granted-turn tests (tests/proxy_integration/granted_turns.rs) check all
        // three from a cell, so a Codex bump that changes one fails them.
        Feature::CodeModeOnly | Feature::CodeMode => OffInBounded,

        Feature::ShellTool
        | Feature::ExecPermissionApprovals
        | Feature::ApplyPatchStreamingEvents
        | Feature::ViewImage
        | Feature::MultiEnvCopyFile
        | Feature::CommandSessionsWorldState
        | Feature::MultiEnvironmentMcp
        | Feature::McpLazyStdioStartup
        | Feature::ReuseExecutorConfigForMcp
        | Feature::CodeModeToolSearch
        | Feature::SpawnCsv
        | Feature::MultiAgentV2
        | Feature::ModelCatalogLookup
        | Feature::AgentMessageBoardMcp
        | Feature::Collab
        | Feature::CollaborationModes
        | Feature::ImageGeneration
        | Feature::DeferImageGeneration
        | Feature::ImageGenerationAnimation
        | Feature::ToolSuggest
        | Feature::Apps
        | Feature::AppsEarlyResourceDiscovery
        | Feature::CatalogAppsInstructions
        | Feature::ConnectorToolResultPassthrough
        | Feature::Plugins
        | Feature::RequestPermissionsTool
        | Feature::MemoryTool
        | Feature::ExternalAgentMemoryImport
        | Feature::Chronicle
        | Feature::CodexHooks
        | Feature::SkillMcpDependencyInstall
        | Feature::HostSkillsRead
        | Feature::PathlessHostSkills
        | Feature::ExecutorCapabilityDiscovery
        | Feature::ExecutorCapabilityDiscoveryV2
        | Feature::EnableMcpApps
        | Feature::BrowserUse
        | Feature::BrowserUseFullCdpAccess
        | Feature::BrowserUseExternal
        | Feature::ComputerUse
        | Feature::RemotePlugin
        | Feature::PluginSharing
        | Feature::DefaultModeRequestUserInput
        | Feature::Goals
        | Feature::DeferGoalTools
        | Feature::Artifact
        | Feature::WorkspaceDependencies
        | Feature::ToolCallMcpElicitation
        | Feature::AuthElicitation => OffInBounded,

        // Upstream behavior. UnifiedExec is listed here because Codex forces it
        // on; a bounded browser turn has no shell tool because ShellTool is off
        // and the turn selects no execution environment.
        Feature::ApiKeyModelDiscovery
        | Feature::ApiKeyCyberAccessPrograms
        | Feature::SecretAuthStorage
        | Feature::DaemonAutoStart
        | Feature::CliDaybreak
        | Feature::DaybreakProgramPropagation
        | Feature::CliResumeAccountCheck
        | Feature::TuiWorkspace
        | Feature::TuiDots
        | Feature::TuiExtensionsStatusLine
        | Feature::TuiMultiBackend
        | Feature::AppServerWebSocketCompression
        | Feature::ContentItemKinds
        | Feature::ExecutedToolCallMetadata
        | Feature::UntrustedAsToolOutput
        | Feature::CodeModePrewarm
        | Feature::CodeModeInterrupt
        | Feature::CodeModeHostOutputTruncation
        | Feature::CodeModeMcpResultDedup
        | Feature::CodeModeAllToolsSchema
        | Feature::CodeModeSchemaComposition
        | Feature::CodeModeOnlyStrictThirdPartyTools
        | Feature::UnifiedExec
        | Feature::UnifiedExecTty
        | Feature::TerminalVisualizationInstructions
        | Feature::WriteStdinApproval
        | Feature::UseLegacyLandlock
        | Feature::PowerShellShellVersion
        | Feature::LoginShellPackagePath
        | Feature::DeferredExecutor
        | Feature::PerEnvironmentContext
        | Feature::CompactFilesystemContext
        | Feature::CwdRelativeTurnDiffs
        | Feature::RuntimeMetrics
        | Feature::CriticalPathTiming
        | Feature::RestoredHistoryPrewarm
        | Feature::McpRefreshReasonTelemetry
        | Feature::EnableRequestCompression
        | Feature::NetworkProxy
        | Feature::CredentialMasking
        | Feature::DeferMailboxPreemption
        | Feature::InstantInterrupt
        | Feature::InterruptOnCancel
        | Feature::AgentMessageBoard
        | Feature::ModelCatalogInContext
        | Feature::HideModelCatalogInContext
        | Feature::MultiAgentV2DynamicTools
        | Feature::SubagentThreadEnvironments
        | Feature::Psp
        | Feature::Mcp20260728
        | Feature::CodexAppsMcp20260728
        | Feature::McpOAuthRefreshCoordination
        | Feature::McpToolListChanged
        | Feature::McpSharedReplCwd
        | Feature::UseXaa
        | Feature::DeferredToolWorldState
        | Feature::IncrementalTools
        | Feature::IncrementalToolsLegacy
        | Feature::OmitToolNamespaceDescriptions
        | Feature::SuppressModelChangeAnnouncements
        | Feature::PredictionPreserveParentTools
        | Feature::NonPrefixedMcpToolNames
        | Feature::RecommendedPlugins
        | Feature::Pets
        | Feature::PetsCreation
        | Feature::DaemonUpdates
        | Feature::SimplifiedSelectionHints
        | Feature::SkipHostSkillDiscovery
        | Feature::InAppBrowser
        | Feature::InAppChat
        | Feature::InAppDictation
        | Feature::InAppLocalAutomation
        | Feature::InAppUpdates
        | Feature::InAppVoice
        | Feature::BrowserAnnotationApi
        | Feature::OmitAppServerNotificationMedia
        | Feature::ImageResizeNotice
        | Feature::FileBackedToolAudio
        | Feature::SafeImageDecoder
        | Feature::UnifiedImageBudget
        | Feature::ConcurrentReasoningSummaries
        | Feature::OutputTokenReplay
        | Feature::CompressSkillPaths
        | Feature::OmitSkillDescriptions
        | Feature::SkillCatalogDeltas
        | Feature::MentionsV2
        | Feature::GuardianApproval
        | Feature::GuardianAudioTranscription
        | Feature::GuardianIncludeAdditionalContext
        | Feature::GuardianNestedApprovalContext
        | Feature::GuardianDenialReconsideration
        | Feature::GuardianV3Shadow
        | Feature::GuardianReuseParentCompaction
        | Feature::GuardianEnhancedNodeReplTranscripts
        | Feature::GuardianNodeReplTranscriptImages
        | Feature::GuardianRecordedItems
        | Feature::GuardianRootHandoffContext
        | Feature::GuardianNativeMultiAgentHistory
        | Feature::GuardianTrustOrchestratorConnectors
        | Feature::GuardianConversationHistoryTools
        | Feature::GuardianV2
        | Feature::GuardianV2DecisionsComparison
        | Feature::GuardianV3
        | Feature::TokenBudget
        | Feature::ContextManagement
        | Feature::RolloutBudget
        | Feature::ReasoningEffortOverride
        | Feature::NonfatalClockReadErrors
        | Feature::DeferCurrentTimeTool
        | Feature::UtcEnvironmentDate
        | Feature::BedrockSetupWizard
        | Feature::GcpSetupWizard
        | Feature::GatewaySetupWizard
        | Feature::StepModelSwitching
        | Feature::PreventIdleSleep
        | Feature::CompactionImageBudget
        | Feature::AsyncCompaction
        | Feature::AsyncCompactionRootOnly
        | Feature::RetainClientDeveloperMessages
        | Feature::RetainClientToolOutputs
        | Feature::UseAgentIdentity
        | Feature::WindowsSandboxService
        | Feature::PreferMxc => Upstream,

        // A child agent then takes its model's own window from the catalog, which the policy
        // caps at the billed window too.
        Feature::SubagentDefaultContextLimits => Upstream,

        // Retired upstream: Codex keeps these keys only so old configs parse.
        Feature::AnalyticsPlanHistory
        | Feature::DeferEnvironmentContext
        | Feature::CodeModeBufferedExec
        | Feature::CodeModeHostGrpc
        | Feature::PluginDiscoveryPrefetch
        | Feature::SkillSearch
        | Feature::GuardianNativeActionFraming
        | Feature::CodeModeToolDescriptionFirst
        | Feature::ShellZshFork
        | Feature::UnifiedExecZshFork
        | Feature::StableEnvironmentTools
        | Feature::ApplyPatchPreserveLineEndings
        | Feature::TranscriptV2
        | Feature::Worktrees
        | Feature::RealtimeConversation
        | Feature::TerminalResizeReflow
        | Feature::LocalThreadStoreSharedCompression
        | Feature::MultiAgentMode
        | Feature::AppsMcpPathOverride
        | Feature::ToolSearch
        | Feature::ToolSearchAlwaysDeferMcpTools
        | Feature::PluginHooks
        | Feature::ExternalMigration
        | Feature::ResizeAllImages
        | Feature::ItemIds
        | Feature::SkillEnvVarDependencyPrompt
        | Feature::SendAsyncMessage
        | Feature::GuardianThreadContext
        | Feature::GuardianExt
        | Feature::RemoteCompactionV2
        | Feature::GhostCommit
        | Feature::JsRepl
        | Feature::JsReplToolsOnly
        | Feature::SearchTool
        | Feature::UseLinuxSandboxBwrap
        | Feature::RequestRule
        | Feature::WindowsSandbox
        | Feature::WindowsSandboxElevated
        | Feature::RemoteModels
        | Feature::CodexGitCommit
        | Feature::Sqlite
        | Feature::ApplyPatchFreeform
        | Feature::UnavailableDummyTools
        | Feature::Steer
        | Feature::RemoteControl
        | Feature::ImageDetailOriginal
        | Feature::TuiAppServer
        | Feature::WorkspaceOwnerUsageNudge
        | Feature::ResponsesWebsockets
        | Feature::ResponsesWebsocketsV2 => Upstream,
    }
}

fn pinned_value(feature: Feature, bounded: bool, native_search: bool) -> Option<bool> {
    match feature_pin(feature) {
        FeaturePin::Upstream => None,
        FeaturePin::On => Some(true),
        FeaturePin::Off => Some(false),
        FeaturePin::OffInBounded => bounded.then_some(false),
        FeaturePin::NativeSearch => Some(native_search && !bounded),
    }
}

/// Sets every pinned feature in one update, so Codex normalizes dependencies
/// once (CodeModeOnly implies CodeMode), then fails closed if a managed
/// requirement or normalization kept any pin from holding.
fn apply_feature_policy(
    features: &mut ManagedFeatures,
    bounded: bool,
    native_search: bool,
) -> Result<()> {
    let mut next = features.get().clone();
    // Spawned agents have a separate opt-in that bypasses both the root feature and catalog.
    next.subagent_async_messages_enabled = false;
    for spec in FEATURES {
        if let Some(enabled) = pinned_value(spec.id, bounded, native_search) {
            next.set_enabled(spec.id, enabled);
        }
    }
    features
        .set(next)
        .context("Codex feature requirements conflict with the Instafy runtime policy")?;
    for spec in FEATURES {
        if let Some(enabled) = pinned_value(spec.id, bounded, native_search)
            && features.enabled(spec.id) != enabled
        {
            bail!(
                "Codex feature `{}` must be {} for this runtime turn but stays {}",
                spec.key,
                if enabled { "on" } else { "off" },
                if enabled { "off" } else { "on" },
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex::{RuntimeBaseInstructionsLane, runtime_base_instructions};
    use codex_core::config::{ConfigBuilder, ConfigOverrides};
    use codex_core::test_support::construct_model_info_offline;
    use codex_protocol::openai_models::ToolMode;

    /// Cover the managed tier (GPT-6 Luna, also the cheaper own-AI pick), the own-AI default
    /// (GPT-6.1 Sol), GPT-6.3 Astra and older ids an operator can pin. Add each new own-AI
    /// default here with its prompt sections below (`policy_models_include_the_own_ai_default`).
    const POLICY_MODELS: &[&str] = &[
        "gpt-6-luna",
        "gpt-6.1-sol",
        "gpt-6.3-astra",
        "gpt-6-sol",
        "gpt-5.6-sol",
        "gpt-5.5",
    ];

    /// The top-level sections of each policy model's upstream prompt at rust-v0.180.0, then of
    /// the prompt its catalog lanes send. Fails closed: a bump that renames, drops or adds a
    /// section (a removed one included) fails here, so what to remove and keep is decided again
    /// instead of an exact-heading removal silently turning into a no-op.
    const CATALOG_PROMPT_SECTIONS: &[(&str, &[&str], &[&str])] = &[
        (
            "gpt-6-luna",
            &[
                "Personality",
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Working with the user",
                "Rules for getting work done",
                "Using skills",
                "Plugins and Apps",
            ],
            &[
                "Personality",
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Working with the user",
                "Rules for getting work done",
                "Destructive Actions",
            ],
        ),
        (
            // GPT-6.1 Sol moves Personality after the autonomy sections.
            "gpt-6.1-sol",
            &[
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Personality",
                "Working with the user",
                "Rules for getting work done",
                "Using skills",
                "Plugins and Apps",
            ],
            &[
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Personality",
                "Working with the user",
                "Rules for getting work done",
                "Destructive Actions",
            ],
        ),
        (
            "gpt-6.3-astra",
            &[
                "Personality",
                "Rules for getting work done",
                "Completing the user's task",
                "Autonomy and persistence",
                "When to ask for permission",
                "Working with the user",
                "Using skills",
                "Plugins and Apps",
            ],
            &[
                "Personality",
                "Rules for getting work done",
                "Completing the user's task",
                "Autonomy and persistence",
                "When to ask for permission",
                "Working with the user",
                "Destructive Actions",
            ],
        ),
        (
            "gpt-6-sol",
            &[
                "Personality",
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Working with the user",
                "Rules for getting work done",
                "Using skills",
                "Plugins and Apps",
            ],
            &[
                "Personality",
                "When to ask the user for permission",
                "Autonomy and persistence",
                "Working with the user",
                "Rules for getting work done",
                "Destructive Actions",
            ],
        ),
        (
            "gpt-5.6-sol",
            &[
                "Personality",
                "Working with the user",
                "Rules for getting work done",
                "Destructive actions",
                "Using skills",
            ],
            // Sol keeps its own "Destructive actions", which has our text (see below).
            &[
                "Personality",
                "Working with the user",
                "Rules for getting work done",
                "Destructive actions",
            ],
        ),
        (
            "gpt-5.5",
            &["Personality", "General", "Working with the user"],
            &[
                "Personality",
                "General",
                "Working with the user",
                "Destructive Actions",
            ],
        ),
    ];

    async fn load_config(
        model: &str,
        base_instructions: Option<String>,
        config_toml: &str,
    ) -> (tempfile::TempDir, Config) {
        let home = tempfile::tempdir().expect("codex home");
        std::fs::write(home.path().join("config.toml"), config_toml).expect("config.toml");
        let config = ConfigBuilder::default()
            .codex_home(home.path().to_path_buf())
            .harness_overrides(ConfigOverrides {
                model: Some(model.to_string()),
                cwd: Some(home.path().to_path_buf()),
                base_instructions,
                ..Default::default()
            })
            .build()
            .await
            .expect("load Codex config");
        (home, config)
    }

    fn upstream_model(slug: &str) -> ModelInfo {
        codex_models_manager::bundled_models_response()
            .expect("bundled catalog")
            .models
            .into_iter()
            .find(|model| model.slug == slug)
            .unwrap_or_else(|| panic!("bundled catalog lists {slug}"))
    }

    fn fallback_model(config: &Config) -> codex_models_manager::CatalogModel {
        let model = codex_models_manager::test_support::construct_model_info_offline_for_tests(
            "byo-provider-model",
            &config.to_models_manager_config(),
        );
        assert_eq!(model.origin, codex_models_manager::ModelOrigin::Synthetic);
        model
    }

    fn template(model_info: &ModelInfo) -> &str {
        model_info
            .model_messages
            .as_ref()
            .and_then(|messages| messages.instructions_template.as_deref())
            .unwrap_or_default()
    }

    /// The instructions Codex sends for `config`: its base instructions when a
    /// lane sets them, otherwise the resolved model's prompt.
    fn effective_instructions(config: &Config) -> String {
        let model = config.model.as_deref().expect("model");
        template(&construct_model_info_offline(model, config)).to_string()
    }

    fn top_level_headings(instructions: &str) -> Vec<&str> {
        headings(instructions)
            .into_iter()
            .filter(|(level, _)| *level == 1)
            .map(|(_, title)| title)
            .collect()
    }

    /// How many sections with this title a prompt has, at any level and in any case.
    fn section_count(instructions: &str, title: &str) -> usize {
        headings(instructions)
            .iter()
            .filter(|(_, heading)| heading.eq_ignore_ascii_case(title))
            .count()
    }

    /// The Destructive Actions text without its heading line.
    fn destructive_actions_body() -> &'static str {
        destructive_actions_section()
            .split_once('\n')
            .expect("section body")
            .1
            .trim()
    }

    fn assert_destructive_actions_once(instructions: &str, context: &str) {
        assert_eq!(
            section_count(instructions, DESTRUCTIVE_ACTIONS_TITLE),
            1,
            "{context}: Destructive Actions headings"
        );
        assert_eq!(
            instructions.matches(destructive_actions_body()).count(),
            1,
            "{context}: Destructive Actions text"
        );
    }

    /// Whether a heading still names a Codex-product feature the runtime removes.
    fn names_codex_product_feature(title: &str) -> bool {
        title
            .split(|c: char| !c.is_ascii_alphanumeric())
            .map(str::to_ascii_lowercase)
            .any(|word| {
                matches!(
                    word.as_str(),
                    "app"
                        | "apps"
                        | "connector"
                        | "connectors"
                        | "plugin"
                        | "plugins"
                        | "skill"
                        | "skills"
                )
            })
    }

    #[test]
    fn policy_models_include_the_own_ai_default() {
        // A turn without a model from the controller runs this one, so its prompt sections and
        // billing pins must be checked like every other model's.
        // Studio's cheaper own-AI pick runs as picked, so it is checked the same way.
        for model in [
            crate::job_model::DEFAULT_CODEX_MODEL,
            runtime_contracts::own_ai_model::OWN_AI_SMALL_MODEL_ID,
        ] {
            assert!(
                POLICY_MODELS.contains(&model),
                "add {model} to POLICY_MODELS and CATALOG_PROMPT_SECTIONS"
            );
        }
    }

    #[test]
    fn destructive_actions_is_the_99f_section_upstream_luna_dropped() {
        let section = destructive_actions_section();
        // Verbatim from 99f24c873, and only this section: upstream dropped the old
        // "File editing constraints" rules and the runtime follows it.
        assert!(section.starts_with("# Destructive Actions\n\nBe cautious with commands"));
        assert!(section.contains("prefer using `mktemp -d`"));
        assert!(section.contains("Never run commands such as `rm -rf $HOME`"));
        assert!(section.ends_with("whether it can be recovered."));
        assert_eq!(headings(section), [(1, DESTRUCTIVE_ACTIONS_TITLE)]);
        assert!(!has_section(
            template(&upstream_model("gpt-6-luna")),
            DESTRUCTIVE_ACTIONS_TITLE
        ));
        // Upstream's gpt-5.6-sol prompt carries the same text as "# Destructive actions", so it
        // keeps its own copy. If a bump changes that text, decide again whether that is right.
        let sol = upstream_model("gpt-5.6-sol");
        assert_destructive_actions_once(template(&sol), "upstream gpt-5.6-sol");
    }

    #[test]
    fn catalog_prompts_lose_exactly_the_codex_product_sections() {
        let covered: Vec<&str> = CATALOG_PROMPT_SECTIONS
            .iter()
            .map(|(model, _, _)| *model)
            .collect();
        assert_eq!(covered, POLICY_MODELS);
        for (model, upstream_sections, composed_sections) in CATALOG_PROMPT_SECTIONS {
            let upstream = template(&upstream_model(model)).to_string();
            assert_eq!(
                top_level_headings(&upstream),
                *upstream_sections,
                "{model}: upstream's sections changed; review REMOVED_CATALOG_SECTIONS"
            );
            for removed in REMOVED_CATALOG_SECTIONS {
                let title = removed.strip_prefix("# ").expect("top-level heading");
                assert_eq!(
                    upstream.lines().any(|line| line == *removed),
                    upstream_sections.contains(&title),
                    "{model}: `{removed}` must be an exact heading line"
                );
            }

            let composed = compose_catalog_instructions(&upstream);
            assert_eq!(top_level_headings(&composed), *composed_sections, "{model}");
            assert_destructive_actions_once(&composed, model);
            assert_eq!(compose_catalog_instructions(&composed), composed, "{model}");
            // The kept sections are upstream's text, unchanged. At this tag every removed
            // section trails the kept ones.
            let kept = REMOVED_CATALOG_SECTIONS
                .iter()
                .filter_map(|removed| upstream.find(&format!("\n{removed}\n")))
                .min()
                .map_or(upstream.as_str(), |end| &upstream[..end])
                .trim_end();
            let appended = if has_section(kept, DESTRUCTIVE_ACTIONS_TITLE) {
                String::new()
            } else {
                format!("\n\n{}", destructive_actions_section())
            };
            assert_eq!(composed, format!("{kept}{appended}"), "{model}");
        }
    }

    #[tokio::test]
    async fn every_catalog_and_fallback_prompt_is_composed() {
        // Child agents may switch to any catalog model, so every entry is composed, and a
        // renamed Codex-product section anywhere in the catalog fails here.
        let (_home, mut config) = load_config("gpt-6-luna", None, "").await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        let catalog = config.model_catalog.as_ref().expect("catalog");
        assert!(catalog.models.len() >= POLICY_MODELS.len());
        let fallback = fallback_model(&config);
        let fallback_prompt = compose_catalog_instructions(template(&fallback));
        let prompts = catalog
            .models
            .iter()
            .map(|model| (model.slug.as_str(), template(model)))
            .chain([("fallback", fallback_prompt.as_str())]);
        for (slug, prompt) in prompts {
            for (_, title) in headings(prompt) {
                assert!(
                    !names_codex_product_feature(title),
                    "{slug}: `{title}` survived; add its exact heading to REMOVED_CATALOG_SECTIONS"
                );
            }
            assert_destructive_actions_once(prompt, slug);
            assert_eq!(compose_catalog_instructions(prompt), prompt, "{slug}");
        }
    }

    #[test]
    fn sections_are_removed_by_exact_heading_line_only() {
        let prompt = "Intro.\n\n# Plugins\n\nPlugin text.\n\n## How to use plugins\n\n```sh\n# a shell comment, not a heading\n```\n\nMore plugin text.\n\n# Kept\n\nKept text.\n\n## Plugins\n\nA subsection stays.\n\n# Plugins (beta)\n\nRenamed stays.\n\n# plugins\n\nCase differs, stays.\n\n# Plugins\n\nRemoved again at the end.\n";
        assert_eq!(
            remove_sections(prompt, &["# Plugins"]),
            "Intro.\n\n# Kept\n\nKept text.\n\n## Plugins\n\nA subsection stays.\n\n# Plugins (beta)\n\nRenamed stays.\n\n# plugins\n\nCase differs, stays.\n\n"
        );
        // A heading-like line inside a fence neither starts nor ends a section.
        let fenced = "# Kept\n\n```md\n# Plugins\n```\n\nText.\n";
        assert_eq!(remove_sections(fenced, &["# Plugins"]), fenced);
        // Plain text that merely mentions a title is not a heading.
        assert!(!has_section(
            "Follow the destructive actions policy.",
            DESTRUCTIVE_ACTIONS_TITLE
        ));
        assert!(!has_section(
            "#Destructive Actions",
            DESTRUCTIVE_ACTIONS_TITLE
        ));
    }

    #[test]
    fn destructive_actions_is_appended_once() {
        let mut instructions = "Base prompt.\n\n".to_string();
        append_destructive_actions(&mut instructions);
        assert_eq!(
            instructions,
            format!("Base prompt.\n\n{}", destructive_actions_section())
        );
        let composed = instructions.clone();
        append_destructive_actions(&mut instructions);
        assert_eq!(instructions, composed);
        // A prompt with its own section, at any level and in any case, keeps it.
        let mut own = "Base prompt.\n\n## DESTRUCTIVE ACTIONS\n\nOwn text.\n".to_string();
        append_destructive_actions(&mut own);
        assert_eq!(own, "Base prompt.\n\n## DESTRUCTIVE ACTIONS\n\nOwn text.");
    }

    #[tokio::test]
    async fn every_lane_sends_its_prompt_with_destructive_actions_exactly_once() {
        let lanes = [
            (
                "ordinary structured",
                RuntimeBaseInstructionsLane::default(),
            ),
            (
                "ordinary plain final",
                RuntimeBaseInstructionsLane {
                    plain_text_final: true,
                    ..Default::default()
                },
            ),
            (
                "ordinary plain write",
                RuntimeBaseInstructionsLane {
                    plain_text_final: true,
                    plain_text_write: true,
                    ..Default::default()
                },
            ),
            // Team plan workers and team planning run the ordinary lanes with a
            // different output schema.
            ("team plan worker", RuntimeBaseInstructionsLane::default()),
            (
                "MCP",
                RuntimeBaseInstructionsLane {
                    mcp: true,
                    ..Default::default()
                },
            ),
            (
                "shared browser",
                RuntimeBaseInstructionsLane {
                    mcp: true,
                    browser: true,
                    ..Default::default()
                },
            ),
            (
                "personal browser",
                RuntimeBaseInstructionsLane {
                    mcp: true,
                    browser: true,
                    ..Default::default()
                },
            ),
        ];
        for model in POLICY_MODELS {
            let upstream = template(&upstream_model(model)).to_string();
            for (lane_name, lane) in lanes {
                let context = format!("{model} / {lane_name}");
                let lane_instructions = runtime_base_instructions(lane, None);
                let (_home, mut config) = load_config(model, lane_instructions.clone(), "").await;
                apply_runtime_codex_policy(&mut config, lane.browser && lane.mcp, false)
                    .expect("apply runtime policy");
                let resolved = construct_model_info_offline(model, &config);
                pin_instructions_for_resolved_model(&mut config, &resolved);
                let effective = effective_instructions(&config);

                assert_destructive_actions_once(&effective, &context);
                match lane_instructions {
                    // Ordinary lanes keep the runtime's own non-interactive automation prompt,
                    // and the old file-editing rules are no longer added.
                    Some(own) => {
                        assert_eq!(
                            effective,
                            format!("{}\n\n{}", own.trim_end(), destructive_actions_section()),
                            "{context}"
                        );
                        assert_eq!(
                            section_count(&effective, "File editing constraints"),
                            0,
                            "{context}"
                        );
                    }
                    // Catalog lanes send upstream's prompt without the Codex-product sections,
                    // straight from the catalog entry (which child agents that switch models
                    // read too), not through a base-instructions override.
                    None => {
                        assert_eq!(config.base_instructions, None, "{context}");
                        assert_eq!(
                            effective,
                            compose_catalog_instructions(&upstream),
                            "{context}"
                        );
                        for removed in REMOVED_CATALOG_SECTIONS {
                            assert!(
                                !effective.lines().any(|line| line == *removed),
                                "{context}: {removed}"
                            );
                        }
                        // Only a prompt that has its own file-editing rules (Sol) carries them.
                        assert_eq!(
                            section_count(&effective, "File editing constraints"),
                            section_count(&upstream, "File editing constraints"),
                            "{context}"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn operator_base_instructions_and_unknown_models_carry_destructive_actions_once() {
        let lane = RuntimeBaseInstructionsLane::default();
        let custom = "Operator-provided base instructions.".to_string();
        let (_home, mut config) = load_config(
            "gpt-6-luna",
            runtime_base_instructions(lane, Some(custom.clone())),
            "",
        )
        .await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        assert_eq!(
            effective_instructions(&config),
            format!("{custom}\n\n{}", destructive_actions_section())
        );

        // An operator prompt with its own section keeps it instead of gaining a second one.
        let own = "Operator prompt.\n\n# Destructive actions\n\nOperator rules.";
        let (_home, mut config) = load_config(
            "gpt-5.6-sol",
            runtime_base_instructions(lane, Some(own.to_string())),
            "",
        )
        .await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        assert_eq!(effective_instructions(&config), own);

        // A model outside the catalog resolves to Codex's fallback prompt, which the catalog
        // policy cannot reach.
        let (_home, mut config) = load_config("byo-provider-model", None, "").await;
        apply_runtime_codex_policy(&mut config, true, false).expect("policy");
        let resolved = fallback_model(&config);
        let fallback = template(&resolved).to_string();
        assert!(!has_section(&fallback, DESTRUCTIVE_ACTIONS_TITLE));
        pin_instructions_for_resolved_model(&mut config, &resolved);
        let effective = effective_instructions(&config);
        assert_eq!(
            effective,
            format!(
                "{}\n\n{}",
                fallback.trim_end(),
                destructive_actions_section()
            )
        );
        assert_destructive_actions_once(&effective, "fallback");
    }

    #[tokio::test]
    async fn billing_pins_hold_when_no_context_window_is_configured() {
        for model in POLICY_MODELS {
            let (_home, mut config) = load_config(model, None, "").await;
            assert_eq!(config.model_context_window, None);
            apply_runtime_codex_policy(&mut config, false, false).expect("policy");
            assert_eq!(config.model_context_window, Some(MAX_BILLED_CONTEXT_WINDOW));
            let resolved = construct_model_info_offline(model, &config);
            let window = resolved.resolved_context_window().expect("window");
            assert!(window <= MAX_BILLED_CONTEXT_WINDOW, "{model}: {window}");
            let compact = resolved.auto_compact_token_limit().expect("auto-compact");
            assert!(compact <= MAX_BILLED_CONTEXT_WINDOW, "{model}: {compact}");
            assert_eq!(resolved.default_service_tier, None, "{model}");
        }
        // Upstream lets GPT-6 Luna grow beyond the billed window, and GPT-6 Sol defaults to the
        // paid priority tier; the loop above holds both at the standard tier and window. GPT-6.1
        // Sol names no default tier upstream, and the policy clears it either way.
        assert!(
            upstream_model("gpt-6-luna")
                .max_context_window
                .is_some_and(|window| window > MAX_BILLED_CONTEXT_WINDOW)
        );
        assert!(upstream_model("gpt-6-sol").default_service_tier.is_some());
    }

    #[tokio::test]
    async fn configured_context_windows_and_service_tiers_cannot_raise_billing() {
        let config_toml = r#"
model_context_window = 1000000
model_auto_compact_token_limit = 900000
service_tier = "priority"
[features]
fast_mode = true
ultrafast_mode = true
[features.multi_agent_v2]
expose_spawn_agent_service_tier = true
"#;
        let (_home, mut config) = load_config("gpt-6-luna", None, config_toml).await;
        assert_eq!(config.model_context_window, Some(1_000_000));
        assert!(config.service_tier.is_some());
        assert!(config.features.enabled(Feature::FastMode));
        assert!(config.features.enabled(Feature::UltrafastMode));
        assert!(config.multi_agent_v2.expose_spawn_agent_service_tier);
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        assert_eq!(config.model_context_window, Some(MAX_BILLED_CONTEXT_WINDOW));
        assert_eq!(
            config.model_auto_compact_token_limit,
            Some(MAX_BILLED_CONTEXT_WINDOW)
        );
        assert_eq!(config.service_tier, None);
        assert!(!config.features.enabled(Feature::FastMode));
        // An agent role's `service_tier = "ultrafast"` is honored only with this on.
        assert!(!config.features.enabled(Feature::UltrafastMode));
        assert!(!config.multi_agent_v2.expose_spawn_agent_service_tier);
        let resolved = construct_model_info_offline("gpt-6-luna", &config);
        assert_eq!(
            resolved.resolved_context_window(),
            Some(MAX_BILLED_CONTEXT_WINDOW)
        );

        // A smaller configured window is kept.
        let (_home, mut config) =
            load_config("gpt-6-luna", None, "model_context_window = 128000\n").await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        assert_eq!(config.model_context_window, Some(128_000));
    }

    #[tokio::test]
    async fn support_subscription_astra_ultra_resolves_to_xhigh_on_the_wire() {
        let slug = "gpt-6.3-astra";
        let (_home, mut config) = load_config(slug, None, "").await;
        config.model_reasoning_effort = Some(ReasoningEffort::Ultra);
        config.multi_agent_v2.expose_spawn_agent_model_overrides = true;
        config.agent_default_subagent_model = Some("other".to_string());
        config.agent_default_subagent_reasoning_effort = Some(ReasoningEffort::Low);
        apply_runtime_codex_policy(&mut config, false, false).unwrap();
        enforce_support_subscription(&mut config).unwrap();
        assert!(config.agent_default_subagent_model.is_none());
        assert!(config.agent_default_subagent_reasoning_effort.is_none());
        let model = construct_model_info_offline(slug, &config);
        assert_eq!(model.slug, slug);
        assert!(
            model
                .multi_agent_version
                .is_some_and(|version| version.uses_v2_runtime())
        );
        assert!(
            model
                .supported_reasoning_levels
                .iter()
                .any(|entry| entry.effort == ReasoningEffort::Ultra)
        );
        assert_eq!(
            model.resolve_reasoning_effort(ReasoningEffort::Ultra),
            ReasoningEffort::XHigh
        );
        assert!(!config.multi_agent_v2.expose_spawn_agent_model_overrides);
        assert!(!config.multi_agent_v2.expose_spawn_agent_service_tier);
        assert!(config.service_tier.is_none());
        config.model = Some("gpt-6.1-sol".into());
        assert!(enforce_support_subscription(&mut config).is_err());
        config.model = Some(slug.to_owned());
        config
            .model_catalog
            .as_mut()
            .unwrap()
            .models
            .iter_mut()
            .find(|model| model.slug == slug)
            .unwrap()
            .multi_agent_reasoning_effort = Some(ReasoningEffort::High);
        assert!(enforce_support_subscription(&mut config).is_err());
    }

    #[tokio::test]
    async fn persistent_uses_the_astra_wire_effort_without_inheriting_it_into_helpers() {
        let slug = crate::job_model::ASTRA_MODEL;
        let (_home, mut config) = load_config(slug, None, "").await;
        config.model_reasoning_effort = Some(ReasoningEffort::Persistent);
        config.agents_enabled = true;
        apply_runtime_codex_policy(&mut config, false, false).unwrap();
        let model = construct_model_info_offline(slug, &config);
        assert_eq!(
            model.supported_reasoning_levels,
            upstream_model(slug).supported_reasoning_levels
        );
        assert_eq!(
            model.resolve_reasoning_effort(ReasoningEffort::Persistent),
            ReasoningEffort::Custom("disabled".into())
        );
        let budget = model
            .model_messages
            .as_ref()
            .unwrap()
            .persistent_turn_budget
            .as_ref()
            .unwrap();
        assert_eq!(budget.budget_seconds, 86_400);
        assert_eq!(budget.refresh_interval_seconds, Some(43_200));
        assert!(budget.instructions.ends_with(PERSISTENT_LIMITS));
        assert!(!config.agents_enabled);
        assert!(!config.features.enabled(Feature::SleepTool));
        assert!(config.service_tier.is_none());
    }

    #[tokio::test]
    async fn the_worker_catalog_omits_only_the_unsupported_persistent_effort() {
        let slug = "gpt-6.3-astra";
        let upstream = upstream_model(slug);
        let mut expected = upstream.supported_reasoning_levels.clone();
        expected.retain(|level| level.effort != ReasoningEffort::Persistent);
        assert!(expected.len() < upstream.supported_reasoning_levels.len());
        for bounded in [false, true] {
            let (_home, mut config) = load_config(slug, None, "").await;
            apply_runtime_codex_policy(&mut config, bounded, false).unwrap();
            let resolved = construct_model_info_offline(slug, &config);
            assert_eq!(resolved.supported_reasoning_levels, expected);
            assert_eq!(
                resolved
                    .model_messages
                    .as_ref()
                    .unwrap()
                    .persistent_turn_budget,
                upstream
                    .model_messages
                    .as_ref()
                    .unwrap()
                    .persistent_turn_budget,
            );
            assert_eq!(
                resolved.default_reasoning_level,
                upstream.default_reasoning_level
            );
        }
    }

    #[test]
    fn a_custom_catalog_cannot_default_a_worker_to_persistent() {
        for remaining in [Some(ReasoningEffort::High), None] {
            let mut model = upstream_model("gpt-6.3-astra");
            model.default_reasoning_level = Some(ReasoningEffort::Persistent);
            model.supported_reasoning_levels.retain(|level| {
                level.effort == ReasoningEffort::Persistent
                    || Some(&level.effort) == remaining.as_ref()
            });
            let mut catalog = ModelsResponse {
                models: vec![model],
            };
            apply_model_catalog_policy(&mut catalog, false, false);
            assert_eq!(catalog.models[0].default_reasoning_level, remaining);
        }
    }

    #[tokio::test]
    async fn blocked_experimental_tools_leave_every_catalog_model() {
        assert!(
            ["send_user_message_async"]
                .iter()
                .all(|tool| upstream_model("gpt-6-luna")
                    .experimental_supported_tools
                    .iter()
                    .any(|listed| listed == tool)),
            "upstream GPT-6 Luna no longer advertises the blocked tools; revisit BLOCKED_MODEL_TOOLS"
        );
        let (_home, mut config) = load_config("gpt-6-luna", None, "").await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        let catalog = config.model_catalog.as_ref().expect("catalog");
        assert!(!catalog.models.is_empty());
        for model in &catalog.models {
            for tool in &model.experimental_supported_tools {
                assert!(
                    !BLOCKED_MODEL_TOOLS.contains(&tool.as_str()),
                    "{} still advertises {tool}",
                    model.slug
                );
            }
        }
        // `clock` follows upstream; the sleep half stays off, so it only reads the time.
        let luna = catalog
            .models
            .iter()
            .find(|model| model.slug == "gpt-6-luna")
            .expect("gpt-6-luna");
        assert!(
            luna.experimental_supported_tools
                .iter()
                .any(|tool| tool == "clock")
        );
        assert!(!config.features.enabled(Feature::SleepTool));
    }

    #[tokio::test]
    async fn native_subagent_limit_overrides_local_capacity_without_enabling_agents() {
        let (_home, mut config) = load_config(
            "gpt-6-luna", None,
            "[agents]\nmax_threads = 40\n[features.multi_agent_v2]\nenabled = true\nmax_concurrent_threads_per_session = 41\n",
        ).await;
        apply_native_subagent_limit(&mut config, None);
        assert_eq!(config.agent_max_threads, Some(40));
        assert_eq!(config.multi_agent_v2.max_concurrent_threads_per_session, 41);
        apply_runtime_codex_policy(&mut config, false, false).unwrap();
        apply_native_subagent_limit(
            &mut config,
            Some(NativeSubagentLimit::try_from(10).unwrap()),
        );
        assert_eq!(config.agent_max_threads, Some(10));
        assert_eq!(config.multi_agent_v2.max_concurrent_threads_per_session, 11);

        // The next job with a legacy controller must restore the default, even
        // when the previous job or a workspace config requested a larger limit.
        apply_native_subagent_limit(&mut config, Some(NativeSubagentLimit::default()));
        assert_eq!(config.agent_max_threads, Some(3));
        assert_eq!(config.multi_agent_v2.max_concurrent_threads_per_session, 4);

        apply_runtime_codex_policy(&mut config, true, false).unwrap();
        let restricted_features = config.features.clone();
        apply_native_subagent_limit(
            &mut config,
            Some(NativeSubagentLimit::try_from(64).unwrap()),
        );
        assert!(!config.agents_enabled);
        for feature in [Feature::Collab, Feature::MultiAgentV2, Feature::ShellTool] {
            assert_eq!(
                config.features.enabled(feature),
                restricted_features.enabled(feature)
            );
        }
        assert_eq!(config.agent_max_threads, Some(64));
        assert_eq!(config.multi_agent_v2.max_concurrent_threads_per_session, 65);
    }

    #[tokio::test]
    async fn bounded_turns_get_no_patch_tool_on_any_model() {
        for bounded in [false, true] {
            let (_home, mut config) = load_config("gpt-5.5", None, "").await;
            apply_runtime_codex_policy(&mut config, bounded, false).expect("policy");
            for slug in POLICY_MODELS {
                let resolved = construct_model_info_offline(slug, &config);
                if bounded {
                    assert_eq!(resolved.apply_patch_tool_type, None, "{slug}");
                } else {
                    assert_eq!(
                        resolved.apply_patch_tool_type,
                        upstream_model(slug).apply_patch_tool_type,
                        "{slug}"
                    );
                }
            }
        }
        // The ordinary lanes keep upstream's patch tool, which the bounded ones lose.
        assert!(upstream_model("gpt-5.5").apply_patch_tool_type.is_some());
    }

    #[tokio::test]
    async fn bounded_turns_block_host_reads_and_environment_discovery_from_config_or_catalog() {
        let config_toml = r#"
[features]
host_skills_read = true
pathless_host_skills = true
reuse_executor_config_for_mcp = true
"#;
        for bounded in [false, true] {
            let (_home, mut config) = load_config("gpt-6-luna", None, config_toml).await;
            let mut catalog = codex_models_manager::bundled_models_response().expect("catalog");
            for model in &mut catalog.models {
                // Both metadata fields can expose capabilities independently of feature pins.
                model.pathless_host_skills = Some(true);
                model.defer_environment_context = true;
            }
            config.model_catalog = Some(catalog);
            apply_runtime_codex_policy(&mut config, bounded, false).expect("policy");
            for feature in [
                Feature::HostSkillsRead,
                Feature::PathlessHostSkills,
                Feature::ReuseExecutorConfigForMcp,
            ] {
                assert_eq!(config.features.enabled(feature), !bounded, "{feature:?}");
            }
            for slug in POLICY_MODELS {
                let resolved = construct_model_info_offline(slug, &config);
                assert_eq!(resolved.pathless_host_skills, Some(!bounded), "{slug}");
                assert_eq!(resolved.defer_environment_context, !bounded, "{slug}");
            }
        }
    }

    #[tokio::test]
    async fn runtime_keeps_full_exec_declarations_when_upstream_enables_granular_updates() {
        assert!(Feature::IncrementalExecTools.default_enabled());
        for bounded in [false, true] {
            let (_home, mut config) = load_config(
                "gpt-6-luna",
                None,
                "[features]\nincremental_tools = true\nincremental_exec_tools = true\n",
            )
            .await;
            assert!(config.features.enabled(Feature::IncrementalExecTools));
            apply_runtime_codex_policy(&mut config, bounded, false).expect("policy");
            assert!(!config.features.enabled(Feature::IncrementalExecTools));
            assert!(config.features.enabled(Feature::IncrementalTools));
            assert_eq!(
                construct_model_info_offline("gpt-6-luna", &config).tool_mode,
                Some(ToolMode::CodeModeOnly)
            );
        }
    }

    #[tokio::test]
    async fn astra_uses_the_runtime_catalog_and_preserves_explicit_max() {
        for slug in ["gpt-6-astra", "gpt-6.3-astra"] {
            let (_home, mut config) = load_config(slug, None, "").await;
            config.model_reasoning_effort = Some(ReasoningEffort::Max);
            apply_runtime_codex_policy(&mut config, false, false).expect("policy");
            let model = codex_models_manager::test_support::construct_model_info_offline_for_tests(
                slug,
                &config.to_models_manager_config(),
            );
            assert_eq!(
                model.origin,
                codex_models_manager::ModelOrigin::ExplicitConfig
            );
            assert_eq!(model.slug, slug);
            assert_eq!(model.tool_mode, Some(ToolMode::CodeModeOnly));
            assert!(
                model
                    .multi_agent_version
                    .is_some_and(|v| v.uses_v2_runtime())
            );
            let effort = config.model_reasoning_effort.expect("explicit effort");
            assert_eq!(effort, ReasoningEffort::Max);
            assert!(
                model
                    .supported_reasoning_levels
                    .iter()
                    .any(|entry| entry.effort == effort)
            );
            assert_eq!(model.resolve_reasoning_effort(effort), ReasoningEffort::Max);
        }
    }

    #[tokio::test]
    async fn upstream_multi_agent_version_and_code_mode_stay_as_shipped() {
        // Owner decision (Sep 30): take upstream's multi-agent v2 for GPT-6 Luna.
        let (_home, mut config) = load_config("gpt-6-luna", None, "").await;
        apply_runtime_codex_policy(&mut config, false, false).expect("policy");
        for slug in POLICY_MODELS {
            let upstream = upstream_model(slug);
            let resolved = construct_model_info_offline(slug, &config);
            assert_eq!(resolved.multi_agent_version, upstream.multi_agent_version);
            assert_eq!(resolved.tool_mode, upstream.tool_mode);
        }
        assert_eq!(
            construct_model_info_offline("gpt-6-luna", &config).tool_mode,
            Some(ToolMode::CodeModeOnly)
        );
    }

    #[tokio::test]
    async fn feature_pins_hold_on_every_lane_even_against_config_files() {
        let config_toml = r#"
[features]
sleep_tool = true
respect_system_proxy = true
system_proxy_fallback = true
shell_snapshot = true
shell_snapshot_v2 = true
current_time_reminder = true
code_mode_host = false
shell_tool = true
apps = true
unbounded_connection_retries = true
wake_on_agent_messages = true
mcp_connection_sharing = true
runtime_agent_instances = true
config_tools = true
chatgpt_account_switching = true
background_paginated_rollout_migration = true
local_thread_store_compression = true
rollout_image_blobs = true
realtime_frames_local = true
[features.send_message_to_user_async]
root_agent = true
subagents = true
direct_only = false
"#;
        for bounded_browser in [false, true] {
            let (_home, mut config) = load_config("gpt-6-luna", None, config_toml).await;
            assert!(config.features.subagent_async_messages_enabled);
            apply_runtime_codex_policy(&mut config, bounded_browser, false).expect("policy");
            assert!(!config.features.subagent_async_messages_enabled);
            for feature in [
                Feature::SendMessageToUserAsync,
                Feature::ConfigTools,
                Feature::RuntimeAgentInstances,
                Feature::ChatgptAccountSwitching,
                Feature::BackgroundPaginatedRolloutMigration,
                Feature::LocalThreadStoreCompression,
                Feature::RolloutImageBlobs,
                Feature::RealtimeFramesLocal,
                Feature::ShellSnapshotV2,
            ] {
                assert!(!config.features.enabled(feature), "{feature:?}");
            }
            assert!(!config.respect_system_proxy);
            for spec in FEATURES {
                match pinned_value(spec.id, bounded_browser, false) {
                    Some(enabled) => {
                        assert_eq!(config.features.enabled(spec.id), enabled, "{}", spec.key)
                    }
                    None => {}
                }
            }
            assert!(config.features.enabled(Feature::CodeModeHost));
            assert!(!config.features.enabled(Feature::UnboundedConnectionRetries));
            assert!(!config.features.enabled(Feature::WakeOnAgentMessages));
            assert!(!config.features.enabled(Feature::McpConnectionSharing));
            // Upstream multi-agent v2 stays on ordinary lanes; browser turns get no child agents.
            assert_eq!(config.agents_enabled, !bounded_browser);
            assert_eq!(
                config.features.enabled(Feature::ShellTool),
                !bounded_browser
            );
            assert_eq!(config.features.enabled(Feature::Apps), !bounded_browser);
            // Codex forces unified exec on; a bounded browser turn is kept off
            // shell tools by ShellTool and by selecting no environment.
            assert!(config.features.enabled(Feature::UnifiedExec));
        }
    }

    /// The runtime's stdio MCP servers (the provider broker and both browsers) get a 2025-06-18
    /// `initialize`: Codex starts with the 2026-07-28 handshake only when `mcp_20260728` is on
    /// (off by default, and the runtime sets no `CODEX_MCP_PROTOCOL_VERSION`), and probes a stdio
    /// server with 2026-07-28 discovery only under `mcp_connection_sharing`, which stays off.
    #[tokio::test]
    async fn stdio_mcp_servers_get_the_2025_06_18_handshake() {
        use codex_rmcp_client::McpProtocolMode;
        for bounded in [false, true] {
            let (_home, mut config) = load_config("gpt-6-luna", None, "").await;
            apply_runtime_codex_policy(&mut config, bounded, false).expect("policy");
            assert_eq!(
                config.mcp_protocol_mode(),
                McpProtocolMode::Legacy,
                "bounded={bounded}"
            );
            assert!(!config.features.enabled(Feature::McpConnectionSharing));
        }
    }

    /// A run's developer text reaches the model only through the run's own World State section,
    /// which a resumed thread is given again whenever it changes. A config file's
    /// `developer_instructions` would instead start a thread as text no later run can change.
    #[tokio::test]
    async fn a_config_files_developer_instructions_never_reach_a_thread() {
        for bounded in [false, true] {
            let (_home, mut config) = load_config(
                "gpt-6-luna",
                None,
                "developer_instructions = \"Text from a config file.\"\n",
            )
            .await;
            assert_eq!(
                config.developer_instructions.as_deref(),
                Some("Text from a config file."),
                "the config file sets it before the policy runs"
            );
            apply_runtime_codex_policy(&mut config, bounded, false).expect("policy");
            assert_eq!(config.developer_instructions, None, "bounded={bounded}");
        }
    }

    /// Local files and legacy flags cannot authorize search. A verified ChatGPT grant enables
    /// live retrieval only on ordinary turns; bounded broker lanes retain their narrow tools.
    /// The run's commands carry the mark of that search exactly when the mode is live, never
    /// from a local setting, nor from a config file that sets the mark itself.
    #[tokio::test]
    async fn native_search_requires_controller_authority_and_an_unbounded_turn() {
        for local_setting in [
            "web_search = \"live\"\n",
            "web_search = \"indexed\"\n[features]\nweb_search_indexed_default = true\n",
            "web_search = \"disabled\"\n",
            "[features]\nweb_search_request = true\nweb_search_cached = true\nstandalone_web_search = true\n",
            "[features]\nprefer_search_mcp = true\n",
            "web_search = \"live\"\n[shell_environment_policy.set]\nINSTAFY_TURN_AI_WEB_SEARCH = \"1\"\n",
        ] {
            for native_search in [false, true] {
                for bounded in [false, true] {
                    let (_home, mut config) = load_config("gpt-6-luna", None, local_setting).await;
                    config.model_provider.name = "Custom proxy".into();
                    config.model_provider.supports_standalone_web_search = !native_search;
                    config.model_providers.insert(
                        config.model_provider_id.clone(),
                        config.model_provider.clone(),
                    );
                    apply_runtime_codex_policy(&mut config, bounded, native_search)
                        .expect("policy");
                    let allowed = native_search && !bounded;
                    assert_eq!(
                        config.web_search_mode.value(),
                        if allowed {
                            WebSearchMode::Live
                        } else {
                            WebSearchMode::Disabled
                        },
                        "native_search={native_search}, bounded={bounded}, local={local_setting}"
                    );
                    assert_eq!(config.use_search_mcp, Some(false));
                    assert_eq!(config.features.enabled(Feature::WebSearchRequest), allowed);
                    assert_eq!(
                        config.model_provider.supports_standalone_web_search,
                        allowed
                    );
                    assert_eq!(
                        config.model_providers[&config.model_provider_id]
                            .supports_standalone_web_search,
                        allowed
                    );
                    assert!(!config.features.enabled(Feature::WebSearchCached));
                    assert!(!config.features.enabled(Feature::WebSearchIndexedDefault));
                    assert!(!config.features.enabled(Feature::StandaloneWebSearch));
                    assert!(!config.features.enabled(Feature::PreferSearchMcp));
                    if bounded {
                        assert!(!config.agents_enabled);
                    }
                    let policy = &config.permissions.shell_environment_policy;
                    let marks: Vec<(&str, &str)> = policy
                        .r#set
                        .iter()
                        .filter(|(key, _)| key.eq_ignore_ascii_case(AI_WEB_SEARCH_ENV))
                        .map(|(key, value)| (key.as_str(), value.as_str()))
                        .collect();
                    assert_eq!(
                        marks,
                        if allowed {
                            vec![(AI_WEB_SEARCH_ENV, "1")]
                        } else {
                            Vec::new()
                        },
                        "native_search={native_search}, bounded={bounded}, local={local_setting}"
                    );
                    assert!(
                        policy
                            .exclude
                            .iter()
                            .any(|pattern| pattern.matches(AI_WEB_SEARCH_ENV)),
                        "native_search={native_search}, bounded={bounded}, local={local_setting}"
                    );
                }
            }
        }
    }

    /// Only the commands of a run that has the AI's own web search carry its mark, which
    /// `instafy web search` reads to point a turn with no search key to that search. A run
    /// without it (a routing step, a browser turn, a run that leaves search off, a job whose grant
    /// has none) passes no mark on, also when the machine, the space or a config file set one.
    #[test]
    fn only_a_run_that_has_the_ais_own_search_marks_its_commands() {
        use codex_protocol::shell_environment::create_env_from_vars;

        let inherited = |mark: Option<&str>| {
            let mut vars = vec![("PATH".to_string(), "/usr/bin".to_string())];
            if let Some(mark) = mark {
                vars.push((AI_WEB_SEARCH_ENV.to_string(), mark.to_string()));
                vars.push((AI_WEB_SEARCH_ENV.to_lowercase(), mark.to_string()));
            }
            vars
        };
        for mark in [None, Some("1"), Some("0")] {
            let mut policy = ShellEnvironmentPolicy::default();
            policy
                .r#set
                .insert(AI_WEB_SEARCH_ENV.to_lowercase(), "1".to_string());
            mark_commands_of_a_run_that_searches(&mut policy, true);
            let child = create_env_from_vars(inherited(mark), &policy, None);
            let marks = child
                .iter()
                .filter(|(key, _)| key.eq_ignore_ascii_case(AI_WEB_SEARCH_ENV))
                .collect::<Vec<_>>();
            assert_eq!(
                marks,
                [(&AI_WEB_SEARCH_ENV.to_string(), &"1".to_string())],
                "{mark:?}"
            );

            let mut policy = ShellEnvironmentPolicy::default();
            policy
                .r#set
                .insert(AI_WEB_SEARCH_ENV.to_lowercase(), "1".to_string());
            mark_commands_of_a_run_that_searches(&mut policy, false);
            let child = create_env_from_vars(inherited(mark), &policy, None);
            assert!(
                !child
                    .keys()
                    .any(|key| key.eq_ignore_ascii_case(AI_WEB_SEARCH_ENV)),
                "{mark:?}: {child:?}"
            );
            assert_eq!(child.get("PATH").map(String::as_str), Some("/usr/bin"));
        }
        // The name the command reads (`packages/instafy-cli/src/web-search.ts`).
        assert_eq!(AI_WEB_SEARCH_ENV, "INSTAFY_TURN_AI_WEB_SEARCH");
    }

    #[test]
    fn bounded_browser_disables_code_mode_features_but_not_the_host() {
        // CodeModeOnly implies CodeMode, so both must go in one update.
        let mut features = ManagedFeatures::default();
        let mut next = features.get().clone();
        next.enable(Feature::CodeModeOnly);
        next.enable(Feature::CodeMode);
        features.set(next).expect("enable code mode");
        apply_feature_policy(&mut features, true, false).expect("bounded browser policy");
        assert!(!features.enabled(Feature::CodeModeOnly));
        assert!(!features.enabled(Feature::CodeMode));
        assert!(features.enabled(Feature::CodeModeHost));
        assert!(!features.enabled(Feature::ViewImage));
        assert!(!features.enabled(Feature::SleepTool));
    }

    #[test]
    fn every_listed_feature_has_a_policy() {
        // The exhaustive match already enforces this at compile time; this keeps
        // the forced values visible in test output.
        let forced: Vec<_> = FEATURES
            .iter()
            .filter(|spec| feature_pin(spec.id) != FeaturePin::Upstream)
            .map(|spec| (spec.key, feature_pin(spec.id)))
            .collect();
        for key in [
            "fast_mode",
            "ultrafast_mode",
            "sleep_tool",
            "wake_on_agent_messages",
            "mcp_connection_sharing",
            "respect_system_proxy",
            "system_proxy_fallback",
            "shell_snapshot",
            "code_mode_host",
            "shell_tool",
            "view_image",
            "unbounded_connection_retries",
        ] {
            assert!(forced.iter().any(|(forced, _)| *forced == key), "{key}");
        }
    }
}
