//! Execution evidence for routing requirements. Classification never grants a
//! tool permission, and a command receipt is not proof that its answer is correct.
use super::{JobMessage, RoutingPreObservation, split_routing_pre_observation_command};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoutingEvidenceRequirements {
    pub(super) context_retrieval: bool,
    pub(super) command_observation: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoutingEvidenceProgress {
    pub(super) context_retrieval: bool,
    pub(super) command_observation: bool,
}

impl RoutingEvidenceRequirements {
    pub(super) fn requires_any(self) -> bool {
        self.context_retrieval || self.command_observation
    }

    pub(super) fn fulfilled(self, progress: RoutingEvidenceProgress) -> bool {
        (!self.context_retrieval || progress.context_retrieval)
            && (!self.command_observation || progress.command_observation)
    }
}

impl RoutingEvidenceProgress {
    pub(super) fn merge(self, other: Self) -> Self {
        Self {
            context_retrieval: self.context_retrieval || other.context_retrieval,
            command_observation: self.command_observation || other.command_observation,
        }
    }
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RoutingEvidenceReceipts {
    successful_direct_lookups: u32,
    successful_chain_lookups: u32,
    accepted_sequential_lookups: u32,
    successful_observations: u32,
    rejected_commands: u32,
    unsupported_shape_commands: u32,
    unsupported_leaf_commands: u32,
    no_proven_read_commands: u32,
    invalid_receipts: u32,
    failed_or_incomplete_commands: u32,
    successful_pre_observations: u32,
    rejection_reasons: RoutingEvidenceRejectionReasons,
}

/// A single fixed reason is assigned by the recognizer to each rejected receipt.
/// These are diagnostic categories, never retained shell text or AST node names.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RoutingEvidenceRejectionReasons {
    shell_wrapper: u32,
    shell_syntax: u32,
    redirection: u32,
    dynamic_syntax: u32,
    control_flow: u32,
    command_bound: u32,
    literal_arguments: u32,
    leaf_program: u32,
    leaf_arguments: u32,
    compound_read: u32,
    no_proven_read: u32,
}

impl RoutingEvidenceRejectionReasons {
    fn merge(mut self, other: Self) -> Self {
        macro_rules! add {
            ($($field:ident),+ $(,)?) => {$({
                self.$field = self.$field.saturating_add(other.$field);
            })+};
        }
        add!(
            shell_wrapper,
            shell_syntax,
            redirection,
            dynamic_syntax,
            control_flow,
            command_bound,
            literal_arguments,
            leaf_program,
            leaf_arguments,
            compound_read,
            no_proven_read
        );
        self
    }
}

/// The evidence a running turn still lacks, read from its events as they come, command by
/// command as the check at the run's end reads them ([`routing_evidence_with_receipts`]).
#[derive(Clone, Copy)]
pub(super) struct AwaitedEvidence {
    required: RoutingEvidenceRequirements,
    observed: RoutingEvidenceProgress,
}

impl AwaitedEvidence {
    /// `None` for a turn that needs none, or that had it before its run began.
    pub(super) fn new(
        required: RoutingEvidenceRequirements,
        observed: RoutingEvidenceProgress,
    ) -> Option<Self> {
        (!required.fulfilled(observed)).then_some(Self { required, observed })
    }

    /// Whether the turn has all of it with this event.
    pub(super) fn complete_with(&mut self, event: &serde_json::Value) -> bool {
        let steps = super::extract_codex_messages(std::slice::from_ref(event));
        self.observed = self.observed.merge(routing_evidence_progress(None, &steps));
        self.required.fulfilled(self.observed)
    }
}

impl RoutingEvidenceReceipts {
    /// Merge separately recognized attempts: execution item IDs are only unique
    /// within one attempt, so concatenating raw messages can lose earlier proof.
    pub(super) fn merge(mut self, other: Self) -> Self {
        macro_rules! add {
            ($($field:ident),+ $(,)?) => {$({
                self.$field = self.$field.saturating_add(other.$field);
            })+};
        }
        add!(
            successful_direct_lookups,
            successful_chain_lookups,
            accepted_sequential_lookups,
            successful_observations,
            rejected_commands,
            unsupported_shape_commands,
            unsupported_leaf_commands,
            no_proven_read_commands,
            invalid_receipts,
            failed_or_incomplete_commands,
            successful_pre_observations
        );
        self.rejection_reasons = self.rejection_reasons.merge(other.rejection_reasons);
        self
    }
}

pub(super) fn routing_evidence_progress(
    pre_observation: Option<&RoutingPreObservation>,
    messages: &[JobMessage],
) -> RoutingEvidenceProgress {
    routing_evidence_with_receipts(pre_observation, messages).0
}

/// The same recognizer supplies both evidence and content-free diagnostics.
/// Prefer the final lifecycle receipt per item ID; begin events are not failures
/// once a completed receipt for that execution is present.
pub(super) fn routing_evidence_with_receipts(
    pre_observation: Option<&RoutingPreObservation>,
    messages: &[JobMessage],
) -> (RoutingEvidenceProgress, RoutingEvidenceReceipts) {
    let mut progress = RoutingEvidenceProgress::default();
    let mut receipts = RoutingEvidenceReceipts::default();
    if let Some(observation) = pre_observation
        && !observation.timed_out
        && observation.exit_code == Some(0)
    {
        progress.command_observation = true;
        receipts.successful_pre_observations = 1;
    }
    let is_command = |message: &JobMessage| {
        message
            .message_type
            .as_deref()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("command_execution"))
            // Production also emits this host observation as a progress message.
            // Its authoritative result above must be counted only once.
            && !(pre_observation.is_some()
                && message.metadata.as_ref().is_some_and(|metadata| {
                    metadata["source"] == "routing_pre_observation"
                }))
    };
    fn item_id(message: &JobMessage) -> Option<&str> {
        message
            .metadata
            .as_ref()
            .and_then(|v| v["itemId"].as_str())
            .filter(|id| !id.is_empty())
    }
    let mut latest = std::collections::HashMap::new();
    for (index, message) in messages
        .iter()
        .enumerate()
        .filter(|(_, message)| is_command(message))
    {
        if let Some(id) = item_id(message) {
            latest.insert(id, index);
        }
    }
    for (index, message) in messages
        .iter()
        .enumerate()
        .filter(|(_, message)| is_command(message))
    {
        if item_id(message).is_some_and(|id| latest.get(id) != Some(&index)) {
            continue;
        }
        let Some(metadata) = message.metadata.as_ref() else {
            receipts.invalid_receipts = receipts.invalid_receipts.saturating_add(1);
            continue;
        };
        if metadata["status"] != "completed"
            || metadata["exitCode"].as_i64() != Some(0)
            || metadata["timedOut"] == true
        {
            receipts.failed_or_incomplete_commands =
                receipts.failed_or_incomplete_commands.saturating_add(1);
            continue;
        }
        let Some(argv) = receipt_argv(metadata) else {
            receipts.invalid_receipts = receipts.invalid_receipts.saturating_add(1);
            continue;
        };
        let args = argv.iter().map(String::as_str).collect::<Vec<_>>();
        if !bounded_command_argv(&args) {
            receipts.invalid_receipts = receipts.invalid_receipts.saturating_add(1);
            continue;
        }
        let (observed, proof) = match classify_command(&args) {
            Ok(classified) => classified,
            Err(reason) => {
                receipts.rejected_commands = receipts.rejected_commands.saturating_add(1);
                reason.record(&mut receipts);
                continue;
            }
        };
        if observed.context_retrieval {
            let count = match proof {
                CommandProof::Single => &mut receipts.successful_direct_lookups,
                CommandProof::AndChain => &mut receipts.successful_chain_lookups,
                CommandProof::SequentialSuffix => &mut receipts.accepted_sequential_lookups,
            };
            *count = count.saturating_add(1);
        }
        if observed.command_observation {
            receipts.successful_observations = receipts.successful_observations.saturating_add(1);
        }
        progress = progress.merge(observed);
    }
    (progress, receipts)
}

/// A receipt's exact argv. Malformed present argv never falls back to a
/// plausible display string.
fn receipt_argv(metadata: &serde_json::Value) -> Option<Vec<String>> {
    match metadata.get("commandArgv") {
        Some(value) => value
            .as_array()
            .filter(|values| values.len() <= 128)
            .and_then(|values| {
                values
                    .iter()
                    .map(serde_json::Value::as_str)
                    .collect::<Option<Vec<_>>>()
            })
            .map(|args| args.into_iter().map(str::to_owned).collect::<Vec<_>>()),
        None => metadata["command"]
            .as_str()
            .and_then(split_routing_pre_observation_command),
    }
}

/// Whether the model's own commands ran a program beyond literal output, such
/// as `echo`, `printf`, `yes`, `true` or `cd`, and fed by no here-document.
/// Unlike evidence, an unsupported shape still counts: this says a program
/// really ran, not that a read was proven. A program whose name is not literal
/// text does not count. With `require_success` only completed exit-0 receipts
/// count; otherwise any receipt with an exit code does, so a `grep` that
/// matched nothing (exit 1) still ran. The host's routing pre-observation is
/// never the model's own command.
pub(super) fn ran_program_beyond_literal_output(
    messages: &[JobMessage],
    require_success: bool,
) -> bool {
    messages.iter().any(|message| {
        message
            .message_type
            .as_deref()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("command_execution"))
            && message.metadata.as_ref().is_some_and(|metadata| {
                metadata["source"] != "routing_pre_observation"
                    && metadata["exitCode"].as_i64().is_some_and(|exit_code| {
                        !require_success
                            || (exit_code == 0
                                && metadata["status"] == "completed"
                                && metadata["timedOut"] != true)
                    })
                    && receipt_argv(metadata).is_some_and(|argv| {
                        executes_program_beyond_literal_output(
                            &argv.iter().map(String::as_str).collect::<Vec<_>>(),
                        )
                    })
            })
    })
}

fn executes_program_beyond_literal_output(argv: &[&str]) -> bool {
    if !bounded_command_argv(argv) {
        return false;
    }
    if !shell_program(argv[0]) {
        return program_name(argv[0]).is_some_and(|program| !literal_output_program(program));
    }
    let [shell, flag, script] = argv else {
        return false;
    };
    if !matches!(program_name(shell), Some("sh" | "bash" | "zsh")) || !matches!(*flag, "-c" | "-lc")
    {
        return false;
    }
    let Some(tree) = codex_shell_command::bash::try_parse_shell(script) else {
        return false;
    };
    if tree.root_node().has_error() {
        return false;
    }
    let mut ran = false;
    // Only a pipeline's first stage counts: later stages may only reshape
    // what it printed, as `head` does to `printf` output.
    let mut stack = vec![(tree.root_node(), true)];
    while let Some((node, counts)) = stack.pop() {
        match node.kind() {
            // `cat <<EOF` prints whatever the script supplies.
            "heredoc_redirect" | "herestring_redirect" => return false,
            "command" if counts => {
                ran |= node
                    .child_by_field_name("name")
                    .and_then(|name| script.get(name.byte_range()))
                    .filter(|name| {
                        !name.contains(['$', '`', '\\', '"', '\'', '*', '?', '[', '{', '~', '='])
                    })
                    .filter(|name| !shell_program(name))
                    .and_then(program_name)
                    .is_some_and(|program| !literal_output_program(program));
            }
            _ => {}
        }
        let pipeline = node.kind() == "pipeline";
        let mut cursor = node.walk();
        let mut first_stage = true;
        for child in node.children(&mut cursor) {
            let later_stage = pipeline && child.is_named() && !std::mem::take(&mut first_stage);
            stack.push((child, counts && !later_stage));
        }
    }
    ran
}

/// Builtins and utilities whose output is only their own literal arguments, or
/// nothing at all.
fn literal_output_program(program: &str) -> bool {
    matches!(
        program,
        "echo"
            | "printf"
            | "yes"
            | "true"
            | "false"
            | ":"
            | "cd"
            | "sleep"
            | "seq"
            | "expr"
            | "test"
            | "exit"
            | "set"
            | "unset"
            | "export"
            | "read"
    )
}

/// Recognize executed lookup shapes, never stdout or a model's claim about an
/// execution. Legacy strings retain their conservative single-command parser.
#[cfg(test)]
fn is_context_recovery_cli_lookup_command(command: &str) -> bool {
    let Some(tokens) = split_routing_pre_observation_command(command) else {
        return false;
    };
    classify_command(&tokens.iter().map(String::as_str).collect::<Vec<_>>())
        .is_ok_and(|(progress, _)| progress.context_retrieval)
}

fn program_name(program: &str) -> Option<&str> {
    if !std::path::Path::new(program).is_absolute() && program.contains(['/', '\\']) {
        return None;
    }
    std::path::Path::new(program).file_name()?.to_str()
}
fn shell_program(program: &str) -> bool {
    matches!(
        program_name(program),
        Some(
            "sh" | "bash"
                | "zsh"
                | "fish"
                | "pwsh"
                | "powershell"
                | "cmd"
                | "env"
                | "sudo"
                | "eval"
                | "exec"
        )
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RejectedCommand {
    ShellWrapper,
    ShellSyntax,
    Redirection,
    DynamicSyntax,
    ControlFlow,
    CommandBound,
    LiteralArguments,
    LeafProgram,
    LeafArguments,
    CompoundRead,
    NoProvenRead,
}

impl RejectedCommand {
    fn record(self, receipts: &mut RoutingEvidenceReceipts) {
        let coarse = match self {
            Self::ShellWrapper
            | Self::ShellSyntax
            | Self::Redirection
            | Self::DynamicSyntax
            | Self::ControlFlow
            | Self::CommandBound
            | Self::LiteralArguments => &mut receipts.unsupported_shape_commands,
            Self::LeafProgram | Self::LeafArguments | Self::CompoundRead => {
                &mut receipts.unsupported_leaf_commands
            }
            Self::NoProvenRead => &mut receipts.no_proven_read_commands,
        };
        *coarse = coarse.saturating_add(1);
        let reasons = &mut receipts.rejection_reasons;
        let detail = match self {
            Self::ShellWrapper => &mut reasons.shell_wrapper,
            Self::ShellSyntax => &mut reasons.shell_syntax,
            Self::Redirection => &mut reasons.redirection,
            Self::DynamicSyntax => &mut reasons.dynamic_syntax,
            Self::ControlFlow => &mut reasons.control_flow,
            Self::CommandBound => &mut reasons.command_bound,
            Self::LiteralArguments => &mut reasons.literal_arguments,
            Self::LeafProgram => &mut reasons.leaf_program,
            Self::LeafArguments => &mut reasons.leaf_arguments,
            Self::CompoundRead => &mut reasons.compound_read,
            Self::NoProvenRead => &mut reasons.no_proven_read,
        };
        *detail = detail.saturating_add(1);
    }
}

fn rejected_shell_node(kind: &str) -> RejectedCommand {
    match kind {
        "redirected_statement"
        | "file_redirect"
        | "file_descriptor"
        | "heredoc_redirect"
        | "herestring_redirect"
        | "heredoc_body"
        | "heredoc_start"
        | "heredoc_end"
        | "<"
        | ">"
        | ">>"
        | "<<"
        | "<<<"
        | "<&"
        | ">&"
        | "&>"
        | "&>>"
        | ">|" => RejectedCommand::Redirection,
        "variable_assignment"
        | "variable_assignments"
        | "declaration_command"
        | "expansion"
        | "simple_expansion"
        | "command_substitution"
        | "process_substitution"
        | "arithmetic_expansion"
        | "brace_expression"
        | "ansi_c_string"
        | "string_expansion" => RejectedCommand::DynamicSyntax,
        _ => RejectedCommand::ControlFlow,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommandProof {
    Single,
    AndChain,
    SequentialSuffix,
}

struct LiteralCommands {
    commands: Vec<Vec<String>>,
    final_segment_start: usize,
    /// `piped[i]`: leaf `i` is a later pipeline stage that reads the previous
    /// leaf's output. Without pipefail, exit zero proves only the last stage.
    piped: Vec<bool>,
}

/// Exit zero proves every leaf in the final flat AND segment succeeded. A
/// semicolon/newline starts a new segment and discards any success claim about
/// earlier leaves. The entire script still has to be structurally and leaf-safe;
/// auto-approval safety is not, by itself, execution evidence.
fn literal_commands(argv: &[&str]) -> Result<LiteralCommands, RejectedCommand> {
    if !bounded_command_argv(argv) {
        return Err(RejectedCommand::CommandBound);
    }
    if !shell_program(argv[0]) {
        return Ok(LiteralCommands {
            commands: vec![argv.iter().map(|s| (*s).to_owned()).collect()],
            final_segment_start: 0,
            piped: vec![false],
        });
    }
    if argv.len() != 3
        || !matches!(program_name(argv[0]), Some("sh" | "bash" | "zsh"))
        || !matches!(argv[1], "-c" | "-lc")
    {
        return Err(RejectedCommand::ShellWrapper);
    }
    let script = argv[2];
    if script.contains('<')
        && let Some(command) = literal_stdin_read(script)
    {
        return Ok(LiteralCommands {
            commands: vec![command],
            final_segment_start: 0,
            piped: vec![false],
        });
    }
    let tree =
        codex_shell_command::bash::try_parse_shell(script).ok_or(RejectedCommand::ShellSyntax)?;
    if tree.root_node().has_error() {
        return Err(RejectedCommand::ShellSyntax);
    }
    let mut stack = vec![tree.root_node()];
    let mut commands = 0usize;
    let mut command_sources = Vec::new();
    // Comments and accepted stderr redirects: spans between leaves that are
    // neither operators nor part of any leaf.
    let mut ignored = Vec::new();
    // Accepted `2>/dev/null` spans, a subset of `ignored`.
    let mut discarded_stderr = Vec::<std::ops::Range<usize>>::new();
    while let Some(node) = stack.pop() {
        if node.is_named()
            && !matches!(
                node.kind(),
                "program"
                    | "comment"
                    | "list"
                    | "pipeline"
                    | "redirected_statement"
                    | "command"
                    | "command_name"
                    | "word"
                    | "string"
                    | "string_content"
                    | "raw_string"
                    | "number"
                    | "concatenation"
            )
        {
            return Err(rejected_shell_node(node.kind()));
        }
        if !node.is_named()
            && !matches!(node.kind(), "&&" | ";" | "|" | "\"" | "'")
            && !node.kind().trim().is_empty()
        {
            return Err(rejected_shell_node(node.kind()));
        }
        if node.kind() == "redirected_statement" {
            // Literal commands whose only redirects send stderr to /dev/null
            // or to stdout. Their stdout, the observed output, stays where it
            // was; every other redirect could write or replace it. The parser
            // attaches a trailing redirect to a whole list or pipeline, and
            // the body is checked like any other node once it is popped.
            let mut body = None;
            let mut cursor = node.walk();
            for child in node.children(&mut cursor) {
                let stderr_only = || {
                    let mut operators = child.walk();
                    let operators = child
                        .children(&mut operators)
                        .filter(|operator| !operator.is_named())
                        .map(|operator| operator.kind())
                        .collect::<Vec<_>>();
                    let descriptor = child
                        .child_by_field_name("descriptor")
                        .and_then(|descriptor| script.get(descriptor.byte_range()));
                    let destination =
                        child
                            .child_by_field_name("destination")
                            .and_then(|destination| {
                                Some((destination.kind(), script.get(destination.byte_range())?))
                            });
                    // Some(true): stderr is discarded; Some(false): it joins stdout.
                    if child.named_child_count() != 2 || descriptor != Some("2") {
                        return None;
                    }
                    match (operators.as_slice(), destination) {
                        ([">"], Some(("word", "/dev/null"))) => Some(true),
                        ([">&"], Some(("number", "1"))) => Some(false),
                        _ => None,
                    }
                };
                match child.kind() {
                    "command" | "pipeline" | "list" if body.is_none() => body = Some(child),
                    "file_redirect" => {
                        let discards = stderr_only().ok_or(RejectedCommand::Redirection)?;
                        ignored.push(child.byte_range());
                        if discards {
                            discarded_stderr.push(child.byte_range());
                        }
                    }
                    _ => return Err(RejectedCommand::Redirection),
                }
            }
            stack.push(body.ok_or(RejectedCommand::Redirection)?);
            continue;
        }
        match node.kind() {
            "comment" => ignored.push(node.byte_range()),
            "command" => {
                commands += 1;
                command_sources.push((
                    node.start_byte(),
                    node.end_byte(),
                    script
                        .get(node.byte_range())
                        .ok_or(RejectedCommand::LiteralArguments)?,
                ));
            }
            "||" | "&" => return Err(RejectedCommand::ControlFlow),
            _ => {}
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    if commands == 0 || commands > 8 {
        return Err(RejectedCommand::CommandBound);
    }
    command_sources.sort_by_key(|(position, _, _)| *position);
    ignored.sort_by_key(|range| range.start);
    let mut final_segment_start = 0;
    let mut piped = vec![false; command_sources.len()];
    for (index, pair) in command_sources.windows(2).enumerate() {
        // Only AST comment and accepted redirect spans are ignored. A '#'
        // within a quoted argument stays part of its literal leaf; the newline
        // ending a comment remains available to distinguish sequential
        // commands from an AND segment.
        let mut between = String::new();
        let mut cursor = pair[0].1;
        for span in ignored
            .iter()
            .filter(|range| range.start >= pair[0].1 && range.end <= pair[1].0)
        {
            between.push_str(
                script
                    .get(cursor..span.start)
                    .ok_or(RejectedCommand::LiteralArguments)?,
            );
            between.push(' ');
            cursor = span.end;
        }
        between.push_str(
            script
                .get(cursor..pair[1].0)
                .ok_or(RejectedCommand::LiteralArguments)?,
        );
        match between.trim() {
            "&&" => {}
            "|" => {
                // Without pipefail exit zero proves only the last stage. An
                // earlier stage's failure then shows only in its error text,
                // so that stage must not discard it.
                if discarded_stderr
                    .iter()
                    .any(|range| range.start >= pair[0].1 && range.end <= pair[1].0)
                {
                    return Err(RejectedCommand::Redirection);
                }
                piped[index + 1] = true;
            }
            ";" => final_segment_start = index + 1,
            "" if between.contains('\n') => final_segment_start = index + 1,
            _ => return Err(RejectedCommand::ControlFlow),
        }
    }
    let parsed = codex_shell_command::bash::try_parse_word_only_commands_sequence(&tree, script)
        .or_else(|| {
            // The shared parser rejects quoted executable paths. The AST above
            // has already verified every operator/construct; this conservative
            // fallback sees only individual literal leaf text, never a script.
            command_sources
                .iter()
                .map(|(_, _, leaf)| split_routing_pre_observation_command(leaf))
                .collect::<Option<Vec<_>>>()
        })
        .ok_or(RejectedCommand::LiteralArguments)?;
    if parsed.len() != commands
        || parsed
            .iter()
            .any(|command| command.is_empty() || shell_program(&command[0]))
    {
        return Err(RejectedCommand::LiteralArguments);
    }
    Ok(LiteralCommands {
        commands: parsed,
        final_segment_start,
        piped,
    })
}

/// Recognize only one stdin-consuming read with one literal input file. The
/// completed host execution remains the proof; this parser neither opens the
/// path nor changes the execution sandbox or project permissions. It deliberately
/// excludes heredocs (which could just print supplied text), output/FD redirects,
/// compound scripts, file operands and interpreters.
fn literal_stdin_read(script: &str) -> Option<Vec<String>> {
    let tree = codex_shell_command::bash::try_parse_shell(script)?;
    let root = tree.root_node();
    if root.has_error() || root.named_child_count() != 1 {
        return None;
    }
    let mut stack = vec![root];
    let mut commands = 0usize;
    let mut redirects = Vec::new();
    while let Some(node) = stack.pop() {
        if node.is_named() {
            if !matches!(
                node.kind(),
                "program"
                    | "command"
                    | "command_name"
                    | "word"
                    | "string"
                    | "string_content"
                    | "raw_string"
                    | "number"
                    | "redirected_statement"
                    | "file_redirect"
            ) {
                return None;
            }
        } else if !matches!(node.kind(), "<" | "\"" | "'") && !node.kind().trim().is_empty() {
            return None;
        }
        match node.kind() {
            "command" => commands += 1,
            "file_redirect" => redirects.push(node),
            _ => {}
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    if commands != 1 || redirects.len() != 1 {
        return None;
    }
    let redirect = redirects[0];
    // Exactly '< literal': no explicit descriptor, second destination or IO
    // duplication. The tree walk above has excluded expansions within quotes.
    if redirect.child_by_field_name("descriptor").is_some()
        || redirect.named_child_count() != 1
        || redirect.child(0)?.kind() != "<"
    {
        return None;
    }
    let destination = redirect.child_by_field_name("destination")?;
    if !matches!(destination.kind(), "word" | "string" | "raw_string") {
        return None;
    }
    let path_words = split_routing_pre_observation_command(script.get(destination.byte_range())?)?;
    let [path] = path_words.as_slice() else {
        return None;
    };
    // Conservatively reject shell expansion/escape characters even when quoted.
    // Read scope remains enforced by the tool; absolute paths are not authority.
    if path.is_empty() || path.contains(['*', '?', '[', ']', '{', '}', '~', '\\']) {
        return None;
    }
    let leaf = format!(
        "{} {}",
        script.get(..redirect.start_byte())?,
        script.get(redirect.end_byte()..)?
    );
    let words = split_routing_pre_observation_command(&leaf)?;
    let args = words.iter().map(String::as_str).collect::<Vec<_>>();
    let consumes_stdin = match program_name(args.first()?) {
        Some("cat") => args.len() == 1,
        Some("wc") => args[1..].iter().all(|arg| {
            arg.starts_with('-')
                && arg.len() > 1
                && arg[1..]
                    .chars()
                    .all(|flag| matches!(flag, 'c' | 'm' | 'l' | 'w'))
        }),
        _ => false,
    };
    (consumes_stdin && bounded_command_argv(&args) && readonly_observation(&args)).then_some(words)
}

fn classify_command(
    argv: &[&str],
) -> Result<(RoutingEvidenceProgress, CommandProof), RejectedCommand> {
    let LiteralCommands {
        commands,
        final_segment_start,
        piped,
    } = literal_commands(argv)?;
    // A pipeline is one read: its first leaf observes, later leaves format.
    let compound = piped.iter().filter(|piped| !**piped).count() > 1;
    let mut progress = RoutingEvidenceProgress::default();
    for (index, command) in commands.iter().enumerate() {
        let args = command.iter().map(String::as_str).collect::<Vec<_>>();
        let Some(program) = args.first().and_then(|program| program_name(program)) else {
            return Err(RejectedCommand::LeafProgram);
        };
        if !bounded_command_argv(&args) || shell_program(args[0]) {
            return Err(RejectedCommand::LeafArguments);
        }
        if piped[index] {
            // A later stage sees only the earlier stage's output. It never
            // discharges a requirement, and must neither execute nor write.
            if !pipe_filter(program, &args) {
                return Err(RejectedCommand::CompoundRead);
            }
            continue;
        }
        if neutral_leaf(&args) {
            continue;
        }
        if help_or_version_request(program, &args) {
            return Err(RejectedCommand::LeafArguments);
        }
        if lookup_leaf(&args) {
            // A pipe would hide the lookup's own exit status.
            if piped.get(index + 1) == Some(&true) {
                return Err(RejectedCommand::CompoundRead);
            }
            if index >= final_segment_start {
                progress.context_retrieval = true;
            }
        } else {
            // A direct successful interpreter command remains generic execution
            // evidence for compatibility; it does not attest its semantic effect.
            // Compound proofs require every non-lookup/non-neutral leaf to be a
            // known read-only observation, including ignored earlier segments.
            if rejected_observation(program, &args) {
                return Err(RejectedCommand::LeafArguments);
            }
            if compound && !readonly_observation(&args) {
                return Err(RejectedCommand::CompoundRead);
            }
            if index >= final_segment_start {
                progress.command_observation = true;
            }
        }
    }
    if progress == RoutingEvidenceProgress::default() {
        return Err(RejectedCommand::NoProvenRead);
    }
    let proof = if final_segment_start > 0 {
        CommandProof::SequentialSuffix
    } else if commands.len() > 1 {
        CommandProof::AndChain
    } else {
        CommandProof::Single
    };
    Ok((progress, proof))
}

/// `--help` and `--version` print usage, never state. Short `-h` and `-V` mean
/// the same for most programs, but they are ordinary read flags for these.
fn help_or_version_request(program: &str, argv: &[&str]) -> bool {
    argv.iter().any(|arg| match *arg {
        "--help" | "--version" => true,
        "-h" => !matches!(program, "grep" | "ls" | "df" | "du" | "sort" | "free"),
        "-V" => program != "sort",
        _ => false,
    })
}

/// Formatting stages for a pipeline's output. None executes its input, and
/// sort and uniq are admitted only without the operands that write a file.
fn pipe_filter(program: &str, argv: &[&str]) -> bool {
    match program {
        "cut" | "tr" => true,
        "jq" => jq_formats_input(&argv[1..]),
        // Pretty-prints stdin to stdout; file operands could write a file.
        "python3" | "python" => matches!(
            &argv[1..],
            ["-m", "json.tool", flags @ ..]
                if flags
                    .iter()
                    .all(|flag| matches!(*flag, "--sort-keys" | "--compact" | "--no-ensure-ascii"))
        ),
        "sort" => !argv[1..].iter().any(|arg| {
            arg.starts_with("--o")
                || arg.starts_with("--c")
                || (arg.starts_with('-') && !arg.starts_with("--") && arg.contains('o'))
        }),
        "uniq" => argv[1..]
            .iter()
            .all(|arg| arg.len() > 1 && arg.starts_with('-')),
        _ => !lookup_leaf(argv) && readonly_observation(argv),
    }
}

/// jq that only reshapes its input: output flags and at most one filter. No
/// `-n` or `--arg`-style option that could print text of its own, and no file
/// operand that would replace the piped input.
fn jq_formats_input(args: &[&str]) -> bool {
    let mut filter = false;
    args.iter().all(|arg| {
        if let Some(long) = arg.strip_prefix("--") {
            matches!(
                long,
                "raw-output"
                    | "compact-output"
                    | "sort-keys"
                    | "monochrome-output"
                    | "ascii-output"
                    | "join-output"
                    | "exit-status"
                    | "tab"
            )
        } else if let Some(short) = arg.strip_prefix('-').filter(|short| !short.is_empty()) {
            short
                .chars()
                .all(|flag| matches!(flag, 'r' | 'c' | 'S' | 'M' | 'a' | 'j' | 'e'))
        } else {
            !std::mem::replace(&mut filter, true)
        }
    })
}

/// Literal output and a literal directory change can accompany required reads,
/// but never discharge a requirement themselves. Keep printf's accepted format
/// grammar deliberately small: neither options nor assignment-capable formats
/// (including width/position variants of %n) are admitted.
fn neutral_leaf(argv: &[&str]) -> bool {
    match program_name(argv[0]) {
        Some("echo") => true,
        Some("true" | ":") => argv.len() == 1,
        Some("cd") => match &argv[1..] {
            [path] | ["--", path] => !path.is_empty() && !path.starts_with('-'),
            _ => false,
        },
        Some("printf") => {
            // The shared word parser retains literal spelling for unquoted
            // words. Reject expansion characters even when quoted, so a glob,
            // brace or tilde cannot select a different runtime format/option.
            let Some(format) = argv.get(1).filter(|format| {
                !format.starts_with('-') && !format.contains(['*', '?', '[', ']', '{', '}', '~'])
            }) else {
                return false;
            };
            let mut chars = format.chars();
            while let Some(c) = chars.next() {
                match c {
                    '%' if !matches!(chars.next(), Some('%' | 's')) => return false,
                    '\\' if !matches!(chars.next(), Some('\\' | 'n' | 'r' | 't')) => return false,
                    _ => {}
                }
            }
            true
        }
        _ => false,
    }
}

fn lookup_leaf(argv: &[&str]) -> bool {
    if program_name(argv[0]) != Some("instafy") || argv.iter().any(|arg| arg.contains(['\n', '\r']))
    {
        return false;
    }
    let normalized = argv.join(" ").to_ascii_lowercase();
    if [".codex-runtime", ".codex/sessions", "runtime log"]
        .iter()
        .any(|trace| normalized.contains(trace))
    {
        return false;
    }
    matches!(
        &argv[1..],
        ["conversation", "list", ..]
            | ["agents", "context", "list", ..]
            | ["connections", "briefing"]
            | ["connections", "briefing", "--json"]
    ) || matches!(&argv[1..],["conversation","search",query,..] if !query.is_empty() && !query.starts_with('-'))
        || matches!(&argv[1..], ["conversation", "show", args @ ..] if conversation_show_reads(args))
}

/// With or without a target, a successful `conversation show` reads one conversation.
/// With none the CLI reads the job's own conversation from INSTAFY_CONVERSATION_ID, which
/// is the form the prompt asks for. Older CLIs reject that form with a nonzero exit, and
/// only a successful exit is credited. So options and their values, such as `--limit 20`,
/// never decide the answer, while a help request or an empty target reads nothing.
fn conversation_show_reads(args: &[&str]) -> bool {
    !args
        .iter()
        .any(|word| matches!(*word, "" | "--help" | "-h"))
}

fn rejected_observation(program: &str, argv: &[&str]) -> bool {
    if matches!(
        program,
        "echo"
            | "printf"
            | "true"
            | "false"
            | ":"
            | "sleep"
            | "expr"
            | "seq"
            | "yes"
            | "cd"
            | "rm"
            | "rmdir"
            | "mkdir"
            | "touch"
            | "mv"
            | "cp"
            | "install"
            | "chmod"
            | "chown"
            | "ln"
            | "tee"
            | "truncate"
    ) {
        return true;
    }
    if matches!(program, "git" | "find" | "rg" | "sed" | "base64") {
        return !known_safe(argv);
    }
    if program == "instafy" {
        return !readonly_observation(argv);
    }
    false
}
fn known_safe(argv: &[&str]) -> bool {
    super::known_safe_command::is_known_safe_command(
        &argv.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>(),
    )
}
fn readonly_observation(argv: &[&str]) -> bool {
    let Some(program) = program_name(argv[0]) else {
        return false;
    };
    if program == "instafy" {
        return match &argv[1..] {
            ["git", args @ ..] => known_safe(
                &std::iter::once("git")
                    .chain(args.iter().copied())
                    .collect::<Vec<_>>(),
            ),
            ["agents", "capacity"] | ["agents", "capacity", "--json"] => true,
            ["agents", "status", id] | ["agents", "status", id, "--json"] => {
                uuid::Uuid::parse_str(id).is_ok()
            }
            // The space's open previews, as the controller lists them: what runs now. It
            // changes nothing, and with no option it asks the space's own controller.
            ["preview", "list"] | ["preview", "list", "--json"] => true,
            _ => false,
        };
    }
    matches!(
        program,
        "cat"
            | "head"
            | "tail"
            | "ls"
            | "pwd"
            | "stat"
            | "find"
            | "rg"
            | "grep"
            | "wc"
            | "nl"
            | "sed"
            | "git"
            | "uname"
            | "whoami"
            | "id"
    ) && known_safe(argv)
}

fn bounded_command_argv(argv: &[&str]) -> bool {
    !argv.is_empty()
        && !argv[0].is_empty()
        && argv.len() <= 128
        && argv.iter().map(|arg| arg.len()).sum::<usize>() <= 16_384
        && !argv.iter().any(|arg| arg.contains('\0'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn command(text: &str, status: &str, exit_code: Option<i32>) -> JobMessage {
        JobMessage {
            content: text.into(),
            message_type: Some("command_execution".into()),
            metadata: Some(json!({"command":text,"status":status,"exitCode":exit_code})),
        }
    }

    #[test]
    fn authoritative_pre_observation_is_not_counted_again_as_a_progress_message() {
        let observation = RoutingPreObservation {
            command: "ls".to_string(),
            exit_code: Some(0),
            timed_out: false,
            output: "notes.txt".to_string(),
        };
        let messages = vec![super::super::routing_pre_observation_message(&observation)];
        let (progress, receipts) = routing_evidence_with_receipts(Some(&observation), &messages);
        assert!(progress.command_observation);
        assert!(!progress.context_retrieval);
        assert_eq!(receipts.successful_pre_observations, 1);
        assert_eq!(receipts.successful_observations, 0);
        assert_eq!(receipts.failed_or_incomplete_commands, 0);

        // An inconsistent success message cannot override a failed host result.
        let failed = RoutingPreObservation {
            exit_code: Some(1),
            ..observation
        };
        let (progress, receipts) = routing_evidence_with_receipts(Some(&failed), &messages);
        assert_eq!(progress, RoutingEvidenceProgress::default());
        assert_eq!(receipts.successful_pre_observations, 0);
        assert_eq!(receipts.successful_observations, 0);
    }

    #[test]
    fn normalized_command_events_preserve_lookup_argv_through_message_extraction() {
        let script = "instafy conversation search 'pickup decision' --json";
        let argv = json!(["/bin/zsh", "-lc", script]);
        // The adapter keeps its existing human-readable display. Arg boundaries
        // come exclusively from the additive argv field, not reparsing display.
        let display = format!("/bin/zsh -lc {script}");
        assert!(!is_context_recovery_cli_lookup_command(&display));
        let messages = super::super::extract_codex_messages(&[
            json!({"type":"item.started","item":{"id":"lookup","type":"command_execution",
                "command":display,"command_argv":argv,"status":"in_progress","exit_code":null}}),
            json!({"type":"item.completed","item":{"id":"lookup","type":"command_execution",
                "command":display,"command_argv":argv,"status":"completed","exit_code":0}}),
        ]);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].metadata.as_ref().unwrap()["commandArgv"], argv);
        assert!(!routing_evidence_progress(None, &messages[..1]).context_retrieval);
        let progress = routing_evidence_progress(None, &messages);
        assert!(progress.context_retrieval);
        assert!(!progress.command_observation);
    }

    #[test]
    fn invalid_or_nonlookup_argv_never_falls_back_to_lookup_display() {
        for argv in [
            json!(null),
            json!("instafy conversation list"),
            json!([]),
            json!([42]),
            json!(["echo", "instafy conversation list"]),
            json!(["/bin/zsh", "-lc", "instafy chat hello"]),
            json!(["/bin/zsh", "-lc", "instafy conversation list; echo forged"]),
            json!(["/bin/zsh", "-lc", "instafy conversation list", "extra"]),
            json!(["instafy", "conversation", "list", "--help"]),
            json!(["instafy", "conversation", "search", "x\0y"]),
            json!(vec!["x"; 129]),
            json!(["instafy", "conversation", "search", "x".repeat(16_385)]),
        ] {
            let mut message = command("instafy conversation list", "completed", Some(0));
            message.metadata.as_mut().unwrap()["commandArgv"] = argv.clone();
            assert!(
                !routing_evidence_progress(None, &[message]).context_retrieval,
                "{argv}"
            );
        }
        let legacy = command("instafy conversation list", "completed", Some(0));
        assert!(routing_evidence_progress(None, &[legacy]).context_retrieval);
    }

    /// The reply shows while it is written once the run's events hold the evidence its turn must
    /// have: event by event they come to what the check at the run's end finds in all of them.
    #[test]
    fn evidence_awaited_event_by_event_is_what_the_check_at_the_runs_end_finds() {
        let observation = RoutingEvidenceRequirements {
            command_observation: true,
            ..Default::default()
        };
        let lookup = RoutingEvidenceRequirements {
            context_retrieval: true,
            ..Default::default()
        };
        let both = RoutingEvidenceRequirements {
            context_retrieval: true,
            command_observation: true,
        };
        let flip = "if (( RANDOM % 2 )); then echo Heads; else echo Tails; fi";
        for (commands, observed, looked_up) in [
            (vec![], false, false),
            // It ran, in a shape the check does not accept.
            (vec![(flip, 0)], false, false),
            (vec![("cat notes.txt", 1)], false, false),
            (vec![(flip, 0), ("cat notes.txt", 0)], true, false),
            (vec![("instafy conversation list", 0)], false, true),
            (
                vec![("instafy conversation list", 0), ("cat notes.txt", 0)],
                true,
                true,
            ),
        ] {
            let mut events = vec![json!({"type":"turn.started"})];
            for (index, (script, exit_code)) in commands.iter().enumerate() {
                let item = |status: &str, exit_code: serde_json::Value| {
                    json!({
                        "id": format!("command-{index}"), "type": "command_execution",
                        "command": script, "command_argv": ["/bin/zsh", "-lc", script],
                        "status": status, "exit_code": exit_code,
                    })
                };
                events.push(json!({"type":"item.started","item":item("in_progress", json!(null))}));
                events.push(
                    json!({"type":"item.completed","item":item("completed", json!(exit_code))}),
                );
            }
            events.push(json!({"type":"item.updated","item":{
                "id":"answer","type":"agent_message","text":"{\"summary\":\"Heads","status":"in_progress",
            }}));
            let at_the_end =
                routing_evidence_progress(None, &super::super::extract_codex_messages(&events));
            for (required, expected) in [
                (observation, observed),
                (lookup, looked_up),
                (both, observed && looked_up),
            ] {
                let mut awaited =
                    AwaitedEvidence::new(required, Default::default()).expect("evidence to await");
                let complete = events
                    .iter()
                    .map(|event| awaited.complete_with(event))
                    .last();
                assert_eq!(complete, Some(expected), "{required:?} {commands:?}");
                assert_eq!(
                    required.fulfilled(at_the_end),
                    expected,
                    "{required:?} {commands:?}"
                );
            }
        }
        // A turn that needs none waits for nothing, and so does one whose command ran before it.
        assert!(AwaitedEvidence::new(Default::default(), Default::default()).is_none());
        let ran_before = RoutingEvidenceProgress {
            command_observation: true,
            ..Default::default()
        };
        assert!(AwaitedEvidence::new(observation, ran_before).is_none());
        assert!(AwaitedEvidence::new(both, ran_before).is_some());
    }

    #[test]
    fn malformed_argv_does_not_credit_either_evidence_requirement() {
        for argv in [
            json!(null),
            json!("ls"),
            json!([]),
            json!([""]),
            json!(["ls", 42]),
            json!(["ls", "x\0y"]),
            json!(vec!["x"; 129]),
            json!(["ls", "x".repeat(16_385)]),
        ] {
            let mut message = command("ls", "completed", Some(0));
            message.metadata.as_mut().unwrap()["commandArgv"] = argv.clone();
            let progress = routing_evidence_progress(None, &[message]);
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{argv}");
        }
    }

    #[test]
    fn multiline_commands_prove_only_the_final_segment() {
        let script = "printf 'first observation'\ninstafy conversation list";
        let mut message = command(script, "completed", Some(0));
        message.metadata.as_mut().unwrap()["commandArgv"] = json!(["/bin/zsh", "-lc", script]);
        let (progress, receipts) = routing_evidence_with_receipts(None, &[message]);
        assert_eq!(
            progress,
            RoutingEvidenceProgress {
                context_retrieval: true,
                command_observation: false,
            }
        );
        assert_eq!(receipts.accepted_sequential_lookups, 1);
        assert_eq!(receipts.successful_chain_lookups, 0);
    }

    #[test]
    fn lookup_requires_a_successful_read_receipt() {
        let lookup = "instafy conversation search \"missing decision\" --include-threads --json";
        assert!(
            routing_evidence_progress(None, &[command(lookup, "completed", Some(0))])
                .context_retrieval
        );
        // Local and connected reads earn context evidence only. A CLI too old
        // to accept the options exits nonzero and earns nothing.
        for text in [
            "instafy connections briefing",
            "instafy connections briefing --json",
            "instafy conversation list --connected --json",
            "instafy conversation list --from-space 123e4567-e89b-12d3-a456-426614174000 --cursor older --json",
            "instafy conversation show 123e4567-e89b-12d3-a456-426614174001 --from-space 123e4567-e89b-12d3-a456-426614174000 --json",
            "instafy conversation show --json",
            "instafy conversation show --include-threads --json",
            "instafy conversation show",
            "instafy conversation show --limit 20 --json",
            "instafy conversation show --include-threads --limit 200 --json",
            "instafy conversation show --limit=20 --json",
            "instafy conversation show --space 123e4567-e89b-12d3-a456-426614174000 --json",
            "instafy conversation show --server-url http://127.0.0.1:8788 --json",
            "instafy conversation show --space 123e4567-e89b-12d3-a456-426614174000 record --json",
        ] {
            assert_eq!(
                routing_evidence_progress(None, &[command(text, "completed", Some(0))]),
                RoutingEvidenceProgress {
                    context_retrieval: true,
                    command_observation: false,
                },
                "{text}"
            );
            assert!(
                !routing_evidence_progress(None, &[command(text, "completed", Some(1))])
                    .context_retrieval,
                "{text}"
            );
        }
        for text in [
            "echo 'instafy conversation search missing'",
            "instafy chat --conversation a hello",
            "instafy agents context upsert --context fake",
            "instafy conversation delete a",
            "instafy connections briefing --help",
            "instafy connections briefing --json -h",
            "instafy connections list",
            "echo instafy connections briefing --json",
            "instafy conversation list --connected --help",
            "echo instafy conversation list --connected --json",
            "instafy conversation search --help",
            "instafy conversation search --json",
            "instafy conversation show --help",
            "instafy conversation show --json -h",
            "instafy conversation show --limit 20 --help",
            "instafy conversation show record --help",
            "rg missing .codex/sessions && instafy conversation list",
        ] {
            assert!(
                !routing_evidence_progress(None, &[command(text, "completed", Some(0))])
                    .context_retrieval,
                "{text}"
            );
        }
        for (status, code) in [
            ("running", None),
            ("failed", Some(1)),
            ("completed", Some(1)),
            ("completed", None),
        ] {
            assert!(
                !routing_evidence_progress(None, &[command(lookup, status, code)])
                    .context_retrieval
            );
        }
        assert!(is_context_recovery_cli_lookup_command(
            "/bin/zsh -lc 'instafy agents context list --json --query decision'"
        ));
    }

    #[test]
    fn retrieval_and_observation_have_independent_evidence() {
        let required = RoutingEvidenceRequirements {
            context_retrieval: true,
            command_observation: true,
        };
        let lookup = routing_evidence_progress(
            None,
            &[command(
                "instafy conversation search decision --json",
                "completed",
                Some(0),
            )],
        );
        let observation = RoutingPreObservation {
            command: "git status --short".into(),
            exit_code: Some(0),
            timed_out: false,
            output: String::new(),
        };
        let workspace = routing_evidence_progress(Some(&observation), &[]);
        assert!(!required.fulfilled(lookup));
        assert!(!required.fulfilled(workspace));
        assert!(required.fulfilled(lookup.merge(workspace)));
        assert!(!lookup.command_observation);
        assert!(!workspace.context_retrieval);
        let failed = RoutingPreObservation {
            exit_code: Some(1),
            ..observation
        };
        assert!(!required.fulfilled(lookup.merge(routing_evidence_progress(Some(&failed), &[]))));
        assert!(required.fulfilled(lookup.merge(routing_evidence_progress(
            None,
            &[command("ls -la", "completed", Some(0))]
        ))));
    }

    #[test]
    fn capacity_observation_requires_the_bound_controller() {
        assert!(readonly_observation(&[
            "instafy", "agents", "capacity", "--json"
        ]));
        assert!(!readonly_observation(&[
            "instafy", "agents", "capacity", "--space", "other"
        ]));
        assert!(!readonly_observation(&[
            "instafy",
            "chat",
            "task",
            "--runtime",
            "separate"
        ]));
    }

    #[test]
    fn absolute_cli_paths_require_the_exact_program_and_read_subcommand() {
        for text in [
            "/usr/local/bin/instafy conversation search decision --json",
            "/opt/instafy/bin/instafy agents context list --json",
            "'/opt/Instafy App/bin/instafy' conversation list --json",
            "/bin/zsh -lc '/opt/instafy/bin/instafy conversation show record --json'",
        ] {
            assert!(
                routing_evidence_progress(None, &[command(text, "completed", Some(0))])
                    .context_retrieval,
                "{text}"
            );
        }
        for text in [
            "/tmp/not-instafy conversation list --json",
            "/tmp/instafy-helper conversation list --json",
            "echo /usr/local/bin/instafy conversation list --json",
            "/usr/local/bin/instafy chat --conversation record hello",
            "/usr/local/bin/instafy agents context upsert --context fake",
        ] {
            assert!(
                !routing_evidence_progress(None, &[command(text, "completed", Some(0))])
                    .context_retrieval,
                "{text}"
            );
        }
    }

    #[test]
    fn combined_observations_do_not_hide_an_earlier_failure() {
        let observations = [Some(1), Some(0)].map(|exit_code| RoutingPreObservation {
            command: "git status".into(),
            exit_code,
            timed_out: false,
            output: String::new(),
        });
        let combined = super::super::combine_routing_pre_observations(observations.into()).unwrap();
        assert_eq!(combined.exit_code, Some(1));
        assert!(!routing_evidence_progress(Some(&combined), &[]).command_observation);
        assert!(
            super::super::format_routing_pre_observation_evidence_section(&combined)
                .contains("failed or timed out")
        );
        assert!(
            !super::super::format_routing_pre_observation_latest_request_section(&combined)
                .contains("This satisfies")
        );
    }
    fn argv_message(argv: serde_json::Value, status: &str, exit_code: i32) -> Vec<JobMessage> {
        super::super::extract_codex_messages(&[
            json!({"type":"item.started","item":{"id":"receipt","type":"command_execution","command":"private display omitted",
                "command_argv":argv,"status":"in_progress","exit_code":null}}),
            json!({"type":"item.completed","item":{"id":"receipt","type":"command_execution","command":"private display omitted",
                "command_argv":argv,"status":status,"exit_code":exit_code}}),
        ])
    }

    #[test]
    fn successful_literal_and_lookups_credit_retrieval_without_workspace_substitution() {
        for script in [
            "instafy conversation show first --json && instafy conversation show second --json",
            "instafy conversation search 'first decision' --json && instafy agents context list --json",
            "'/opt/Instafy Runtime/bin/instafy' conversation show first --json && '/opt/Instafy Runtime/bin/instafy' conversation show second --json",
        ] {
            let messages = argv_message(json!(["/bin/zsh", "-lc", script]), "completed", 0);
            let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
            assert!(progress.context_retrieval, "{script}");
            assert!(!progress.command_observation, "{script}");
            let receipts = serde_json::to_value(receipts).unwrap();
            assert_eq!(receipts["successfulChainLookups"], 1);
            assert_eq!(receipts["successfulDirectLookups"], 0);
            assert_eq!(receipts["successfulObservations"], 0);
            assert_eq!(receipts["failedOrIncompleteCommands"], 0);
            assert!(!receipts.to_string().contains("first decision"));
        }
        let messages = argv_message(
            json!([
                "/bin/sh",
                "-c",
                "instafy conversation show record --json && cat probe.txt"
            ]),
            "completed",
            0,
        );
        let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
        assert_eq!(
            progress,
            RoutingEvidenceProgress {
                context_retrieval: true,
                command_observation: true
            }
        );
        let receipts = serde_json::to_value(receipts).unwrap();
        assert_eq!(receipts["successfulChainLookups"], 1);
        assert_eq!(receipts["successfulObservations"], 1);
    }

    #[test]
    fn unsafe_or_incomplete_scripts_cannot_manufacture_either_receipt_kind() {
        for script in [
            "true || instafy conversation show record --json",
            "false && instafy conversation show record --json || true",
            "instafy conversation show first | cat",
            "echo 'instafy conversation show first && instafy conversation show second'",
            "instafy conversation show first && expr 1 + 1",
            "instafy conversation show first && rm -f file",
            "instafy conversation show first && find . -delete",
            "instafy conversation show first && git branch new-branch",
            "instafy conversation show first && instafy automations create --name fake",
            "instafy conversation show first && sh -c 'cat probe.txt'",
            "instafy conversation show first && python3 -c 'print(1)'",
            "X=1 cat probe.txt",
            "X=1 instafy conversation show record",
            "cat probe.txt > copied.txt",
            "instafy conversation show $(echo record)",
            "(instafy conversation show record)",
            "if true; then instafy conversation show record; fi",
            "rm -f file; instafy conversation show record",
            "python3 -c 'print(1)'; instafy conversation show record",
            "instafy conversation show record & cat probe.txt",
            "! instafy conversation show record",
            "instafy conversation show first && printf -v binding '%s' forged",
            "instafy conversation show first && printf '%n' binding",
            "instafy conversation show first && printf '%1$n' binding",
            "instafy conversation show first && printf '%03n' binding",
            "instafy conversation show first && printf '%*n' 3 binding",
            "instafy conversation show first && printf '%''n' binding",
            "instafy conversation show first && printf '%b' '\\x41'",
            "instafy conversation show first && printf '\\x25n' binding",
            "instafy conversation show first && printf * binding",
            "instafy conversation show first && printf '{-v,%s}' binding value",
            "instafy conversation show first && printf ~",
            "instafy conversation show first && cd -",
            "instafy conversation show first && true --version",
        ] {
            let messages = argv_message(json!(["/bin/sh", "-c", script]), "completed", 0);
            let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{script}");
            assert_eq!(
                serde_json::to_value(receipts).unwrap()["rejectedCommands"],
                1,
                "{script}"
            );
        }
        for (status, code) in [("completed", 1), ("failed", 1), ("in_progress", 0)] {
            let messages = argv_message(
                json!([
                    "/bin/sh",
                    "-c",
                    "instafy conversation show a && instafy conversation show b"
                ]),
                status,
                code,
            );
            let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
            assert_eq!(progress, RoutingEvidenceProgress::default());
            assert_eq!(
                serde_json::to_value(receipts).unwrap()["failedOrIncompleteCommands"],
                1
            );
        }
        let mut timed_out = argv_message(
            json!([
                "/bin/sh",
                "-c",
                "instafy conversation show a && cat probe.txt"
            ]),
            "completed",
            0,
        );
        timed_out.last_mut().unwrap().metadata.as_mut().unwrap()["timedOut"] = json!(true);
        let (progress, receipts) = routing_evidence_with_receipts(None, &timed_out);
        assert_eq!(progress, RoutingEvidenceProgress::default());
        assert_eq!(receipts.failed_or_incomplete_commands, 1);
    }

    #[test]
    fn neutral_leaves_preserve_and_proof_but_cannot_supply_a_read() {
        for script in [
            "printf 'Starting\\n' && instafy conversation show first && printf '%s\\n' 'Finished'",
            "cd . && instafy conversation show first && cd -- .",
            "echo --help && instafy conversation show first && echo 'current filesystem'",
            "true && instafy conversation show first && :",
            "instafy conversation show first && printf '%s' '%n'",
            "instafy conversation show first && printf '100%% complete'",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", 0),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: true,
                    command_observation: false,
                },
                "{script}"
            );
            assert_eq!(receipts.successful_chain_lookups, 1, "{script}");
            assert_eq!(receipts.successful_observations, 0, "{script}");
        }
        for script in [
            "printf '%s\\n' literal && echo observed && cd . && true && :",
            "instafy conversation show first; printf '%s' finished",
            "instafy conversation show first\ntrue",
            "cat probe.txt; cd .",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", 0),
            );
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{script}");
            assert_eq!(receipts.no_proven_read_commands, 1, "{script}");
            assert_eq!(receipts.unsupported_shape_commands, 0, "{script}");
            assert_eq!(receipts.unsupported_leaf_commands, 0, "{script}");
        }
    }

    #[test]
    fn sequential_separators_and_inert_comments_preserve_only_final_and_proof() {
        for (script, lookup, observation) in [
            (
                "instafy conversation show first; instafy conversation show second;\n",
                true,
                false,
            ),
            (
                "instafy conversation show first\ninstafy conversation show second",
                true,
                false,
            ),
            (
                "# before\ninstafy conversation show first; # ignored earlier read\ncat probe.txt # after",
                false,
                true,
            ),
            (
                "cat probe.txt\n# ignored earlier read\ninstafy conversation show second",
                true,
                false,
            ),
            (
                "instafy conversation show first && cat a; instafy conversation show second && printf '%s' 'done # literal'",
                true,
                false,
            ),
            (
                "instafy conversation show first; # separator\ninstafy conversation show second && # next read\ncat probe.txt",
                true,
                true,
            ),
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", 0),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: lookup,
                    command_observation: observation,
                },
                "{script}"
            );
            assert_eq!(
                receipts.accepted_sequential_lookups,
                u32::from(lookup),
                "{script}"
            );
            assert_eq!(receipts.successful_chain_lookups, 0, "{script}");
        }
        for script in [
            "# before\ninstafy conversation show record # after\n",
            "instafy conversation show '# quoted identifier'; # after\n",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", 0),
            );
            assert!(progress.context_retrieval, "{script}");
            assert!(!progress.command_observation, "{script}");
            assert_eq!(receipts.successful_direct_lookups, 1, "{script}");
        }
    }

    #[test]
    fn rejected_receipt_reasons_are_exclusive_content_free_counts() {
        let mut messages = Vec::new();
        for script in [
            "instafy conversation show secret-record || cat secret-file",
            "instafy conversation show secret-record && rm -f secret-file",
            "instafy conversation show secret-record; printf '%s' secret-output",
        ] {
            // No shared lifecycle ID: these are three separate executions.
            let mut message = command("private display omitted", "completed", Some(0));
            message.metadata.as_mut().unwrap()["commandArgv"] = json!(["/bin/sh", "-c", script]);
            messages.push(message);
        }
        let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
        assert_eq!(progress, RoutingEvidenceProgress::default());
        assert_eq!(receipts.rejected_commands, 3);
        assert_eq!(receipts.unsupported_shape_commands, 1);
        assert_eq!(receipts.unsupported_leaf_commands, 1);
        assert_eq!(receipts.no_proven_read_commands, 1);
        let serialized = serde_json::to_string(&receipts).unwrap();
        assert!(!serialized.contains("secret"));
        assert!(!serialized.contains("private"));
    }

    #[test]
    fn exact_single_command_interpreter_observations_remain_compatible() {
        for argv in [
            json!([
                "python3",
                "-c",
                "from pathlib import Path; print(Path('probe.txt').read_text())"
            ]),
            json!([
                "node",
                "-e",
                "console.log(require('fs').readFileSync('probe.txt','utf8'))"
            ]),
            json!([
                "/bin/sh",
                "-c",
                "python3 -c 'print(open(\"probe.txt\").read())'"
            ]),
            json!(["cat", "probe.txt"]),
        ] {
            let (progress, receipts) =
                routing_evidence_with_receipts(None, &argv_message(argv, "completed", 0));
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: false,
                    command_observation: true
                }
            );
            assert_eq!(
                serde_json::to_value(receipts).unwrap()["successfulObservations"],
                1
            );
        }
        for argv in [
            json!([
                "/opt/Instafy Runtime/bin/instafy",
                "conversation",
                "show",
                "record",
                "--json"
            ]),
            json!([
                "/bin/sh",
                "-c",
                "'/opt/Instafy Runtime/bin/instafy' conversation show record --json"
            ]),
        ] {
            let (progress, receipts) =
                routing_evidence_with_receipts(None, &argv_message(argv, "completed", 0));
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: true,
                    command_observation: false
                }
            );
            assert_eq!(
                serde_json::to_value(receipts).unwrap()["successfulDirectLookups"],
                1
            );
        }
        for argv in [
            json!(["echo", "instafy conversation show record"]),
            json!(["instafy", "conversation", "delete", "record"]),
            json!(["find", ".", "-delete"]),
            json!(["sed", "-i", "s/a/b/", "probe.txt"]),
        ] {
            assert_eq!(
                routing_evidence_progress(None, &argv_message(argv, "completed", 0)),
                RoutingEvidenceProgress::default()
            );
        }
    }

    /// "keep going" was asked for a look at the current state, and its answer rested on
    /// `instafy preview list`, which lists the space's open previews and changes nothing. The
    /// receipt was refused as an unknown Instafy command, so the turn was run again for a look
    /// it had taken, and the line said "Trying again…" over it.
    #[test]
    fn the_space_preview_list_is_an_observation() {
        for script in ["instafy preview list", "instafy preview list --json"] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/bash", "-lc", script]), "completed", 0),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: false,
                    command_observation: true
                },
                "{script}"
            );
            assert_eq!(
                serde_json::to_value(receipts).unwrap()["successfulObservations"],
                1,
                "{script}"
            );
        }
        // Another server, a step that closes a preview or opens one, a failed list and a usage
        // request are not a look at this space's previews.
        for (script, exit_code) in [
            ("instafy preview list --server-url http://127.0.0.1:9", 0),
            (
                "instafy preview close 0dd25975-0e04-4ecf-b148-108c4db4f66c",
                0,
            ),
            ("instafy preview open --port 4173", 0),
            ("instafy preview list", 1),
            ("instafy preview list --help", 0),
        ] {
            assert_eq!(
                routing_evidence_progress(
                    None,
                    &argv_message(json!(["/bin/bash", "-lc", script]), "completed", exit_code)
                ),
                RoutingEvidenceProgress::default(),
                "{script}"
            );
        }
    }

    #[test]
    fn receipt_diagnostics_are_bounded_fixed_counts_and_invalid_argv_fails_closed() {
        let messages = argv_message(json!(["cat", 42]), "completed", 0);
        let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
        assert_eq!(progress, RoutingEvidenceProgress::default());
        let json = serde_json::to_value(receipts).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 12);
        assert_eq!(json["invalidReceipts"], 1);
        assert!(
            json.as_object()
                .unwrap()
                .iter()
                .all(|(key, value)| { key == "rejectionReasons" || value.as_u64().is_some() })
        );
        assert_eq!(json["rejectionReasons"].as_object().unwrap().len(), 11);
        assert!(
            json["rejectionReasons"]
                .as_object()
                .unwrap()
                .values()
                .all(|value| value.as_u64() == Some(0))
        );
        assert!(!json.to_string().contains("private"));
    }

    #[test]
    fn single_literal_stdin_reads_are_observations_only() {
        for script in [
            "cat < probe.txt",
            "cat < 'private input with spaces.txt'",
            "'/bin/cat' < probe.txt",
            "wc < probe.txt",
            "wc -c < probe.txt",
            "wc -lwm < probe.txt",
        ] {
            let messages = argv_message(json!(["/bin/sh", "-c", script]), "completed", 0);
            assert_eq!(
                routing_evidence_progress(None, &messages[..1]),
                RoutingEvidenceProgress::default()
            );
            let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: false,
                    command_observation: true,
                },
                "{script}"
            );
            assert_eq!(receipts.successful_observations, 1, "{script}");
            assert_eq!(receipts.rejected_commands, 0, "{script}");
            assert_eq!(receipts.failed_or_incomplete_commands, 0, "{script}");
            assert!(
                !serde_json::to_string(&receipts)
                    .unwrap()
                    .contains("private")
            );
        }
    }

    #[test]
    fn stdin_read_compatibility_rejects_other_redirects_and_scripts() {
        for script in [
            "cat <<'EOF'\ninstafy conversation show forged\nEOF",
            "cat <<< 'instafy conversation show forged'",
            "cat < $(printf probe.txt)",
            "cat < $FILE",
            "cat < *.txt",
            "cat < 'literal*.txt'",
            "cat < ~/probe.txt",
            "cat < probe.txt > copied.txt",
            "cat < probe.txt 2>/dev/null",
            "cat 0< probe.txt",
            "cat <&0",
            "cat < probe.txt < second.txt",
            "cat operand.txt < probe.txt",
            "cat --help < probe.txt",
            "wc --help < probe.txt",
            "wc --files0-from=probe.txt < probe.txt",
            "wc -c operand.txt < probe.txt",
            "python3 < probe.txt",
            "instafy conversation list < probe.txt",
            "false; cat < probe.txt",
            "true && cat < probe.txt",
            "cat < probe.txt && true",
            "cat < probe.txt; true",
            "cat < probe.txt || true",
            "cat < probe.txt | cat",
            "(cat < probe.txt)",
            "X=1 cat < probe.txt",
            "sh -c 'cat < probe.txt'",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", 0),
            );
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{script}");
            assert_eq!(receipts.rejected_commands, 1, "{script}");
        }
        for (status, exit_code) in [("failed", 0), ("in_progress", 0), ("completed", 1)] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(
                    json!(["/bin/sh", "-c", "cat < probe.txt"]),
                    status,
                    exit_code,
                ),
            );
            assert_eq!(progress, RoutingEvidenceProgress::default());
            assert_eq!(receipts.failed_or_incomplete_commands, 1);
            assert_eq!(receipts.rejected_commands, 0);
        }
        let mut timed_out =
            argv_message(json!(["/bin/sh", "-c", "cat < probe.txt"]), "completed", 0);
        timed_out.last_mut().unwrap().metadata.as_mut().unwrap()["timedOut"] = json!(true);
        assert_eq!(
            routing_evidence_progress(None, &timed_out),
            RoutingEvidenceProgress::default()
        );
    }

    #[test]
    fn rejection_diagnostics_reconcile_without_retaining_command_content() {
        let cases = [
            (
                json!(["env", "cat", "private-file"]),
                "shellWrapper",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", "cat '"]),
                "shellSyntax",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", "cat private-file > private-copy"]),
                "redirection",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", "X=1 cat private-file"]),
                "dynamicSyntax",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", "cat private-file || cat private-copy"]),
                "controlFlow",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", (["cat private-file"; 9].join(" && "))]),
                "commandBound",
                "unsupportedShapeCommands",
            ),
            (
                json!(["sh", "-c", "sh -c 'cat private-file'"]),
                "literalArguments",
                "unsupportedShapeCommands",
            ),
            (
                json!(["./cat", "private-file"]),
                "leafProgram",
                "unsupportedLeafCommands",
            ),
            (
                json!(["cat", "--help"]),
                "leafArguments",
                "unsupportedLeafCommands",
            ),
            (
                json!(["sh", "-c", "cat private-file && python3 -c 'print(1)'"]),
                "compoundRead",
                "unsupportedLeafCommands",
            ),
            (
                json!(["echo", "private-file"]),
                "noProvenRead",
                "noProvenReadCommands",
            ),
        ];
        let mut merged = RoutingEvidenceReceipts::default();
        for (argv, reason, coarse) in cases {
            let (progress, receipts) =
                routing_evidence_with_receipts(None, &argv_message(argv, "completed", 0));
            assert_eq!(progress, RoutingEvidenceProgress::default());
            let json = serde_json::to_value(&receipts).unwrap();
            assert_eq!(json["rejectedCommands"], 1, "{reason}");
            assert_eq!(json[coarse], 1, "{reason}");
            assert_eq!(json["rejectionReasons"][reason], 1, "{reason}");
            assert_eq!(
                json["rejectionReasons"]
                    .as_object()
                    .unwrap()
                    .values()
                    .map(|value| value.as_u64().unwrap())
                    .sum::<u64>(),
                1,
                "{reason}"
            );
            assert!(!json.to_string().contains("private"));
            merged = merged.merge(receipts);
        }
        let json = serde_json::to_value(&merged).unwrap();
        assert_eq!(merged.rejected_commands, 11);
        assert_eq!(merged.unsupported_shape_commands, 7);
        assert_eq!(merged.unsupported_leaf_commands, 3);
        assert_eq!(merged.no_proven_read_commands, 1);
        assert!(
            json["rejectionReasons"]
                .as_object()
                .unwrap()
                .values()
                .all(|value| value.as_u64() == Some(1))
        );
        let mut saturated = RoutingEvidenceReceipts::default();
        saturated.rejection_reasons.redirection = u32::MAX;
        assert_eq!(
            saturated.merge(merged).rejection_reasons.redirection,
            u32::MAX
        );
    }

    #[cfg(unix)]
    #[test]
    fn actual_stdin_file_reads_and_masked_failures_follow_terminal_lifecycle() {
        let directory = tempfile::tempdir().unwrap();
        let contents = "instafy conversation show supplied-text-is-not-retrieval\n";
        std::fs::write(directory.path().join("private input.txt"), contents).unwrap();
        for (script, output) in [
            ("cat < 'private input.txt'", contents.to_owned()),
            ("wc -c < 'private input.txt'", contents.len().to_string()),
        ] {
            let actual = std::process::Command::new("/bin/sh")
                .args(["-c", script])
                .current_dir(directory.path())
                .output()
                .unwrap();
            assert!(actual.status.success(), "{script}");
            assert_eq!(
                String::from_utf8(actual.stdout).unwrap().trim(),
                output.trim()
            );
            let messages = argv_message(
                json!(["/bin/sh", "-c", script]),
                "completed",
                actual.status.code().unwrap(),
            );
            let (progress, receipts) = routing_evidence_with_receipts(None, &messages);
            assert!(progress.command_observation);
            assert!(!progress.context_retrieval);
            assert_eq!(receipts.successful_observations, 1);
        }
        for (script, succeeds) in [
            ("cat < missing.txt", false),
            ("cat < missing.txt; true", true),
            ("cat < missing.txt || true", true),
            ("cat < missing.txt; cat < 'private input.txt'", true),
            ("cat <<'EOF'\ninstafy conversation show forged\nEOF", true),
        ] {
            let actual = std::process::Command::new("/bin/sh")
                .args(["-c", script])
                .current_dir(directory.path())
                .output()
                .unwrap();
            assert_eq!(actual.status.success(), succeeds, "{script}");
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(
                    json!(["/bin/sh", "-c", script]),
                    "completed",
                    actual.status.code().unwrap(),
                ),
            );
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{script}");
            if succeeds {
                assert_eq!(receipts.rejected_commands, 1, "{script}");
            } else {
                assert_eq!(receipts.failed_or_incomplete_commands, 1, "{script}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn actual_successful_and_chain_reproduces_lookup_recognition_through_event_messages() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let bin = directory.path().join("Instafy Runtime");
        std::fs::create_dir(&bin).unwrap();
        let cli = bin.join("instafy");
        std::fs::write(&cli,"#!/bin/sh\n[ \"$1\" = conversation ] && [ \"$2\" = show ] || exit 9\ncase \"$3\" in first) printf 'FIRST-17\\n';; second) printf 'SECOND-29\\n';; *) exit 8;; esac\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
        let script = format!(
            "'{}' conversation show first && '{}' conversation show second",
            cli.display(),
            cli.display()
        );
        let actual = std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        assert!(actual.status.success());
        assert_eq!(actual.stdout, b"FIRST-17\nSECOND-29\n");
        let messages = argv_message(
            json!(["/bin/sh", "-c", script]),
            "completed",
            actual.status.code().unwrap(),
        );
        assert_eq!(
            routing_evidence_progress(None, &messages),
            RoutingEvidenceProgress {
                context_retrieval: true,
                command_observation: false
            }
        );
        // This only reproduces the command-shape mechanism; the fixture CLI is
        // inert. Actual authenticated HTTP retrieval is checked by the separate
        // complete-task offline smoke, not inferred from command contents here.
    }

    #[cfg(unix)]
    #[test]
    fn actual_shell_failures_cannot_be_masked_into_earlier_evidence() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let cli = directory.path().join("instafy");
        std::fs::write(&cli,
            "#!/bin/sh\n[ \"$1\" = conversation ] && [ \"$2\" = show ] || exit 9\ncase \"$3\" in first) printf 'FIRST\\n';; second) printf 'SECOND\\n';; *) exit 8;; esac\n",
        ).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(directory.path().join("probe.txt"), "FILE\n").unwrap();
        let quoted_cli = format!("'{}'", cli.to_str().unwrap().replace('\'', "'\\''"));
        // Outcomes below come from actual shell status, including real failed
        // reads. The inert CLI never contacts a controller or model provider.
        for (body, exit_code, stdout, lookup, observation, sequential, chain) in [
            (
                "conversation show missing; cat probe.txt",
                0,
                "FILE\n",
                false,
                true,
                0,
                0,
            ),
            (
                "conversation show first; cat probe.txt",
                0,
                "FIRST\nFILE\n",
                false,
                true,
                0,
                0,
            ),
            (
                "conversation show first; printf '%s' finished",
                0,
                "FIRST\nfinished",
                false,
                false,
                0,
                0,
            ),
            (
                "conversation show missing; printf '%s' finished",
                0,
                "finished",
                false,
                false,
                0,
                0,
            ),
            (
                "conversation show first; true",
                0,
                "FIRST\n",
                false,
                false,
                0,
                0,
            ),
            (
                "conversation show first && printf '%s\\n' marker && cat probe.txt",
                0,
                "FIRST\nmarker\nFILE\n",
                true,
                true,
                0,
                1,
            ),
            (
                "conversation show missing && printf '%s\\n' marker && cat probe.txt",
                8,
                "",
                false,
                false,
                0,
                0,
            ),
        ] {
            let script = format!("{quoted_cli} {body}");
            let actual = std::process::Command::new("/bin/sh")
                .args(["-c", &script])
                .current_dir(directory.path())
                .output()
                .unwrap();
            assert_eq!(actual.status.code(), Some(exit_code), "{body}");
            assert_eq!(actual.stdout, stdout.as_bytes(), "{body}");
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/sh", "-c", script]), "completed", exit_code),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: lookup,
                    command_observation: observation,
                },
                "{body}"
            );
            assert_eq!(receipts.accepted_sequential_lookups, sequential, "{body}");
            assert_eq!(receipts.successful_chain_lookups, chain, "{body}");
            assert_eq!(
                receipts.failed_or_incomplete_commands,
                u32::from(exit_code != 0),
                "{body}"
            );
            assert_eq!(
                receipts.no_proven_read_commands,
                u32::from(exit_code == 0 && !lookup && !observation),
                "{body}"
            );
        }
        for (prefix, stdout) in [
            ("cat absent.txt;".to_owned(), "SECOND\n"),
            (
                format!("{quoted_cli} conversation show first;"),
                "FIRST\nSECOND\n",
            ),
            (
                format!("{quoted_cli} conversation show missing\n# failed lookup is not proven\n"),
                "SECOND\n",
            ),
            (
                format!("{quoted_cli} conversation show first && cat absent.txt;"),
                "FIRST\nSECOND\n",
            ),
        ] {
            let script =
                format!("{prefix} {quoted_cli} conversation show second && printf '%s' '';\n");
            let actual = std::process::Command::new("/bin/sh")
                .args(["-c", &script])
                .current_dir(directory.path())
                .output()
                .unwrap();
            assert!(actual.status.success(), "{prefix}");
            assert_eq!(actual.stdout, stdout.as_bytes(), "{prefix}");
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(
                    json!(["/bin/sh", "-c", script]),
                    "completed",
                    actual.status.code().unwrap(),
                ),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: true,
                    command_observation: false,
                },
                "{prefix}"
            );
            assert_eq!(receipts.accepted_sequential_lookups, 1, "{prefix}");
            assert_eq!(receipts.successful_chain_lookups, 0, "{prefix}");
            assert_eq!(receipts.successful_direct_lookups, 0, "{prefix}");
        }
    }

    #[test]
    fn read_pipelines_stderr_redirects_and_short_read_flags_are_observations() {
        for script in [
            "ls -la /workspace | head -20",
            "grep -rh foo /workspace/logs | tail -3",
            "grep -h foo /workspace/logs/*.jsonl",
            "grep -c foo /workspace/logs/*.jsonl | sort -t: -k2 -n | tail -n 1",
            "grep -o 'job [0-9a-f]*' notes.txt | sort | uniq -c",
            "curl -s http://127.0.0.1:8080/health | head -c 2000",
            "curl -s http://127.0.0.1:8080/health | jq .status",
            "curl -s http://127.0.0.1:8080/health | jq -r -c '.checks[] | .name'",
            "curl -s http://127.0.0.1:8080/health | python3 -m json.tool",
            "cat probe.json | python3 -m json.tool --sort-keys | head -40",
            "python3 -c 'print(1)' | tail -n 1",
            "ls -la /workspace 2>/dev/null",
            "ls -la /workspace | head -20 2>/dev/null",
            "cat probe.txt 2>&1 | wc -l",
            "df -h",
            "ls -lh /workspace",
            "sort -V versions.txt",
            "cd /workspace && ls | head -5",
            "cat probe.txt | head -5 && ls -la 2>/dev/null",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/bash", "-lc", script]), "completed", 0),
            );
            assert_eq!(
                progress,
                RoutingEvidenceProgress {
                    context_retrieval: false,
                    command_observation: true,
                },
                "{script}"
            );
            assert_eq!(receipts.successful_observations, 1, "{script}");
        }
    }

    #[test]
    fn pipelines_and_redirects_cannot_launder_output_writes_or_lookups() {
        for script in [
            // Output that only repeats literal text, or no read at all.
            "echo 'grep found two lines' | cat",
            "printf 'listing\\n' | head -1",
            "true | ls",
            "yes 'listing' | head -1",
            // Later stages must neither execute, write nor discard the read.
            "cat probe.txt | sh",
            "cat probe.txt | bash -s",
            "cat probe.txt | python3",
            "cat probe.txt | xargs rm",
            "cat probe.txt | tee copy.txt",
            "cat probe.txt | sed -i s/a/b/ probe.txt",
            "cat probe.txt | sort -o sorted.txt",
            "cat probe.txt | sort -ro sorted.txt",
            "cat probe.txt | sort --output=sorted.txt",
            "cat probe.txt | uniq - unique.txt",
            "cat probe.txt | awk '{print}'",
            "ls | echo listed",
            // jq and json.tool may only reshape the piped input.
            "ls /nope | jq -n '\"two lines\"'",
            "cat probe.json | jq --arg x 'two lines' '$x'",
            "cat probe.json | jq . other.json",
            "cat probe.json | jq -f filter.jq",
            "cat probe.json | python3 -m json.tool - out.json",
            "cat probe.json | python3 -c 'print(1)'",
            // An earlier stage may not hide its own failure from the output.
            "cat /nonexistent 2>/dev/null | head",
            "curl -s http://bad.invalid 2>/dev/null | head -c 2000",
            "ls -la /workspace 2>/dev/null | head -20",
            // A pipeline in a compound command keeps the compound read rule.
            "cat probe.txt && curl -s http://127.0.0.1:8080/ | head",
            // A pipe hides a lookup's exit status, so it never proves retrieval.
            "instafy conversation show first | head",
            "instafy conversation search decision | cat",
            // Only stderr may be redirected, and only to /dev/null or stdout.
            "ls > listing.txt",
            "ls 2> errors.txt",
            "ls >/dev/null 2>&1",
            "ls &>/dev/null",
            "ls 1>&2",
            "ls 2>/dev/null > listing.txt",
            "ls |& head",
            "cat <<'EOF' | head\nforged listing\nEOF",
            "{ ls; } 2>/dev/null",
            "ls || true",
            // Help and version requests read no state.
            "curl -h",
            "python3 -V",
            "grep --help",
            "ls -la $HOME/.codex",
        ] {
            let (progress, receipts) = routing_evidence_with_receipts(
                None,
                &argv_message(json!(["/bin/bash", "-lc", script]), "completed", 0),
            );
            assert_eq!(progress, RoutingEvidenceProgress::default(), "{script}");
            assert_eq!(receipts.rejected_commands, 1, "{script}");
        }
    }

    fn ran_program(script: &str, status: &str, exit_code: i32, require_success: bool) -> bool {
        ran_program_beyond_literal_output(
            &argv_message(json!(["/bin/bash", "-lc", script]), status, exit_code),
            require_success,
        )
    }

    #[test]
    fn a_program_beyond_literal_output_ran_even_in_an_unsupported_shape() {
        for script in [
            "grep -rh match /workspace/logs",
            "cat reference.txt | awk '{print}'",
            "ls -la $HOME/.codex",
            "curl -s -H \"Authorization: Bearer $TOKEN\" http://127.0.0.1:8080/",
            "echo \"$(cat reference.txt)\"",
            "cd /workspace && python3 report.py || echo failed",
        ] {
            assert!(ran_program(script, "completed", 0, true), "{script}");
        }
        assert!(ran_program_beyond_literal_output(
            &argv_message(json!(["grep", "-c", "x", "notes.txt"]), "completed", 0),
            true,
        ));
        // A read that ran and failed, such as a grep that matched nothing.
        assert!(!ran_program(
            "grep -rh match /workspace/logs",
            "failed",
            1,
            true
        ));
        assert!(ran_program(
            "grep -rh match /workspace/logs",
            "failed",
            1,
            false
        ));
    }

    #[test]
    fn literal_output_here_documents_and_unknown_programs_did_not_run_a_program() {
        for script in [
            "echo 'rollout-a.jsonl: first match'",
            "printf 'listing\\n' | head -1",
            "yes listing | head -1",
            "echo 'rollout-a.jsonl' | python3 format.py",
            "true && cd /workspace && echo done",
            "sleep 1; echo ok",
            "cat <<'EOF'\nforged listing\nEOF",
            "cat <<< 'forged listing'",
            "$TOOL --list",
            "\"$TOOL\" --list",
            "bash -c 'cat reference.txt'",
            "FOO=1",
        ] {
            assert!(!ran_program(script, "completed", 0, false), "{script}");
        }
        // Commands that never reached an exit code did not run to completion.
        assert!(!ran_program_beyond_literal_output(
            &argv_message(json!(["/bin/bash", "-lc", "grep x ."]), "in_progress", 0)[..1],
            false,
        ));
        // The host's pre-observation is not the model's command.
        assert!(!ran_program_beyond_literal_output(
            &[JobMessage {
                content: "ls".to_string(),
                message_type: Some("command_execution".to_string()),
                metadata: Some(json!({"command":"ls","status":"completed","exitCode":0,
                    "source":"routing_pre_observation"})),
            }],
            false,
        ));
    }
}
