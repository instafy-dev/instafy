//! Page, connected chat and skill reads and web searches get the largest output cap the
//! turn allows, even if the model requests a smaller one.
//!
//! Codex keeps the start and the end of a command's output and cuts its middle ("…N tokens
//! truncated…"). An `exec_command` call's output is cut at the smaller of the cap the call sets
//! (`max_output_tokens`, 10,000 tokens when unset) and the turn's own truncation policy. In a code
//! cell, a `tools.exec_command(…)` or `tools.write_stdin(…)` result is cut at its call's own cap
//! only, and comes back whole when the call sets none; what the cell prints is then cut at the cap
//! of its first-line `// @exec:` pragma (10,000 tokens when unset). A command still running when
//! its call's yield time is up (10 seconds when unset) hands back what it printed so far, and the
//! rest comes with a later poll, at that poll's cap. Turns set caps of 800 to 3,000 tokens on the
//! commands that read their pages and their skills, and the middle went: the dates on a status
//! page, a later page's passages, a skill's rules past the cut. Most of those commands printed
//! other files too, and a skill's own line asking for no cap below its size did not hold.
//!
//! So the runtime raises those numbers on the model's response, before Codex runs the call (Codex's
//! `ModelResponseInterceptor`, the hook `required_execution` uses too). A command that runs
//! `instafy web read`, reads connected chats or prints a skill or `AGENTS.md` ([`names_a_read`]), whatever else
//! it prints, gets a cap no lower than the most Codex carries of one output, and Codex's longest
//! yield time, so a read that ends within 30 seconds comes back whole in its own call:
//! - an `exec_command` call gets the turn's own policy;
//! - a code cell that reads gets what the conversation keeps of one output, less room for the lines
//!   Codex puts above it, on its pragma; each `tools.exec_command({…})` call in it whose own
//!   arguments name a read, and each `tools.write_stdin({…})` poll in it, which continues its read,
//!   get a cap that never cuts, so the cell's own cap makes the only cut; a pragma with a shorter
//!   yield time gets the longest.
//!
//! A code cell that runs the AI's own web search (`tools.web__run(…)`, [`runs_the_search`]) gets
//! the same pragma: the search's text reaches the model as what the cell prints, cut at the cell's
//! cap, and a turn's lower cap cut it in its middle, between two results' heads, and the results
//! there were gone. The search bridge keeps that text within Codex's default cap, less room for the
//! line under a search that ran fewer queries and a few lines of the cell's own (openai-proxy-server
//! `search_bridge::text_limit`), so the raised cap keeps it whole with them.
//!
//! Only those numbers change, in those calls' own argument objects, and a read's call that sets no
//! yield time gets one. No command's text changes, nothing inside a string or a comment, and no
//! other call's cap: every other call keeps what its model set. A call that changed loses the
//! encrypted copy its provider may send of it.
//!
//! That most is the turn's own truncation policy (the model catalog's: 10,000 tokens for every
//! model Instafy offers) for an `exec_command`, and for a code cell what the conversation keeps of
//! one tool output, 1.2 times the policy, less 100 tokens for Codex's lines above it: 11,900.
//! Neither moves for one call: `tool_output_token_limit` would move both for every tool of the
//! thread (the AI's search, the browser and other MCP tools, code cells). A read longer than that
//! is still cut in its middle, and a page longer than the reader reads still says so on its own
//! `read` line. A read still running after 30 seconds hands its rest to a poll, which keeps its own
//! cap outside the read's cell.

use std::borrow::Cow;
use std::sync::LazyLock;

use codex_extension_api::{
    ModelRequestContributor, ModelRequestInput, ModelRequestKind, ModelResponseInterceptor,
    ModelResponseStream, ResponseEvent,
};
use codex_protocol::ToolName;
use codex_protocol::models::ResponseItem;
use codex_protocol::protocol::TruncationPolicy;
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{Map, Value as JsonValue};

/// The tool a model runs a command with outside a code cell.
const COMMAND_TOOL: &str = "exec_command";
/// Codex's own cap for a call that sets none: `exec_command`'s (`unified_exec`'s
/// `DEFAULT_MAX_OUTPUT_TOKENS`) and a code cell's (the `exec` tool's description).
const CODEX_DEFAULT_OUTPUT_TOKENS: usize = 10_000;
/// How long Codex waits for a command whose call sets no yield time (`exec_command`'s default).
const CODEX_DEFAULT_YIELD_MS: u64 = 10_000;
/// The longest Codex waits for a command before it hands back what the command printed so far
/// (`unified_exec`'s `MAX_YIELD_TIME_MS`). A command that ends sooner comes back when it ends.
const LONGEST_YIELD_MS: u64 = 30_000;
/// What the conversation keeps of one tool output over the turn's policy: Codex's serialization
/// allowance (`with_serialization_allowance`).
const SERIALIZATION_ALLOWANCE: f64 = 1.2;
/// Room for the lines Codex puts above a cell's output once the cell's cap has cut it (its status,
/// its wall time, `Output:`), which the conversation's own cut counts too: an output at a cap of
/// all the conversation keeps would lose its middle a second time.
const CELL_HEADER_TOKENS: usize = 100;
/// A cap on a command in a code cell that never cuts it: Codex keeps at most 1 MiB of a
/// command's output (`UNIFIED_EXEC_OUTPUT_MAX_TOKENS`, at its four bytes a token), so the cell's
/// own cap makes the only cut.
const UNCUT_COMMAND_TOKENS: u64 = 262_144;
/// The deepest a cell's template literals may nest before its calls are left as written.
const MAX_TEMPLATE_NESTING: usize = 32;

/// A command or cell that reads a page, connected conversation, skill or `AGENTS.md`. This includes a
/// file named `SKILL.md` or `AGENTS.md`; or a Markdown file in a skill's folder (`skills/<name>/…`)
/// or a skill pack's (`$INSTAFY_SKILL_PACKS_DIR/…`, `skill-packs/…`, or the folder a pack's
/// `--pack-dir` prints), as a pack's references are. Read from the text alone, so a shell script
/// and a cell's JavaScript, its quotes escaped, read alike. A command that only names such a file,
/// as a file listing's pattern does, counts too: a raised cap costs it no more than what it prints.
static READS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)\binstafy\s+(?:web\s+read\b|conversation\s+(?:list|show)\b[^;|&\n]*?--(?:connected|from-space)\b)|(?:^|[\s/'"`=(:])(?:skill|agents)\.md\b|(?:\bskills|\bskill-packs|\bINSTAFY_SKILL_PACKS_DIR|--pack-dir\))[}"'\\]*/[^\s'"`;|&<>()]*\.md\b"#,
    )
    .expect("the read pattern compiles")
});

/// Whether a command or code cell names a read that needs the full output budget.
pub(crate) fn names_a_read(text: &str) -> bool {
    READS.is_match(text)
}

/// The AI's own web search as a code cell names it: Codex's `web` namespace and `run` tool
/// (`tools.web__run({…})`). Read from the text alone, as a read is.
static SEARCHES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bweb__run\b").expect("the search pattern compiles"));

/// Whether a code cell's source runs the AI's own web search.
fn runs_the_search(source: &str) -> bool {
    SEARCHES.is_match(source)
}

/// The caps a read gets: the turn's own policy for a command, and in a code cell what the
/// conversation keeps of one output less the room for Codex's lines above it, so a read the cell
/// prints with its result's other fields still fits.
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
            cell: (policy * SERIALIZATION_ALLOWANCE)
                .token_budget()
                .saturating_sub(CELL_HEADER_TOKENS),
        }
    }

    /// `item` with a read's caps and yield time raised; any other item as it came.
    fn raise(self, mut item: ResponseItem) -> ResponseItem {
        let (raised, call) = match &mut item {
            ResponseItem::FunctionCall {
                name,
                namespace,
                arguments,
                ..
            } if is_default_tool(namespace, name, COMMAND_TOOL) => {
                (raise_command(arguments, self.command), arguments)
            }
            ResponseItem::CustomToolCall {
                name,
                namespace,
                input,
                ..
            } if is_default_tool(namespace, name, codex_code_mode::PUBLIC_TOOL_NAME) => {
                (raise_cell(input, self.cell), input)
            }
            _ => return item,
        };
        if let Some(raised) = raised {
            *call = raised;
            // The provider's encrypted copy, when it sends one, holds the call as it was.
            item.clear_encrypted_content();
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

/// An `exec_command` call's arguments with its cap raised to `cap` and its yield time to the
/// longest, where they are lower, when its command reads. `None` leaves the call as the model
/// wrote it.
fn raise_command(arguments: &str, cap: usize) -> Option<String> {
    let mut arguments: JsonValue = serde_json::from_str(arguments).ok()?;
    let fields = arguments.as_object_mut()?;
    if !names_a_read(fields.get("cmd")?.as_str()?) {
        return None;
    }
    let asked_yield = match fields.get("yield_time_ms") {
        None | Some(JsonValue::Null) => CODEX_DEFAULT_YIELD_MS,
        Some(value) => value.as_u64()?,
    };
    let raise_cap = asked_cap(fields)? < cap;
    let raise_yield = asked_yield < LONGEST_YIELD_MS;
    if !raise_cap && !raise_yield {
        return None;
    }
    if raise_cap {
        fields.insert("max_output_tokens".to_string(), JsonValue::from(cap));
    }
    if raise_yield {
        fields.insert(
            "yield_time_ms".to_string(),
            JsonValue::from(LONGEST_YIELD_MS),
        );
    }
    serde_json::to_string(&arguments).ok()
}

/// A code cell's source with a read's numbers raised, when it reads or runs the AI's own web
/// search: its first-line `// @exec:` pragma's cap (the pragma added when it has none) to `cell`,
/// and, when one of its calls reads ([`raise_calls`]), those calls' caps to one that never cuts
/// and their yield time to the longest, and, when one reads or it searches, the pragma's yield time
/// to the longest where it sets a shorter one. `None` leaves the cell as the model wrote it, as
/// when its pragma doesn't parse, which Codex refuses itself.
fn raise_cell(source: &str, cell: usize) -> Option<String> {
    let searches = runs_the_search(source);
    if !searches && !names_a_read(source) {
        return None;
    }
    let (first, rest) = source.split_once('\n').unwrap_or((source, ""));
    let (mut pragma, code) = match first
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
    let (code, reads) = raise_calls(code);
    raised |= matches!(code, Cow::Owned(_));
    // Unset, a cell waits Codex's default for cells, 30 s or more.
    if let Some(asked) = pragma.get("yield_time_ms").filter(|value| !value.is_null()) {
        if asked.as_u64()? < LONGEST_YIELD_MS && (reads || searches) {
            pragma.insert(
                "yield_time_ms".to_string(),
                JsonValue::from(LONGEST_YIELD_MS),
            );
            raised = true;
        }
    }
    raised.then(|| {
        format!(
            "{} {}\n{code}",
            codex_code_mode::CODE_MODE_PRAGMA_PREFIX,
            JsonValue::Object(pragma)
        )
    })
}

/// A nested tool whose numbers a reading cell raises.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NestedTool {
    /// `tools.exec_command`.
    Command,
    /// `tools.write_stdin`.
    Stdin,
}

/// A nested call whose argument is an object literal: the indices of its `{` and its `}` tokens.
#[derive(Clone, Copy, Debug)]
struct NestedCall {
    tool: NestedTool,
    open: usize,
    close: usize,
}

/// A cell's code with the numbers of its calls that read raised, and whether one reads: each
/// `tools.exec_command({…})` call whose own arguments name a read gets a cap that never cuts and
/// the longest yield time (the key added when it sets none), and each `tools.write_stdin({…})` poll
/// in the cell (one that types nothing) a cap that never cuts. Only a numeric literal that is the
/// value of one of the call's own properties changes; as written when no call reads, or the code
/// doesn't lex.
fn raise_calls(code: &str) -> (Cow<'_, str>, bool) {
    let Some(tokens) = lex(code) else {
        return (Cow::Borrowed(code), false);
    };
    let calls = nested_calls(code, &tokens);
    let reading: Vec<bool> = calls
        .iter()
        .map(|call| {
            call.tool == NestedTool::Command
                && names_a_read(&code[tokens[call.open].start..tokens[call.close].end])
        })
        .collect();
    let reads = reading.contains(&true);
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for (call, reading) in calls.iter().zip(reading) {
        let properties = properties(code, &tokens, call.open, call.close);
        let value = |key: &str| {
            properties
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.map(|value| tokens[value]))
        };
        let raise = match call.tool {
            NestedTool::Command => reading,
            // A poll types nothing: it only collects what its command printed since.
            NestedTool::Stdin => {
                reads
                    && value("chars").is_none_or(|chars| {
                        chars.is_some_and(|chars| {
                            matches!(chars.kind, Kind::Text | Kind::Literal)
                                && chars.end - chars.start == 2
                        })
                    })
            }
        };
        if !raise {
            continue;
        }
        for (key, floor) in [
            ("max_output_tokens", UNCUT_COMMAND_TOKENS),
            ("yield_time_ms", LONGEST_YIELD_MS),
        ] {
            if key == "yield_time_ms" && call.tool != NestedTool::Command {
                continue;
            }
            match value(key) {
                Some(Some(token)) if token.kind == Kind::Number => {
                    if plain_number(token.text(code)).is_some_and(|asked| asked < floor) {
                        edits.push((token.start, token.end, floor.to_string()));
                    }
                }
                // A command waits Codex's 10 s when its call sets no yield time.
                None if key == "yield_time_ms" => {
                    let at = tokens[call.open].end;
                    edits.push((at, at, format!("{key}: {floor}, ")));
                }
                // Unset, a cap leaves the result whole; one held in a name stays the model's.
                _ => {}
            }
        }
    }
    if edits.is_empty() {
        return (Cow::Borrowed(code), reads);
    }
    edits.sort_by_key(|(start, _, _)| std::cmp::Reverse(*start));
    let mut raised = code.to_string();
    for (start, end, text) in edits {
        raised.replace_range(start..end, &text);
    }
    (Cow::Owned(raised), reads)
}

/// The cell's `tools.exec_command({…})` and `tools.write_stdin({…})` calls.
fn nested_calls(code: &str, tokens: &[Token]) -> Vec<NestedCall> {
    let mut calls = Vec::new();
    for (at, window) in tokens.windows(5).enumerate() {
        let [tools, dot, name, paren, brace] = window else {
            continue;
        };
        let tool = match (name.kind, name.text(code)) {
            (Kind::Name, "exec_command") => NestedTool::Command,
            (Kind::Name, "write_stdin") => NestedTool::Stdin,
            _ => continue,
        };
        if tools.kind != Kind::Name
            || tools.text(code) != "tools"
            || !dot.is_punct(code, b'.')
            || !paren.is_punct(code, b'(')
            || !brace.is_punct(code, b'{')
        {
            continue;
        }
        let open = at + 4;
        if let Some(close) = closing(code, tokens, open) {
            calls.push(NestedCall { tool, open, close });
        }
    }
    calls
}

/// The index of the token that closes the bracket at `open`.
fn closing(code: &str, tokens: &[Token], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (at, token) in tokens.iter().enumerate().skip(open) {
        if token.kind != Kind::Punct {
            continue;
        }
        match code.as_bytes()[token.start] {
            b'{' | b'(' | b'[' => depth += 1,
            b'}' | b')' | b']' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(at);
                }
            }
            _ => {}
        }
    }
    None
}

/// The object literal's own properties between `open` and `close`, by key (a name, or a string
/// without escapes), each with the index of its value's token when the value is that one token.
fn properties(
    code: &str,
    tokens: &[Token],
    open: usize,
    close: usize,
) -> Vec<(String, Option<usize>)> {
    let mut properties = Vec::new();
    let mut depth = 0usize;
    let mut at_key = true;
    for at in open + 1..close {
        let token = tokens[at];
        if token.kind == Kind::Punct {
            match code.as_bytes()[token.start] {
                b'{' | b'(' | b'[' => depth += 1,
                b'}' | b')' | b']' => depth = depth.saturating_sub(1),
                b',' if depth == 0 => {
                    at_key = true;
                    continue;
                }
                _ => {}
            }
            at_key = false;
            continue;
        }
        if depth > 0 || !at_key {
            continue;
        }
        at_key = false;
        let text = token.text(code);
        let key = match token.kind {
            Kind::Name => text,
            Kind::Text if !text.contains('\\') => &text[1..text.len() - 1],
            _ => continue,
        };
        let value = at + 2;
        let lone = tokens
            .get(at + 1)
            .is_some_and(|colon| colon.is_punct(code, b':'))
            && value < close
            && tokens[value].kind != Kind::Punct
            && (value + 1 == close || tokens[value + 1].is_punct(code, b','));
        properties.push((key.to_string(), lone.then_some(value)));
    }
    properties
}

/// A decimal integer literal's value, `_` separators allowed; `None` for any other number (one in
/// hex, with an exponent or a fraction, a BigInt, or a legacy octal).
fn plain_number(text: &str) -> Option<u64> {
    let digits = text.as_bytes();
    if !digits.first()?.is_ascii_digit()
        || !digits
            .iter()
            .all(|byte| byte.is_ascii_digit() || *byte == b'_')
        || (digits.len() > 1 && digits[0] == b'0')
    {
        return None;
    }
    text.replace('_', "").parse().ok()
}

/// What a token of a cell's JavaScript is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// A name or a keyword.
    Name,
    /// A numeric literal, as written.
    Number,
    /// A string literal, its quotes included.
    Text,
    /// A template literal with its substitutions, or a regular expression literal.
    Literal,
    /// Any other character.
    Punct,
}

/// A token of a cell's JavaScript, by its byte range.
#[derive(Clone, Copy, Debug)]
struct Token {
    kind: Kind,
    start: usize,
    end: usize,
}

impl Token {
    fn text(self, code: &str) -> &str {
        &code[self.start..self.end]
    }

    fn is_punct(self, code: &str, byte: u8) -> bool {
        self.kind == Kind::Punct && code.as_bytes()[self.start] == byte
    }
}

/// The tokens of a cell's JavaScript outside its comments, each literal whole. `None` when a
/// literal or a comment doesn't end, so a call is never read out of a string.
fn lex(code: &str) -> Option<Vec<Token>> {
    let (tokens, end) = lex_from(code.as_bytes(), 0, None)?;
    (end == code.len()).then_some(tokens)
}

/// The tokens from `at` on: to the end, or, in a template literal's substitution (`nesting` is
/// how deep), to its closing brace, with the index after it.
fn lex_from(bytes: &[u8], mut at: usize, nesting: Option<usize>) -> Option<(Vec<Token>, usize)> {
    let mut tokens: Vec<Token> = Vec::new();
    let mut braces = 0usize;
    while let Some(&byte) = bytes.get(at) {
        let start = at;
        let kind = match byte {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {
                at += 1;
                continue;
            }
            b'/' if bytes.get(at + 1) == Some(&b'/') => {
                at = bytes[at..]
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map_or(bytes.len(), |line| at + line);
                continue;
            }
            b'/' if bytes.get(at + 1) == Some(&b'*') => {
                at = bytes
                    .get(at + 2..)?
                    .windows(2)
                    .position(|end| end == b"*/")
                    .map(|end| at + 2 + end + 2)?;
                continue;
            }
            b'/' if regex_may_start(bytes, tokens.last()) => {
                at = end_of_regex(bytes, at)?;
                Kind::Literal
            }
            b'\'' | b'"' => {
                at = end_of_string(bytes, at)?;
                Kind::Text
            }
            b'`' => {
                at = end_of_template(bytes, at, nesting.map_or(0, |depth| depth + 1))?;
                Kind::Literal
            }
            b'0'..=b'9' => {
                at = end_of_number(bytes, at);
                Kind::Number
            }
            b'.' if bytes.get(at + 1).is_some_and(u8::is_ascii_digit) => {
                at = end_of_number(bytes, at + 1);
                Kind::Number
            }
            _ if is_name_byte(byte) => {
                while bytes
                    .get(at)
                    .is_some_and(|byte| is_name_byte(*byte) || byte.is_ascii_digit())
                {
                    at += 1;
                }
                Kind::Name
            }
            b'}' if nesting.is_some() && braces == 0 => return Some((tokens, at + 1)),
            _ => {
                match byte {
                    b'{' => braces += 1,
                    b'}' => braces = braces.saturating_sub(1),
                    _ => {}
                }
                at += 1;
                Kind::Punct
            }
        };
        tokens.push(Token {
            kind,
            start,
            end: at,
        });
    }
    nesting.is_none().then_some((tokens, at))
}

/// Whether a `/` after `previous` starts a regular expression rather than a division.
fn regex_may_start(bytes: &[u8], previous: Option<&Token>) -> bool {
    let Some(previous) = previous else {
        return true;
    };
    match previous.kind {
        Kind::Punct => !matches!(bytes[previous.start], b')' | b']'),
        Kind::Name => matches!(
            &bytes[previous.start..previous.end],
            b"return"
                | b"typeof"
                | b"instanceof"
                | b"in"
                | b"of"
                | b"new"
                | b"delete"
                | b"void"
                | b"throw"
                | b"case"
                | b"do"
                | b"else"
                | b"yield"
                | b"await"
        ),
        Kind::Number | Kind::Text | Kind::Literal => false,
    }
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || matches!(byte, b'_' | b'$' | b'\\') || byte >= 0x80
}

fn end_of_number(bytes: &[u8], mut at: usize) -> usize {
    while let Some(&byte) = bytes.get(at) {
        let fraction = byte == b'.' && bytes.get(at + 1).is_some_and(u8::is_ascii_digit);
        if !(byte.is_ascii_alphanumeric() || byte == b'_' || fraction) {
            break;
        }
        at += 1;
    }
    at
}

/// The index after a string literal's closing quote; `None` when the line ends first.
fn end_of_string(bytes: &[u8], start: usize) -> Option<usize> {
    let quote = bytes[start];
    let mut at = start + 1;
    loop {
        match *bytes.get(at)? {
            b'\\' if bytes.get(at + 1..at + 3) == Some(b"\r\n") => at += 3,
            b'\\' => at += 2,
            b'\n' | b'\r' => return None,
            byte if byte == quote => return Some(at + 1),
            _ => at += 1,
        }
    }
}

/// The index after a template literal's closing backtick, its substitutions lexed as code.
fn end_of_template(bytes: &[u8], start: usize, nesting: usize) -> Option<usize> {
    if nesting > MAX_TEMPLATE_NESTING {
        return None;
    }
    let mut at = start + 1;
    loop {
        match *bytes.get(at)? {
            b'\\' => at += 2,
            b'`' => return Some(at + 1),
            b'$' if bytes.get(at + 1) == Some(&b'{') => {
                at = lex_from(bytes, at + 2, Some(nesting))?.1;
            }
            _ => at += 1,
        }
    }
}

/// The index after a regular expression literal and its flags; `None` when the line ends first.
fn end_of_regex(bytes: &[u8], start: usize) -> Option<usize> {
    let mut at = start + 1;
    let mut class = false;
    loop {
        match *bytes.get(at)? {
            b'\\' => at += 2,
            b'\n' | b'\r' => return None,
            b'[' => {
                class = true;
                at += 1;
            }
            b']' => {
                class = false;
                at += 1;
            }
            b'/' if !class => break,
            _ => at += 1,
        }
    }
    at += 1;
    while bytes.get(at).is_some_and(u8::is_ascii_alphabetic) {
        at += 1;
    }
    Some(at)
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

    /// What a provider may send beside a call: the call as its model wrote it, encrypted.
    const ENCRYPTED_COPY: &str = "the call as its model wrote it";

    fn command_call(arguments: JsonValue) -> ResponseItem {
        ResponseItem::FunctionCall {
            encrypted_content: Some(ENCRYPTED_COPY.to_string()),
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
            encrypted_content: Some(ENCRYPTED_COPY.to_string()),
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

    /// The cell Codex runs for a source: its cap, its yield time and its code.
    struct Cell {
        max_output_tokens: Option<usize>,
        yield_time_ms: Option<u64>,
        code: String,
    }

    /// The cell Codex runs for `source` once the runtime raised it.
    fn raised_cell(source: &str) -> Cell {
        let raised = caps().raise(cell_call(source));
        let parsed = codex_code_mode::parse_exec_source(self::source(&raised))
            .expect("Codex reads the cell");
        Cell {
            max_output_tokens: parsed.max_output_tokens,
            yield_time_ms: parsed.yield_time_ms,
            code: parsed.code,
        }
    }

    #[test]
    fn the_caps_are_the_turns_policy_and_what_the_conversation_keeps_of_one_output() {
        assert_eq!(
            caps(),
            WholeReads {
                command: 10_000,
                cell: 11_900
            }
        );
        assert_eq!(
            WholeReads::new(TruncationPolicy::Bytes(40_000)),
            WholeReads {
                command: 10_000,
                cell: 11_900
            }
        );
    }

    /// The commands that printed a skill, an `AGENTS.md` or a page in local tests' turns, most with
    /// other files, a listing, `git status` or a tool's help in the same command.
    #[test]
    fn a_command_that_prints_a_page_a_skill_or_agents_md_reads() {
        for read in [
            "instafy conversation list --connected --json",
            "instafy conversation list --from-space abc --cursor older --json",
            "instafy conversation show abc --from-space def --json",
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
            // A pack's reference by the folder its launcher prints.
            "cat \"$(uw --pack-dir)/reference/itinerary.md\" && uw doctor",
            "const r = await tools.exec_command({cmd: \"instafy web read https://example.org/ --json\", max_output_tokens: 2000});\ntext(r);",
            "const r = await tools.exec_command({cmd: `cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls`});\ntext(r);",
            // A cell's JavaScript string escapes the quotes around the pack's folder.
            "const r = await tools.exec_command({cmd: \"cat \\\"$INSTAFY_SKILL_PACKS_DIR\\\"/interactive-map/reference/itinerary.md\", max_output_tokens: 2000});\ntext(r);",
            "const r = await tools.exec_command({cmd: \"cat \\\"${INSTAFY_SKILL_PACKS_DIR}\\\"/interactive-map/reference/itinerary.md\", max_output_tokens: 2000});\ntext(r);",
            "const r = await tools.exec_command({cmd:\"cat \\\"$(node .agents/skills/interactive-map/scripts/uw.mjs --pack-dir)/reference/regions/north.md\\\"; node .agents/skills/interactive-map/scripts/uw.mjs doctor\", max_output_tokens: 3000});\ntext(r);",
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
            "instafy conversation list --json",
            "instafy conversation list --json && echo --connected",
            "instafy conversation create --from-space abc",
            "rg -n 'reads' src",
            "uw --help",
            "cat MYSKILL.md",
            // The pack's folder alone, and its launcher.
            "node .agents/skills/interactive-map/scripts/uw.mjs --pack-dir && node .agents/skills/interactive-map/scripts/uw.mjs doctor",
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
        // An ordinary command keeps the cap and the yield time its model set.
        let ordinary = command_call(
            json!({"cmd": "seq 1 5000", "yield_time_ms": 1_000, "max_output_tokens": 256}),
        );
        assert_eq!(caps.raise(ordinary.clone()), ordinary);
        // A read already at Codex's own cap, or above it, or with none, keeps it.
        for asked in [
            json!({"cmd": "cat AGENTS.md", "yield_time_ms": 30_000}),
            json!({"cmd": "cat AGENTS.md", "yield_time_ms": 30_000, "max_output_tokens": null}),
            json!({"cmd": "cat AGENTS.md", "yield_time_ms": 30_000, "max_output_tokens": 10_000}),
            json!({"cmd": "cat AGENTS.md", "yield_time_ms": 30_000, "max_output_tokens": 20_000}),
        ] {
            let call = command_call(asked);
            assert_eq!(caps.raise(call.clone()), call);
        }
        // Codex refuses a cap or a yield time it can't read.
        for refused in [
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": "lots"}),
            json!({"cmd": "cat AGENTS.md", "max_output_tokens": -1}),
            json!({"cmd": "cat AGENTS.md", "yield_time_ms": "soon", "max_output_tokens": 800}),
        ] {
            let call = command_call(refused);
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

    /// A read still running when its yield time is up hands back what it printed so far, and its
    /// rest comes with a poll at the poll's own cap: a page read of 11 seconds at Codex's default
    /// 10.
    #[test]
    fn a_read_waits_the_longest_codex_allows_before_it_hands_back_part() {
        let caps = caps();
        let cmd = "instafy web read https://a.example/ https://b.example/ --json";
        for asked in [
            json!({"cmd": cmd}),
            json!({"cmd": cmd, "yield_time_ms": null}),
            json!({"cmd": cmd, "yield_time_ms": 1_000}),
            json!({"cmd": cmd, "yield_time_ms": 10_000}),
        ] {
            let raised = arguments(&caps.raise(command_call(asked.clone())));
            assert_eq!(raised["yield_time_ms"], 30_000, "{asked}");
            assert_eq!(raised["cmd"], cmd);
        }
        // A longer one is Codex's to clamp, and an ordinary command keeps its own.
        for unchanged in [
            json!({"cmd": cmd, "yield_time_ms": 30_000}),
            json!({"cmd": cmd, "yield_time_ms": 60_000}),
            json!({"cmd": "npm run dev", "yield_time_ms": 1_000}),
            json!({"cmd": "npm run dev"}),
        ] {
            let call = command_call(unchanged);
            assert_eq!(caps.raise(call.clone()), call);
        }
    }

    /// Codex cuts a command in a cell at its own cap only, and the cell at its pragma's: a read's
    /// call gets a cap that never cuts, so the cell's own cap makes the only cut.
    #[test]
    fn a_reading_cell_gets_the_cell_cap_and_its_read_and_poll_a_cap_that_never_cuts() {
        // The pragma, and each number of the read's call and of its poll, quoted keys and `_`
        // separators included.
        let cell = "// @exec: {\"yield_time_ms\": 1000, \"max_output_tokens\": 2000}\nconst r = await tools.exec_command({cmd: \"instafy web read https://a.example/ https://b.example/ --json\", yield_time_ms: 10_000, max_output_tokens: 2_000});\nconst more = await tools.write_stdin({session_id: r.session_id, \"max_output_tokens\": 800});\ntext(r); text(more);";
        let parsed = raised_cell(cell);
        assert_eq!(parsed.max_output_tokens, Some(11_900));
        assert_eq!(parsed.yield_time_ms, Some(30_000));
        assert_eq!(
            parsed.code,
            "const r = await tools.exec_command({cmd: \"instafy web read https://a.example/ https://b.example/ --json\", yield_time_ms: 30000, max_output_tokens: 262144});\nconst more = await tools.write_stdin({session_id: r.session_id, \"max_output_tokens\": 262144});\ntext(r); text(more);"
        );

        // A read's call that sets no yield time gets the longest; a cell without a pragma gets
        // one, and one that sets no yield time keeps Codex's default for cells.
        let bare = "const r = await tools.exec_command({cmd: `cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls -la`});\ntext(r);";
        let parsed = raised_cell(bare);
        assert_eq!(parsed.max_output_tokens, Some(11_900));
        assert_eq!(parsed.yield_time_ms, None);
        assert_eq!(
            parsed.code,
            "const r = await tools.exec_command({yield_time_ms: 30000, cmd: `cat AGENTS.md .agents/skills/instafy-comparing/SKILL.md && ls -la`});\ntext(r);"
        );

        // A capped read of 10,000 to 11,900 tokens in a cell: a cap of Codex's 10,000 for a
        // command outside a cell would still have cut it, and one of the cell's own would cut a
        // longer read a second time.
        let pack = "// @exec: {\"max_output_tokens\": 12000}\nconst r = await tools.exec_command({cmd: \"cat \\\"$INSTAFY_SKILL_PACKS_DIR\\\"/interactive-map/reference/guide.md; git status --short; uw --help\", yield_time_ms: 30000, max_output_tokens: 9000});\ntext(r.output);";
        assert_eq!(
            raised_cell(pack).code,
            "const r = await tools.exec_command({cmd: \"cat \\\"$INSTAFY_SKILL_PACKS_DIR\\\"/interactive-map/reference/guide.md; git status --short; uw --help\", yield_time_ms: 30000, max_output_tokens: 262144});\ntext(r.output);"
        );

        // A cell already at the caps and the longest yield, an ordinary cell, a pragma Codex
        // refuses, and another tool.
        for unchanged in [
            "// @exec: {\"max_output_tokens\": 12000}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", yield_time_ms: 30000, max_output_tokens: 262144});\ntext(r);",
            "// @exec: {\"max_output_tokens\": 12000, \"yield_time_ms\": 45000}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", yield_time_ms: 30000});\ntext(r);",
            "// @exec: {\"max_output_tokens\": 2000, \"yield_time_ms\": 1000}\nconst r = await tools.exec_command({cmd: \"seq 1 5000\", yield_time_ms: 1000, max_output_tokens: 256});\ntext(r);",
            "// @exec: {max_output_tokens: 2000}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 256});\ntext(r);",
            "// @exec: {\"yield_time_ms\": \"soon\"}\nconst r = await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 256});\ntext(r);",
        ] {
            let call = cell_call(unchanged);
            assert_eq!(caps().raise(call.clone()), call, "{unchanged}");
        }
        let mut wait = cell_call("cat AGENTS.md");
        if let ResponseItem::CustomToolCall { name, .. } = &mut wait {
            *name = codex_code_mode::WAIT_TOOL_NAME.to_string();
        }
        assert_eq!(caps().raise(wait.clone()), wait);
    }

    /// A cell that runs the AI's own web search prints its text, cut at the cell's cap: a turn's
    /// lower cap cut it in its middle, between two results' heads. So the cell gets the cap a
    /// reading cell gets, and the longest yield time where its pragma sets a shorter one, so a
    /// search that ends within it comes back in the cell's own output; its other calls keep theirs.
    #[test]
    fn a_cell_that_runs_the_ais_own_search_gets_the_cell_cap() {
        let searching = "// @exec: {\"max_output_tokens\": 3000, \"yield_time_ms\": 5000}\nconst result = await tools.web__run({search_query: [{q: \"opening hours\"}, {q: \"ticket prices\"}]});\nconst listing = await tools.exec_command({cmd: \"ls\", max_output_tokens: 256});\ntext(result);";
        let parsed = raised_cell(searching);
        assert_eq!(parsed.max_output_tokens, Some(11_900));
        assert_eq!(parsed.yield_time_ms, Some(30_000));
        assert_eq!(
            parsed.code,
            "const result = await tools.web__run({search_query: [{q: \"opening hours\"}, {q: \"ticket prices\"}]});\nconst listing = await tools.exec_command({cmd: \"ls\", max_output_tokens: 256});\ntext(result);"
        );
        let bare = "const result = await tools.web__run({search_query: [{q: \"opening hours\"}]}); text(result);";
        let parsed = raised_cell(bare);
        assert_eq!(parsed.max_output_tokens, Some(11_900));
        assert_eq!(parsed.yield_time_ms, None);
        assert_eq!(parsed.code, bare);
        // A cell already at the cap, one that runs no search, and a direct call of the search,
        // whose output the conversation keeps whole up to the same allowance, stay as written.
        for unchanged in [
            "// @exec: {\"max_output_tokens\": 12000}\nconst result = await tools.web__run({search_query: [{q: \"x\"}]}); text(result);",
            "// @exec: {\"max_output_tokens\": 800}\nconst result = await tools.web_runner({q: \"x\"}); text(result);",
        ] {
            let call = cell_call(unchanged);
            assert_eq!(caps().raise(call.clone()), call, "{unchanged}");
        }
        let direct = ResponseItem::FunctionCall {
            encrypted_content: Some(ENCRYPTED_COPY.to_string()),
            status: None,
            id: None,
            name: "run".to_string(),
            namespace: Some("web".to_string()),
            arguments: json!({"search_query": [{"q": "x"}]}).to_string(),
            encrypted_function_args: None,
            call_id: "call_search".to_string(),
            internal_chat_message_metadata_passthrough: None,
        };
        assert_eq!(caps().raise(direct.clone()), direct);
    }

    /// Only the numbers of a reading call's own object change: never text in a string, a template,
    /// a comment or a regular expression, nor another command's cap, nor a number that isn't a
    /// plain decimal.
    #[test]
    fn a_reading_cell_changes_only_its_reads_own_numbers() {
        for (cell, raised) in [
            // A heredoc in the read's own command.
            (
                "const r = await tools.exec_command({cmd: `cat AGENTS.md; cat > app/ai.js <<'EOF'\nexport const request = { model: \"gpt-5.5\", max_output_tokens: 1024, yield_time_ms: 5 };\nEOF`, max_output_tokens: 2000});\ntext(r);",
                "const r = await tools.exec_command({yield_time_ms: 30000, cmd: `cat AGENTS.md; cat > app/ai.js <<'EOF'\nexport const request = { model: \"gpt-5.5\", max_output_tokens: 1024, yield_time_ms: 5 };\nEOF`, max_output_tokens: 262144});\ntext(r);",
            ),
            // A patch, another command and what a cell types beside the read, and its poll.
            (
                "const s = await tools.exec_command({cmd: \"cat .agents/skills/instafy-interactive-artifacts/SKILL.md\", max_output_tokens: 4000}); text(s.output);\ntext(await tools.apply_patch(\"*** Begin Patch\\n*** Update File: sites/ask/app.js\\n-  \\\"max_output_tokens\\\": 900\\n+  \\\"max_output_tokens\\\": 1200\\n*** End Patch\"));\nconst log = await tools.exec_command({cmd: \"git log -p\", max_output_tokens: 500});\nconst typed = await tools.write_stdin({session_id: 7, chars: \"max_output_tokens: 300\\n\", max_output_tokens: 600});\nconst more = await tools.write_stdin({session_id: s.session_id, chars: \"\", max_output_tokens: 600});\ntext(log.output);",
                "const s = await tools.exec_command({yield_time_ms: 30000, cmd: \"cat .agents/skills/instafy-interactive-artifacts/SKILL.md\", max_output_tokens: 262144}); text(s.output);\ntext(await tools.apply_patch(\"*** Begin Patch\\n*** Update File: sites/ask/app.js\\n-  \\\"max_output_tokens\\\": 900\\n+  \\\"max_output_tokens\\\": 1200\\n*** End Patch\"));\nconst log = await tools.exec_command({cmd: \"git log -p\", max_output_tokens: 500});\nconst typed = await tools.write_stdin({session_id: 7, chars: \"max_output_tokens: 300\\n\", max_output_tokens: 600});\nconst more = await tools.write_stdin({session_id: s.session_id, chars: \"\", max_output_tokens: 262144});\ntext(log.output);",
            ),
            // Numbers that aren't plain decimals, a cap held in a name, a nested object's cap,
            // a comment, a regular expression and a template's substitution.
            (
                "// keep max_output_tokens: 100\nconst limit = 3000;\nconst r = await tools.exec_command({cmd: `instafy web read ${urls.join(\" \")} --json`, env: {max_output_tokens: 7}, yield_time_ms: 0x800, max_output_tokens: limit}); /* max_output_tokens: 5 */\ntext(r.output.replace(/\"max_output_tokens\": \\d+/g, \"\"));\nconst other = await tools.exec_command({cmd: \"ls\", max_output_tokens: 1e3});",
                "// keep max_output_tokens: 100\nconst limit = 3000;\nconst r = await tools.exec_command({cmd: `instafy web read ${urls.join(\" \")} --json`, env: {max_output_tokens: 7}, yield_time_ms: 0x800, max_output_tokens: limit}); /* max_output_tokens: 5 */\ntext(r.output.replace(/\"max_output_tokens\": \\d+/g, \"\"));\nconst other = await tools.exec_command({cmd: \"ls\", max_output_tokens: 1e3});",
            ),
        ] {
            let parsed = raised_cell(cell);
            assert_eq!(parsed.max_output_tokens, Some(11_900), "{cell}");
            assert_eq!(parsed.code, raised, "{cell}");
        }
    }

    /// A provider's encrypted copy holds a call as its model wrote it: a raised call goes on
    /// without it, and any other keeps it.
    #[test]
    fn a_raised_call_loses_its_encrypted_copy_and_any_other_keeps_it() {
        for (cmd, copy) in [("cat AGENTS.md", None), ("ls", Some(ENCRYPTED_COPY))] {
            for call in [
                command_call(json!({"cmd": cmd, "max_output_tokens": 800})),
                cell_call(&format!(
                    "text(await tools.exec_command({{cmd: \"{cmd}\", max_output_tokens: 800}}));"
                )),
            ] {
                match caps().raise(call) {
                    ResponseItem::FunctionCall {
                        encrypted_content, ..
                    }
                    | ResponseItem::CustomToolCall {
                        encrypted_content, ..
                    } => assert_eq!(encrypted_content.as_deref(), copy, "{cmd}"),
                    other => panic!("not a call: {other:?}"),
                }
            }
        }
    }

    /// A poll in a cell of its own names no read: its read waited the longest Codex allows.
    #[test]
    fn a_cell_that_only_polls_keeps_its_cap() {
        for cell in [
            "const r=await tools.write_stdin({session_id:64763,yield_time_ms:30000,max_output_tokens:1200});text(r);",
            "// @exec: {\"max_output_tokens\": 1000}\nconst r = await tools.write_stdin({session_id: 30899, chars: \"\", max_output_tokens: 1000});\ntext(r)",
        ] {
            let call = cell_call(cell);
            assert_eq!(caps().raise(call.clone()), call, "{cell}");
        }
    }

    /// Calls are read from the cell's code only, and a cell that doesn't lex keeps its calls'
    /// numbers.
    #[test]
    fn calls_are_read_from_the_code_alone() {
        let calls = |code: &str| {
            let tokens = lex(code).expect("the code lexes");
            nested_calls(code, &tokens)
                .iter()
                .map(|call| {
                    (
                        call.tool,
                        code[tokens[call.open].start..tokens[call.close].end].to_string(),
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            calls(
                "const a = \"tools.exec_command({cmd: 'x'})\"; // tools.write_stdin({session_id: 1})\nconst b = `${await tools.exec_command({cmd: `cat ${\"AGENTS.md\"}`})}`;\nconst c = x / 2 / tools.write_stdin({session_id: 3, chars: \"}\"});\nconst d = /tools.exec_command({/.test(e);"
            ),
            vec![(
                NestedTool::Stdin,
                "{session_id: 3, chars: \"}\"}".to_string()
            )]
        );
        assert_eq!(
            calls("await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 300})"),
            vec![(
                NestedTool::Command,
                "{cmd: \"cat AGENTS.md\", max_output_tokens: 300}".to_string()
            )]
        );
        for broken in [
            "const r = await tools.exec_command({cmd: \"cat AGENTS.md, max_output_tokens: 300});",
            "const r = await tools.exec_command({cmd: `cat ${AGENTS.md`, max_output_tokens: 300});",
            "/* const r = await tools.exec_command({cmd: \"cat AGENTS.md\", max_output_tokens: 300});",
        ] {
            assert!(lex(broken).is_none(), "{broken}");
            assert_eq!(raise_calls(broken), (Cow::Borrowed(broken), false));
        }
        let deep = format!("{}{}", "`${".repeat(40), "}`".repeat(40));
        assert!(lex(&deep).is_none());
        assert_eq!(plain_number("2_000"), Some(2_000));
        assert_eq!(plain_number("0"), Some(0));
        for other in ["0x800", "1e3", "1.5", "10n", "0800", "_1"] {
            assert_eq!(plain_number(other), None, "{other}");
        }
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
                assert_eq!(arguments(item)["max_output_tokens"], 10_000);
                assert_eq!(arguments(item)["yield_time_ms"], 30_000);
            }
            other => panic!("{other:?}"),
        }
        match &out[3] {
            Ok(ResponseEvent::OutputItemDone(item)) => assert_eq!(item, &ordinary),
            other => panic!("{other:?}"),
        }
    }
}
