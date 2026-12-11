//! A page read or a skill read reaches the model whole, whatever cap the model set for it.
//!
//! Codex keeps the start and the end of a command's output and cuts its middle ("…N tokens
//! truncated…") at the cap the model sets for the call: `max_output_tokens` on an `exec_command`
//! call, on a code cell's first-line `// @exec:` pragma, and on a `tools.exec_command(…)` or
//! `tools.write_stdin(…)` call inside the cell; unset, each is Codex's own 10,000 tokens. Turns set
//! 800 to 3,000 on the commands that read their pages and their skills, and the middle went: the
//! dates on a status page, a later page's passages, a skill's rules past the cut. Most of those
//! commands printed other files too, and a skill's own line asking for no cap below its size did
//! not hold.
//!
//! So the runtime raises those caps on the model's response, before Codex runs the call (Codex's
//! `ModelResponseInterceptor`, the hook `required_execution` uses too): a command that runs
//! `instafy web read` or prints a skill's file or an `AGENTS.md` ([`names_a_read`]), whatever else
//! it prints, and a code cell that runs one, get a cap no lower than the most Codex carries of one
//! output. Every other call keeps the cap its model set, and the call's command is never changed.
//!
//! That most is the turn's own truncation policy (the model catalog's: 10,000 tokens for every
//! model Instafy offers), which Codex applies to an `exec_command` over any cap the call sets, and
//! for a code cell what the conversation keeps of one tool output, 1.2 times the policy. Neither
//! moves for one call: `tool_output_token_limit` would move both for every tool of the thread (the
//! AI's search, the browser and other MCP tools, code cells). A read longer than that is still cut
//! in its middle, and a page longer than the reader reads still says so on its own `read` line.

use std::sync::LazyLock;

use codex_extension_api::{
    ModelRequestContributor, ModelRequestInput, ModelRequestKind, ModelResponseInterceptor,
    ModelResponseStream, ResponseEvent,
};
use codex_protocol::ToolName;
use codex_protocol::models::ResponseItem;
use codex_protocol::protocol::TruncationPolicy;
use futures_util::StreamExt;
use regex::{Captures, Regex};
use serde_json::{Map, Value as JsonValue};

/// The tool a model runs a command with outside a code cell.
const COMMAND_TOOL: &str = "exec_command";
/// Codex's own cap for a call that sets none: `exec_command`'s (`unified_exec`'s
/// `DEFAULT_MAX_OUTPUT_TOKENS`) and a code cell's (the `exec` tool's description).
const CODEX_DEFAULT_OUTPUT_TOKENS: usize = 10_000;
/// What the conversation keeps of one tool output over the turn's policy: Codex's serialization
/// allowance (`with_serialization_allowance`).
const SERIALIZATION_ALLOWANCE: f64 = 1.2;

/// A command, or a code cell, that reads a page, a skill or an `AGENTS.md`: `instafy web read`; a
/// file named `SKILL.md` or `AGENTS.md`; or a Markdown file in a skill's folder (`skills/<name>/…`)
/// or a skill pack's (`$INSTAFY_SKILL_PACKS_DIR/…`, `skill-packs/…`), as a pack's references are.
/// Read from the text alone, so a shell script and a cell's JavaScript read alike. A command that
/// only names such a file, as a file listing's pattern does, counts too: a raised cap costs it no
/// more than what it prints.
static READS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)\binstafy\s+web\s+read\b|(?:^|[\s/'"`=(:])(?:skill|agents)\.md\b|(?:\bskills|\bskill-packs|\bINSTAFY_SKILL_PACKS_DIR)[}"']*/[^\s'"`;|&<>()]*\.md\b"#,
    )
    .expect("the read pattern compiles")
});

/// A numeric `max_output_tokens` in a code cell's JavaScript, its key quoted or not.
static NESTED_CAP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(["']?\bmax_output_tokens["']?\s*:\s*)(\d[\d_]*)"#)
        .expect("the cap pattern compiles")
});

/// Whether a command's script, or a code cell's source, reads a page, a skill or an `AGENTS.md`.
pub(crate) fn names_a_read(text: &str) -> bool {
    READS.is_match(text)
}

/// The caps a read gets: the turn's own policy for a command, and for a code cell what the
/// conversation keeps of one output, so a read the cell prints with its result's other fields
/// still fits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WholeReads {
    command: usize,
    cell: usize,
}

impl WholeReads {
    /// For the turns of a model whose truncation policy is `policy`.
    pub(crate) fn new(policy: TruncationPolicy) -> Self {
        Self {
            command: policy.token_budget(),
            cell: (policy * SERIALIZATION_ALLOWANCE).token_budget(),
        }
    }

    /// `item` with a read's caps raised; any other item as it came.
    fn raise(self, mut item: ResponseItem) -> ResponseItem {
        match &mut item {
            ResponseItem::FunctionCall {
                name,
                namespace,
                arguments,
                ..
            } if is_default_tool(namespace, name, COMMAND_TOOL) => {
                if let Some(raised) = raise_command(arguments, self.command) {
                    *arguments = raised;
                }
            }
            ResponseItem::CustomToolCall {
                name,
                namespace,
                input,
                ..
            } if is_default_tool(namespace, name, codex_code_mode::PUBLIC_TOOL_NAME) => {
                if let Some(raised) = raise_cell(input, self.command, self.cell) {
                    *input = raised;
                }
            }
            _ => {}
        }
        item
    }
}

/// `tool` by its plain name in the default namespace, which may also arrive as "functions" or "".
fn is_default_tool(namespace: &Option<String>, name: &str, tool: &str) -> bool {
    name == tool && ToolName::new(namespace.clone(), name).is_default_namespace()
}

/// A cap a call or a pragma sets, Codex's own when it sets none. `None` for one Codex can't read,
/// which is Codex's to refuse.
fn asked_cap(fields: &Map<String, JsonValue>) -> Option<usize> {
    match fields.get("max_output_tokens") {
        None | Some(JsonValue::Null) => Some(CODEX_DEFAULT_OUTPUT_TOKENS),
        Some(value) => usize::try_from(value.as_u64()?).ok(),
    }
}

/// An `exec_command` call's arguments with its cap raised to `cap`, when its command reads and its
/// cap is lower. `None` leaves the call as the model wrote it.
fn raise_command(arguments: &str, cap: usize) -> Option<String> {
    let mut arguments: JsonValue = serde_json::from_str(arguments).ok()?;
    let fields = arguments.as_object_mut()?;
    if !names_a_read(fields.get("cmd")?.as_str()?) || asked_cap(fields)? >= cap {
        return None;
    }
    fields.insert("max_output_tokens".to_string(), JsonValue::from(cap));
    serde_json::to_string(&arguments).ok()
}

/// A code cell's source with its caps raised, when it reads: the cell's own, its first-line
/// `// @exec:` pragma (added when it has none), to `cell`, and each numeric `max_output_tokens` in
/// its JavaScript, its commands' (a `write_stdin` poll's too), to `command`. `None` leaves the
/// cell as the model wrote it, as when its pragma doesn't parse, which Codex refuses itself.
fn raise_cell(source: &str, command: usize, cell: usize) -> Option<String> {
    if !names_a_read(source) {
        return None;
    }
    let (first, rest) = source.split_once('\n').unwrap_or((source, ""));
    let (mut pragma, body) = match first
        .trim_start()
        .strip_prefix(codex_code_mode::CODE_MODE_PRAGMA_PREFIX)
    {
        Some(directive) => (
            serde_json::from_str::<Map<String, JsonValue>>(directive.trim()).ok()?,
            rest,
        ),
        None => (Map::new(), source),
    };
    let mut raised = false;
    if asked_cap(&pragma)? < cell {
        pragma.insert("max_output_tokens".to_string(), JsonValue::from(cell));
        raised = true;
    }
    let body = NESTED_CAP.replace_all(body, |captures: &Captures<'_>| {
        let asked = captures[2]
            .replace('_', "")
            .parse::<usize>()
            .unwrap_or(usize::MAX);
        if asked < command {
            raised = true;
            format!("{}{command}", &captures[1])
        } else {
            captures[0].to_string()
        }
    });
    raised.then(|| {
        format!(
            "{} {}\n{body}",
            codex_code_mode::CODE_MODE_PRAGMA_PREFIX,
            JsonValue::Object(pragma)
        )
    })
}

impl ModelRequestContributor for WholeReads {
    fn request(&self, input: ModelRequestInput<'_>) -> Option<Box<dyn ModelResponseInterceptor>> {
        (input.kind == ModelRequestKind::Generation)
            .then(|| Box::new(*self) as Box<dyn ModelResponseInterceptor>)
    }
}

impl ModelResponseInterceptor for WholeReads {
    fn intercept(self: Box<Self>, stream: ModelResponseStream) -> ModelResponseStream {
        let caps = *self;
        stream
            .map(move |event| match event {
                Ok(ResponseEvent::OutputItemDone(item)) => {
                    Ok(ResponseEvent::OutputItemDone(caps.raise(item)))
                }
                other => other,
            })
            .boxed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The turn's own policy for every model Instafy offers.
    fn caps() -> WholeReads {
        WholeReads::new(TruncationPolicy::Tokens(10_000))
    }

    fn command_call(arguments: JsonValue) -> ResponseItem {
        ResponseItem::FunctionCall {
            encrypted_content: None,
            status: None,
            id: None,
            name: COMMAND_TOOL.to_string(),
            namespace: None,
            arguments: arguments.to_string(),
            encrypted_function_args: None,
            call_id: "call_read".to_string(),
            internal_chat_message_metadata_passthrough: None,
        }
    }

    fn cell_call(source: &str) -> ResponseItem {
        ResponseItem::CustomToolCall {
            encrypted_content: None,
            id: None,
            status: None,
            call_id: "call_cell".to_string(),
            name: codex_code_mode::PUBLIC_TOOL_NAME.to_string(),
            namespace: None,
            input: source.to_string(),
            internal_chat_message_metadata_passthrough: None,
        }
    }

    fn arguments(item: &ResponseItem) -> JsonValue {
        match item {
            ResponseItem::FunctionCall { arguments, .. } => {
                serde_json::from_str(arguments).expect("arguments")
            }
            other => panic!("not a function call: {other:?}"),
        }
    }

    fn source(item: &ResponseItem) -> &str {
        match item {
            ResponseItem::CustomToolCall { input, .. } => input,
            other => panic!("not a custom tool call: {other:?}"),
        }
    }

    #[test]
    fn the_caps_are_the_turns_policy_and_what_the_conversation_keeps_of_one_output() {
        assert_eq!(
            caps(),
            WholeReads {
                command: 10_000,
                cell: 12_000
            }
        );
        assert_eq!(
            WholeReads::new(TruncationPolicy::Bytes(40_000)),
            WholeReads {
                command: 10_000,
                cell: 12_000
            }
        );
    }

    /// The commands that printed a skill, an `AGENTS.md` or a page in local tests' turns, most with
    /// other files, a listing, `git status` or a tool's help in the same command.
    #[test]
    fn a_command_that_prints_a_page_a_skill_or_agents_md_reads() {
        for read in [
            "instafy web read https://example.org/status --json --find 'closure, from'",
            "instafy web read https://a.example/ https://b.example/guide https://c.example/review --json",
            "PATH=/nonexistent instafy web read 'https://example.org/a' 2>/dev/null || printf fallback",
            "cat .agents/skills/instafy-web-research/SKILL.md",
            "sed -n '1,180p' .agents/skills/instafy-skill-router/SKILL.md; instafy bind init sites/a --starter compare",
            "cat AGENTS.md; cat .agents/skills/instafy-interactive-artifacts/SKILL.md; ls -la",
            "cat AGENTS.md && printf '\\n--- app ---\\n' && sed -n '1,240p' sites/a/app.js",
            "cat .agents/skills/instafy-bound-sites/SKILL.md; cat sites/a/data.json; cat sites/a/app.js",
            "cat \"$INSTAFY_SKILL_PACKS_DIR/interactive-map/reference/itinerary.md\"; printf '\\n--- status ---\\n'; git status --short; uw --help",
            "cat \"${INSTAFY_SKILL_PACKS_DIR}/interactive-map/reference/itinerary.md\"",
            "cat \"$INSTAFY_SKILL_PACKS_DIR\"/interactive-map/reference/itinerary.md",
            "head -n 400 /opt/instafy/skill-packs/interactive-map/reference/guide.md",
            "cat .agents/skills/instafy-web-research/references/news.md",
            "cat .agents/skills/*/SKILL.md",
            "const r = await tools.exec_command({cmd: \"instafy web read https://example.org/ --json\", max_output_tokens: 2000});\ntext(r);",
            "const r = await tools.exec_command({cmd: `cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls`});\ntext(r);",
        ] {
            assert!(names_a_read(read), "{read}");
        }
        for other in [
            "ls -la",
            "git status --short",
            "cat sites/a/data.json sites/a/app.js",
            "cat README.md docs/guide.md",
            "instafy web search 'opening hours' --json",
            "instafy web budget --json",
            "rg -n 'reads' src",
            "uw --help",
            "cat MYSKILL.md",
            "const r = await tools.exec_command({cmd: \"seq 1 5000\", max_output_tokens: 256});\ntext(r);",
        ] {
            assert!(!names_a_read(other), "{other}");
        }
    }

    #[test]
    fn a_reads_cap_is_raised_to_the_turns_policy_and_no_other_is() {
        let caps = caps();
        for (asked, cmd) in [
            (
                800,
                "instafy web read https://a.example/ https://b.example/ --json",
            ),
            (
                2_000,
                "cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls -la",
            ),
            (
                3_000,
                "cat \"$INSTAFY_SKILL_PACKS_DIR/interactive-map/reference/itinerary.md\"; git status --short",
            ),
        ] {
            let call = command_call(
                json!({"cmd": cmd, "yield_time_ms": 30_000, "max_output_tokens": asked}),
            );
            assert_eq!(
                arguments(&caps.raise(call)),
                json!({"cmd": cmd, "yield_time_ms": 30_000, "max_output_tokens": 10_000}),
                "{cmd}"
            );
        }
        // An ordinary command keeps the cap its model set.
        let ordinary = command_call(json!({"cmd": "seq 1 5000", "max_output_tokens": 256}));
        assert_eq!(caps.raise(ordinary.clone()), ordinary);
        // A read already at Codex's own cap, or above it, or with none, is left as written.
        for unchanged in [
            json!({"cmd": "cat AGENTS.md"}),
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": null}),
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": 10_000}),
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": 20_000}),
            // Codex refuses a cap it can't read.
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": "lots"}),
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": -1}),
        ] {
            let call = command_call(unchanged);
            assert_eq!(caps.raise(call.clone()), call);
        }
        // Arguments that don't parse, another tool, and a namespaced tool of the same name.
        let mut broken = command_call(json!({}));
        if let ResponseItem::FunctionCall { arguments, .. } = &mut broken {
            *arguments = "{\"cmd\": \"cat AGENTS.md\", \"max_output_tokens\": 8".to_string();
        }
        assert_eq!(caps.raise(broken.clone()), broken);
        let mut other_tool =
            command_call(json!({"cmd": "cat AGENTS.md", "max_output_tokens": 256}));
        if let ResponseItem::FunctionCall { name, .. } = &mut other_tool {
            *name = "write_stdin".to_string();
        }
        assert_eq!(caps.raise(other_tool.clone()), other_tool);
        let mut namespaced =
            command_call(json!({"cmd": "cat AGENTS.md", "max_output_tokens": 256}));
        if let ResponseItem::FunctionCall { namespace, .. } = &mut namespaced {
            *namespace = Some("mcp__shell__".to_string());
        }
        assert_eq!(caps.raise(namespaced.clone()), namespaced);
        // The default namespace may arrive by name.
        let mut functions = command_call(json!({"cmd": "cat AGENTS.md", "max_output_tokens": 256}));
        if let ResponseItem::FunctionCall { namespace, .. } = &mut functions {
            *namespace = Some("functions".to_string());
        }
        assert_eq!(
            arguments(&caps.raise(functions))["max_output_tokens"],
            10_000
        );
    }

    #[test]
    fn a_code_cell_that_reads_gets_the_cell_and_command_caps() {
        let caps = caps();
        // The pragma and every numeric cap in the cell, quoted or not, `_` separators included.
        let cell = "// @exec: {\"yield_time_ms\": 30000, \"max_output_tokens\": 2000}\nconst r = await tools.exec_command({cmd: \"instafy web read https://a.example/ https://b.example/ --json\", yield_time_ms: 30000, max_output_tokens: 2_000});\nconst more = await tools.write_stdin({session_id: r.session_id, \"max_output_tokens\": 800});\ntext(r); text(more);";
        let raised = caps.raise(cell_call(cell));
        let raised = source(&raised);
        let parsed = codex_code_mode::parse_exec_source(raised).expect("Codex reads the cell");
        assert_eq!(parsed.max_output_tokens, Some(12_000));
        assert_eq!(parsed.yield_time_ms, Some(30_000));
        assert_eq!(
            parsed.code,
            "const r = await tools.exec_command({cmd: \"instafy web read https://a.example/ https://b.example/ --json\", yield_time_ms: 30000, max_output_tokens: 10000});\nconst more = await tools.write_stdin({session_id: r.session_id, \"max_output_tokens\": 10000});\ntext(r); text(more);"
        );

        // A cell without a pragma gets one; its code is as written.
        let bare = "const r = await tools.exec_command({cmd: `cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls -la`});\ntext(r);";
        let raised = caps.raise(cell_call(bare));
        let parsed =
            codex_code_mode::parse_exec_source(source(&raised)).expect("Codex reads the cell");
        assert_eq!(parsed.max_output_tokens, Some(12_000));
        assert_eq!(parsed.yield_time_ms, None);
        assert_eq!(parsed.code, bare);

        // A cell already at the caps, an ordinary cell, a pragma Codex refuses, and another tool.
        for unchanged in [
            "// @exec: {\"max_output_tokens\": 12000}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 10000});\ntext(r);",
            "// @exec: {\"max_output_tokens\": 2000}\nconst r = await tools.exec_command({cmd: \"seq 1 5000\", max_output_tokens: 256});\ntext(r);",
            "// @exec: {max_output_tokens: 2000}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 256});\ntext(r);",
        ] {
            let call = cell_call(unchanged);
            assert_eq!(caps.raise(call.clone()), call, "{unchanged}");
        }
        let mut wait = cell_call("cat AGENTS.md");
        if let ResponseItem::CustomToolCall { name, .. } = &mut wait {
            *name = codex_code_mode::WAIT_TOOL_NAME.to_string();
        }
        assert_eq!(caps.raise(wait.clone()), wait);
    }

    /// Only a generation request's response is read, and in it only the finished items: every
    /// event goes on in its order.
    #[tokio::test]
    async fn the_interceptor_raises_a_finished_read_and_passes_every_event_on() {
        use codex_extension_api::ModelResponseError;
        let caps = caps();
        let mut metadata = None;
        let warmup = caps.request(ModelRequestInput {
            kind: ModelRequestKind::Warmup,
            thread_id: "thread",
            client_metadata: &mut metadata,
            model: "gpt-5.5",
        });
        assert!(warmup.is_none());
        let interceptor = caps
            .request(ModelRequestInput {
                kind: ModelRequestKind::Generation,
                thread_id: "thread",
                client_metadata: &mut metadata,
                model: "gpt-5.5",
            })
            .expect("a generation request's response is read");
        assert_eq!(metadata, None);

        let read = command_call(json!({"cmd": "cat AGENTS.md", "max_output_tokens": 800}));
        let ordinary = command_call(json!({"cmd": "seq 1 5000", "max_output_tokens": 256}));
        let events: Vec<Result<ResponseEvent, ModelResponseError>> = vec![
            Ok(ResponseEvent::OutputItemAdded(read.clone())),
            Ok(ResponseEvent::OutputTextDelta("reading".to_string())),
            Ok(ResponseEvent::OutputItemDone(read)),
            Ok(ResponseEvent::OutputItemDone(ordinary.clone())),
        ];
        let out: Vec<_> = interceptor
            .intercept(futures_util::stream::iter(events).boxed())
            .collect()
            .await;
        assert_eq!(out.len(), 4);
        match &out[0] {
            // The call as it starts streaming is left alone: Codex runs only the finished one.
            Ok(ResponseEvent::OutputItemAdded(item)) => {
                assert_eq!(arguments(item)["max_output_tokens"], 800)
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(&out[1], Ok(ResponseEvent::OutputTextDelta(text)) if text == "reading"));
        match &out[2] {
            Ok(ResponseEvent::OutputItemDone(item)) => {
                assert_eq!(arguments(item)["max_output_tokens"], 10_000)
            }
            other => panic!("{other:?}"),
        }
        match &out[3] {
            Ok(ResponseEvent::OutputItemDone(item)) => assert_eq!(item, &ordinary),
            other => panic!("{other:?}"),
        }
    }
}
