//! Resolve references before publishing agent speech. Interpret only reply
//! markup, not code samples or fields inside a source title.
use crate::ApiError;
use axum::{http::StatusCode, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Datelike, TimeDelta, Timelike, Utc};
use chrono_tz::Tz;
use std::collections::HashMap;
use tokio_postgres::Transaction;
use uuid::Uuid;

pub(crate) const TIME_PREFIX: &str = "[[time:";
const INVALID: &str = "Expected [[time:timestamp|minutes|zone]] with an RFC3339 timestamp, nonnegative whole minutes, an IANA zone and optional |left, |start=minutes or |window=positive_minutes";
const UNAVAILABLE: &str = "(time unavailable)";

fn minutes(raw: &str) -> Result<TimeDelta, &'static str> {
    raw.parse::<u32>()
        .ok()
        .and_then(|n| TimeDelta::try_minutes(i64::from(n)))
        .ok_or(INVALID)
}

fn display(at: DateTime<Utc>, zone: Tz) -> Result<String, &'static str> {
    let local = at.with_timezone(&zone);
    let format = if local.second() == 0 {
        "%H:%M"
    } else {
        "%H:%M:%S"
    };
    display_local(local, format)
}

fn display_local(local: DateTime<Tz>, format: &str) -> Result<String, &'static str> {
    if !(1..=9999).contains(&local.year()) {
        return Err(INVALID);
    }
    let date = local.date_naive();
    let clock = local.format(format);
    let zone = local.timezone();
    if zone == chrono_tz::UTC {
        Ok(format!("{date} {clock} UTC"))
    } else {
        // The offset disambiguates the repeated hour at the end of DST.
        Ok(format!("{date} {clock} {zone} ({})", local.format("%:z")))
    }
}

fn same_day_and_offset(start: DateTime<Tz>, end: DateTime<Tz>) -> bool {
    start.date_naive() == end.date_naive() && start.offset() == end.offset()
}

fn window(start: DateTime<Utc>, end: DateTime<Utc>, zone: Tz) -> Result<String, &'static str> {
    let start = start.with_timezone(&zone);
    let end = end.with_timezone(&zone);
    let clock = |at: DateTime<Tz>| {
        if at.second() == 0 && at.nanosecond() == 0 {
            "%H:%M"
        } else {
            "%H:%M:%S%.f"
        }
    };
    let latest = display_local(start, clock(start))?;
    let finish = if same_day_and_offset(start, end) {
        end.format(clock(end)).to_string()
    } else {
        display_local(end, clock(end))?
    };
    Ok(format!("start by {latest}, finish by {finish}"))
}

fn resolve(fields: &str, now: DateTime<Utc>) -> Result<String, &'static str> {
    let mut parts = fields.split('|').map(str::trim);
    let at = DateTime::parse_from_rfc3339(parts.next().ok_or(INVALID)?)
        .map_err(|_| INVALID)?
        .to_utc();
    let duration = minutes(parts.next().ok_or(INVALID)?)?;
    let zone = crate::automations::parse_tz(parts.next().ok_or(INVALID)?).ok_or(INVALID)?;
    let end = at.checked_add_signed(duration).ok_or(INVALID)?;
    match (parts.next(), parts.next()) {
        (None, _) => display(end, zone),
        (Some("left"), None) => {
            // Anchor relative values to the same controller instant for the whole reply.
            let as_of = display(now, zone)?;
            // Keep the cutoff visible after a saved countdown becomes stale.
            // Shorten it only if the day and UTC offset are both unchanged.
            let start_local = now.with_timezone(&zone);
            let end_local = end.with_timezone(&zone);
            let cutoff = if same_day_and_offset(start_local, end_local) {
                end_local.format("%H:%M:%S").to_string()
            } else {
                display(end, zone)?
            };
            let context = format!("as of {as_of} (cutoff {cutoff})");
            if end <= now {
                return Ok(format!("elapsed {context}"));
            }
            let seconds = (end - now).num_seconds();
            let remaining = match seconds {
                0 => "less than 1s".to_owned(),
                1..=59 => format!("{seconds}s"),
                60..=3599 => format!("{}m {}s", seconds / 60, seconds % 60),
                _ => format!("{}h {}m", seconds / 3600, seconds / 60 % 60),
            };
            Ok(format!("{remaining} left {context}"))
        }
        (Some(mode), None) => {
            let (kind, work) = mode.split_once('=').ok_or(INVALID)?;
            let start = end.checked_sub_signed(minutes(work)?).ok_or(INVALID)?;
            match kind {
                "start" => display(start, zone),
                "window" if start < end => window(start, end, zone),
                _ => Err(INVALID),
            }
        }
        _ => Err(INVALID),
    }
}

const NO_SOURCE: &str = "(source unavailable)";
const MAX_SOURCES: usize = 64;

struct Chat<'a> {
    at: usize,
    chat: Uuid,
    project: Option<&'a str>,
    label: &'a str,
}

impl Chat<'_> {
    fn matches(&self, project: Uuid, label: &str) -> bool {
        // An explicit space is a constraint, never a hint to repair.
        self.project
            .is_none_or(|id| Uuid::parse_str(id).ok() == Some(project))
            && (self.label.is_empty() || self.label == "Source chat" || self.label == label.trim())
    }
}

struct Prepared<'a> {
    text: String,
    sources: Vec<Chat<'a>>,
}

impl Prepared<'_> {
    fn finish(self, local: Uuid, authorized: &HashMap<Uuid, (Uuid, String)>) -> String {
        if self.sources.is_empty() {
            return self.text;
        }
        let mut result = String::with_capacity(self.text.len());
        let mut previous = 0;
        for link in self.sources {
            result.push_str(&self.text[previous..link.at]);
            previous = link.at;
            let Some((project, label)) = authorized.get(&link.chat).filter(|(id, label)| {
                (*id != local || link.project.is_none()) && link.matches(*id, label)
            }) else {
                result.push_str(NO_SOURCE);
                continue;
            };
            let space = (*project != local).then_some(*project);
            result.push_str(&crate::recommendations::source_chip(
                space, link.chat, label,
            ));
        }
        result.push_str(&self.text[previous..]);
        result
    }
}

/// Run under the publishing transaction, while the job is leased.
pub(crate) async fn reply(
    tx: &Transaction<'_>,
    job: Uuid,
    project: Uuid,
    runtime: Uuid,
    text: String,
) -> Result<String, (StatusCode, Json<ApiError>)> {
    if !text.contains("[[") {
        return Ok(text);
    }
    let prepared =
        parse(&text, Utc::now(), false).expect("only proposals reject invalid references");
    if prepared.sources.is_empty() {
        return Ok(prepared.text);
    }
    let mut ids: Vec<_> = prepared.sources.iter().map(|link| link.chat).collect();
    ids.sort_unstable();
    ids.dedup();
    // A bare ID can be local or connected. Resolve local chats only in
    // the job's ordinary read scope (shared chats or its own tree).
    let mut sources = HashMap::new();
    if prepared.sources.iter().any(|link| link.project.is_none()) {
        let rows = tx.query(
            "select c.id, jsonb_build_object('title', c.metadata->'title') from conversations c
             join agent_jobs j on j.project_id = c.project_id
             join conversations origin on origin.id = j.conversation_id
             where j.id = $1 and c.project_id = $2 and c.id = any($3::uuid[])
             and (c.visibility = 'public'
                 or coalesce(c.root_conversation_id,c.id) = coalesce(origin.root_conversation_id,origin.id))",
            &[&job, &project, &ids],
        ).await.map_err(|e| crate::database_unavailable("Chat references", e))?;
        for row in rows {
            let label = crate::recommendations::source_chat_label(Some(&row.get(1)));
            sources.insert(row.get::<_, Uuid>(0), (project, label));
        }
        ids.retain(|id| !sources.contains_key(id));
    }
    if !ids.is_empty() {
        match crate::space_connections::reply_sources(tx, job, project, runtime, &ids).await {
            Ok(connected) => sources.extend(connected),
            Err((StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::CONFLICT, _)) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(prepared.finish(project, &sources))
}

/// Recommendation sources are appended separately from the authorized evidence.
pub(crate) fn opener(text: &str, now: DateTime<Utc>) -> Result<String, &'static str> {
    Ok(parse(text, now, true)?.text)
}

pub(crate) fn has_chat_reference(text: &str) -> bool {
    text.match_indices('[')
        .any(|(i, _)| starts_chat_reference(&text[i..]))
}

// Recommendation prose is delivered verbatim. It has no template expansion.
// Keep literal examples inside the code spans skipped by parse().
pub(crate) fn has_placeholder(text: &str) -> bool {
    static VARIABLE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\{\{\s*[\p{L}_][\w.-]*\s*\}\}").expect("template variable")
    });
    text.contains("{{") && VARIABLE.is_match(text)
}

fn starts_chat_reference(text: &str) -> bool {
    ["conversation", "thread", "message"]
        .iter()
        .any(|kind| reference_fields(text, kind).is_some())
}

fn reference_fields<'a>(text: &'a str, kind: &str) -> Option<&'a str> {
    let token = text.strip_prefix("[[")?.trim_start();
    if !token.get(..kind.len())?.eq_ignore_ascii_case(kind) {
        return None;
    }
    token[kind.len()..].trim_start().strip_prefix(':')
}

fn parse(text: &str, now: DateTime<Utc>, proposal: bool) -> Result<Prepared<'_>, &'static str> {
    let mut out = String::with_capacity(text.len());
    let mut sources = Vec::new();
    let mut fence = None;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let marker = trimmed.as_bytes().first().copied();
        let width = trimmed.bytes().take_while(|&b| Some(b) == marker).count();
        if let Some((opening, length)) = fence {
            if marker == opening && width >= length && trimmed[width..].trim().is_empty() {
                fence = None;
            }
            out.push_str(line);
            continue;
        }
        if matches!(marker, Some(b'`' | b'~'))
            && width >= 3
            && (marker == Some(b'~') || !trimmed[width..].contains('`'))
        {
            fence = Some((marker, width));
            out.push_str(line);
            continue;
        }
        let mut rest = line;
        while !rest.is_empty() {
            let i = rest.find(['[', '`']).unwrap_or(rest.len());
            let (before, tail) = rest.split_at(i);
            if proposal && has_placeholder(before) {
                return Err("Replace unfinished placeholders with supported facts. For times copy the exact [[time:...]] reference from time compare. Put literal examples in code spans.");
            }
            out.push_str(before);
            rest = tail;
            if rest.is_empty() {
                break;
            }
            if rest.starts_with('`') {
                // A lone or escaped backtick must not hide a later expression.
                let n = rest.bytes().take_while(|&b| b == b'`').count();
                let escaped = before.bytes().rev().take_while(|&b| b == b'\\').count() % 2 == 1;
                let end = if escaped {
                    None
                } else {
                    rest[n..].match_indices(&rest[..n]).find_map(|(i, _)| {
                        let close = n + i;
                        (!rest[..close].ends_with('`') && !rest[close + n..].starts_with('`'))
                            .then_some(close + n)
                    })
                }
                .unwrap_or(n);
                out.push_str(&rest[..end]);
                rest = &rest[end..];
                continue;
            }
            // Match the chat dialect's case and whitespace handling.
            if proposal && starts_chat_reference(rest) {
                return Err("Supply chat references in evidence only");
            }
            if let Some(fields) = reference_fields(rest, "conversation") {
                // Do not swallow another chip after an unfinished target.
                let boundary = fields.find(['|', ']', '[', '\n']).unwrap_or(fields.len());
                if fields[boundary..].starts_with('[') {
                    out.push_str(NO_SOURCE);
                    rest = &fields[boundary..];
                    continue;
                }
                let Some((body, tail)) = fields.split_once("]]") else {
                    out.push_str(NO_SOURCE);
                    rest = if rest.ends_with('\n') { "\n" } else { "" };
                    continue;
                };
                let (target, label) = body.split_once('|').unwrap_or((body, ""));
                let (project, chat) = match target.split_once('/') {
                    Some((space, id)) => (Some(space.trim()), id),
                    None => (None, target),
                };
                // Compact citations encode all 128 bits. No prefix matching,
                // title lookup, or fallback to another space.
                let id = match chat.trim().strip_prefix('~') {
                    Some(raw) if project.is_none() && raw.len() == 22 => URL_SAFE_NO_PAD
                        .decode(raw)
                        .ok()
                        .and_then(|bytes| Uuid::from_slice(&bytes).ok()),
                    Some(_) => None,
                    None => Uuid::parse_str(chat.trim()).ok(),
                };
                match id {
                    Some(chat) if sources.len() < MAX_SOURCES => sources.push(Chat {
                        at: out.len(),
                        chat,
                        project,
                        label: label.trim(),
                    }),
                    _ => out.push_str(NO_SOURCE),
                }
                rest = tail;
                continue;
            }
            let Some(body) = rest.strip_prefix(TIME_PREFIX) else {
                out.push('[');
                rest = &rest[1..];
                continue;
            };
            // Recover at the next chip or line break if the closing delimiter is missing.
            let boundary = body.find(['[', '\r', '\n']).unwrap_or(body.len());
            let Some((fields, _)) = body[..boundary].split_once("]]") else {
                if proposal {
                    return Err(INVALID);
                }
                out.push_str(UNAVAILABLE);
                rest = &body[boundary..];
                continue;
            };
            match resolve(fields, now) {
                Ok(value) => out.push_str(&value),
                Err(error) if proposal => return Err(error),
                Err(_) => out.push_str(UNAVAILABLE),
            }
            rest = &body[fields.len() + 2..];
        }
    }
    if proposal && fence.is_some() {
        return Err("Close the code block before the source links");
    }
    Ok(Prepared { text: out, sources })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn reply(text: String, now: DateTime<Utc>) -> String {
        parse(&text, now, false)
            .unwrap()
            .finish(Uuid::nil(), &HashMap::new())
    }

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 29, 9, 2, 4).unwrap()
    }

    #[test]
    fn elapsed_time_and_start_by_are_distinct_from_an_absolute_cutoff() {
        let text = "Start [[time:2026-12-29T09:34:00+01:00|60|Europe/Vienna|start=36]] by the deadline [[time:2026-12-29T08:34:00Z|60|UTC]].";
        assert_eq!(
            opener(text, now()).unwrap(),
            "Start 2026-12-29 09:58 Europe/Vienna (+01:00) by the deadline 2026-12-29 09:34 UTC."
        );
        assert_eq!(
            opener("[[time:2026-12-31T23:40:00Z|35|UTC]]", now()).unwrap(),
            "2027-01-01 00:15 UTC"
        );
        assert_eq!(
            opener("[[time:2026-12-29T09:37:31.527Z|0|Europe/Vienna]]", now()).unwrap(),
            "2026-12-29 10:37:31 Europe/Vienna (+01:00)"
        );
    }

    #[test]
    fn one_window_labels_both_times_for_replies_and_openers() {
        let text = "Send the draft ([[time:2026-03-10T08:50:00Z|40|Europe/Paris|window=15]]).";
        let expected =
            "Send the draft (start by 2026-03-10 10:15 Europe/Paris (+01:00), finish by 10:30).";
        assert_eq!(reply(text.into(), now()), expected);
        assert_eq!(opener(text, now()).unwrap(), expected);
        assert_eq!(
            opener("[[time:2027-01-01T00:05:12Z|0|UTC|window=10]]", now()).unwrap(),
            "start by 2026-12-31 23:55:12 UTC, finish by 2027-01-01 00:05:12 UTC"
        );
    }

    #[test]
    fn a_window_disambiguates_repeated_hours_and_preserves_fractional_seconds() {
        let text = "[[time:2028-11-05T05:30:12.123Z|60|America/New_York|window=60]]";
        assert_eq!(
            opener(text, now()).unwrap(),
            "start by 2028-11-05 01:30:12.123 America/New_York (-04:00), finish by 2028-11-05 01:30:12.123 America/New_York (-05:00)"
        );
    }

    #[test]
    fn elapsed_minutes_cross_dst_as_instants() {
        let spring = "[[time:2026-03-29T01:45:00+01:00|30|Europe/Vienna]]";
        assert_eq!(
            opener(spring, now()).unwrap(),
            "2026-03-29 03:15 Europe/Vienna (+02:00)"
        );
        let fall = "[[time:2026-10-25T00:15:00Z|0|Europe/Vienna]] to [[time:2026-10-25T00:15:00Z|60|Europe/Vienna]]";
        assert_eq!(
            opener(fall, now()).unwrap(),
            "2026-10-25 02:15 Europe/Vienna (+02:00) to 2026-10-25 02:15 Europe/Vienna (+01:00)"
        );
    }

    #[test]
    fn remaining_and_elapsed_share_one_publication_clock() {
        let text = "[[time:2026-12-29T08:54:25.857Z|20|UTC|left]] / [[time:2026-12-29T08:42:04Z|20|UTC|left]]";
        assert_eq!(
            opener(text, now()).unwrap(),
            "12m 21s left as of 2026-12-29 09:02:04 UTC (cutoff 09:14:25) / elapsed as of 2026-12-29 09:02:04 UTC (cutoff 09:02:04)"
        );
        assert!(
            opener("[[time:2026-12-29T09:02:04.001Z|0|UTC|left]]", now())
                .unwrap()
                .starts_with("less than 1s left")
        );
    }

    #[test]
    fn countdown_includes_day_and_offset_when_they_change() {
        let start = Utc.with_ymd_and_hms(2026, 10, 25, 0, 15, 0).unwrap();
        let reply = opener("[[time:2026-10-25T00:15:00Z|60|Europe/Vienna|left]]", start).unwrap();
        assert_eq!(reply, "1h 0m left as of 2026-10-25 02:15 Europe/Vienna (+02:00) (cutoff 2026-10-25 02:15 Europe/Vienna (+01:00))");
        let later = opener("[[time:2026-10-26T00:15:00Z|0|UTC|left]]", start).unwrap();
        assert!(later.ends_with("(cutoff 2026-10-26 00:15 UTC)"));
    }

    #[test]
    fn rejects_missing_or_invalid_inputs_and_preserves_surrounding_reply() {
        for bad in [
            "2026-10-25T02:15:00|30|Europe/Vienna",
            "bad|30|UTC",
            "2026-10-25T00:15:00Z|-1|UTC",
            "2026-10-25T00:15:00Z|10|",
            "2026-10-25T00:15:00Z|1.5|UTC",
            "2026-10-25T00:15:00Z|1|Bad/Zone",
            "2026-10-25T00:15:00Z|999999999999|UTC",
            "2026-10-25T00:15:00Z|1|UTC|start=x",
            "2026-10-25T00:15:00Z|1|UTC|window=0",
            "2026-10-25T00:15:00Z|1|UTC|window=-1",
            "2026-10-25T00:15:00Z|1|UTC|window=1.5",
            "2026-10-25T00:15:00Z|1|UTC|window=4294967296",
            "2026-10-25T00:15:00Z|1|UTC|window=1|left",
            "0001-01-01T00:00:00Z|0|UTC|window=1",
            "9999-12-31T23:59:00Z|1|UTC|window=1",
            "2026-10-25T00:15:00Z|1|UTC|left|left",
            "9999-12-31T23:59:00Z|30|UTC",
        ] {
            let input = format!("Before [[time:{bad}]] after");
            assert!(opener(&input, now()).is_err(), "{bad}");
            assert_eq!(reply(input, now()), "Before (time unavailable) after");
        }
        assert!(opener("Cutoff [[time:missing", now()).is_err());
    }

    #[test]
    fn malformed_markers_stop_at_the_next_chip_or_line() {
        assert_eq!(
            reply("[[conversation:broken|Title\nNext line".into(), now()),
            "(source unavailable)\nNext line"
        );
        let text = "At [[time:broken\nNext [[time:oops [[conversation:123|Today]]";
        assert_eq!(
            reply(text.into(), now()),
            "At (time unavailable)\nNext (time unavailable)(source unavailable)"
        );
        for prefix in ["one `", "\\`", "\n~~~text\n[[time:literal]]\n~~~~\n"] {
            assert!(opener(&format!("{prefix} [[time:oops]]"), now()).is_err());
        }
    }

    #[test]
    fn ignores_code_and_reference_titles() {
        let literal = "é `[[time:literal]]`\n~~~text\n[[time:not a claim]]\n~~~\n`[[conversation:123|[[time:example]]]]`";
        let result = reply(
            format!("{literal} 東京 [[time:2026-05-01T10:00:00Z|30|Asia/Tokyo]]"),
            now(),
        );
        assert_eq!(
            result,
            format!("{literal} 東京 2026-05-01 19:30 Asia/Tokyo (+09:00)")
        );
        assert_eq!(
            reply("Keep the log at 03:40 UTC".into(), now()),
            "Keep the log at 03:40 UTC"
        );
    }

    #[test]
    fn resolves_connected_sources_by_full_chat_id_with_canonical_titles() {
        let project = Uuid::new_v4();
        let chat = Uuid::new_v4();
        let target = format!("[[conversation:{project}/{chat}|Plan]]");
        let sources = HashMap::from([(chat, (project, "Plan".into()))]);
        let text = format!("José [[conversation:{chat}]] [[ Conversation : {project}/{chat}|Plan ]] [[time:2026-10-25T00:15:00Z|0|UTC]] {target}");
        let prepared = parse(&text, now(), false).unwrap();
        assert_eq!(
            prepared.finish(Uuid::nil(), &sources),
            format!("José {target} {target} 2026-10-25 00:15 UTC {target}")
        );
    }

    #[test]
    fn unqualified_chat_ids_resolve_without_redirecting_local_or_inaccessible_chats() {
        let local = Uuid::new_v4();
        let other = Uuid::new_v4();
        let grant = Uuid::new_v4();
        let text = format!("[[conversation:{local}|Here]] [[conversation:{other}|There]] [[conversation:{}|Unknown]]", Uuid::new_v4());
        let visible = HashMap::from([
            (other, (grant, "There".to_owned())),
            (local, (Uuid::nil(), "Here".to_owned())),
        ]);
        let actual = parse(&text, now(), false)
            .unwrap()
            .finish(Uuid::nil(), &visible);
        assert_eq!(actual, format!("[[conversation:{local}|Here]] [[conversation:{grant}/{other}|There]] (source unavailable)"));
        let wrong = format!("[[conversation:{local}|There]]");
        assert_eq!(
            parse(&wrong, now(), false)
                .unwrap()
                .finish(Uuid::nil(), &visible),
            NO_SOURCE
        );
        let broken = format!("[[conversation:oops [[conversation:{other}]]");
        assert_eq!(
            parse(&broken, now(), false)
                .unwrap()
                .finish(Uuid::nil(), &visible),
            format!("(source unavailable)[[conversation:{grant}/{other}|There]]")
        );
    }

    #[test]
    fn compact_citations_require_exact_complete_and_visible_chat_ids() {
        let chat = Uuid::new_v4();
        let other = Uuid::new_v4();
        let raw = URL_SAFE_NO_PAD.encode(chat.as_bytes());
        let visible = HashMap::from([(chat, (other, "There".to_owned()))]);
        for label in ["", "|There"] {
            let compact = format!("[[conversation:~{raw}{label}]]");
            let prepared = parse(&compact, now(), false).unwrap();
            assert_eq!(
                prepared.finish(Uuid::nil(), &visible),
                format!("[[conversation:{other}/{chat}|There]]")
            );
            assert!(opener(&compact, now()).is_err());
            assert_eq!(reply(compact, now()), NO_SOURCE);
        }
        for bad in [
            raw[..21].to_string(),
            format!("{raw}="),
            format!("{raw}|Wrong"),
        ] {
            let text = format!("[[conversation:~{bad}]]");
            assert_eq!(
                parse(&text, now(), false)
                    .unwrap()
                    .finish(Uuid::nil(), &visible),
                NO_SOURCE
            );
        }
        let qualified = format!("[[conversation:{other}/~{raw}]]");
        assert_eq!(
            parse(&qualified, now(), false)
                .unwrap()
                .finish(Uuid::nil(), &visible),
            NO_SOURCE
        );
    }

    #[test]
    fn never_guess_a_chat_or_redirect_an_explicit_pair() {
        let project = Uuid::new_v4();
        let chat = Uuid::new_v4();
        let sources = HashMap::from([(chat, (project, "Plan".into()))]);
        for target in [
            format!("{}/{chat}|Plan", Uuid::new_v4()),
            format!("{chat}|Other"),
            format!("{project}/{}|Plan", Uuid::new_v4()),
            format!("{project}/broken|Plan"),
            format!("abc/{chat}|Plan"),
            format!("{}/{chat}|Plan", &project.to_string()[..32]),
            format!("{project}/{chat}/extra|Plan"),
        ] {
            let text = format!("Before [[conversation:{target}]] after");
            assert_eq!(
                parse(&text, now(), false)
                    .unwrap()
                    .finish(Uuid::nil(), &sources),
                "Before (source unavailable) after"
            );
        }
        let text = format!("Before [[conversation:{chat}]] after");
        assert_eq!(reply(text, now()), "Before (source unavailable) after");
    }

    #[test]
    fn only_prose_links_are_checked_and_proposals_use_evidence() {
        let literal = "`[[conversation:connected/test]]`\n~~~\n[[conversation:space/bad]]\n~~~";
        assert_eq!(reply(literal.to_string(), now()), literal);
        for sample in [
            "[[ CONVERSATION : connected/test]]",
            "[[thread:a]]",
            "[[Message:b/c]]",
            "Conclusion\n~~~code",
            "```rust\nlet n = 1",
        ] {
            assert!(opener(sample, now()).is_err(), "{sample}");
        }
        assert_eq!(opener(literal, now()).unwrap(), literal);
    }
}
