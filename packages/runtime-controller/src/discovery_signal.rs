//! Only the public host and a short topic from this reader's own search terms
//! can reach the helper. No source text, full addresses or custom instructions.
use crate::{internal_error, typed_sql::typed};
use serde_json::Value;
use tokio_postgres::Transaction;
use uuid::Uuid;

fn without_www(host: &str) -> &str {
    host.strip_prefix("www.").unwrap_or(host)
}

fn public_host(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        && !host.ends_with(".arpa")
        && psl::domain(without_www(host).as_bytes()).is_some_and(|d| d.suffix().is_known())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(in crate::dispatch) struct Subject<'a> {
    pub(super) host: &'a str,
    pub(super) topic: &'a str,
}

fn keywords(topic: &str) -> bool {
    topic.len() <= 96
        && (2..=8).contains(&topic.split(' ').count())
        && topic.split(' ').all(|word| {
            word.chars().count() <= 30
                && word.chars().any(char::is_alphabetic)
                && word.chars().all(|c| c.is_alphanumeric() || c == '-')
        })
}

fn contains_topic(query: &str, topic: &str) -> bool {
    // Match whole consecutive words in a single search. The runtime
    // separates batched queries with a middle dot.
    let wanted = topic.to_lowercase();
    query.split('·').any(|q| {
        let q = q.to_lowercase();
        q.match_indices(&wanted).any(|(i, _)| {
            !q[..i]
                .chars()
                .next_back()
                .is_some_and(char::is_alphanumeric)
                && !q[i + wanted.len()..]
                    .chars()
                    .next()
                    .is_some_and(char::is_alphanumeric)
        })
    })
}

pub(super) fn requested_subject<'a>(content: &'a str, metadata: &Value) -> Option<Subject<'a>> {
    let (host, topic) = content.strip_prefix("INSTAFY_CHECK ")?.split_once(' ')?;
    let details = &metadata["details"];
    let event = &details["event"];
    let item = &event["item"];
    (metadata["source"] == "agent"
        && metadata["kind"] == "update"
        && metadata["outcome"] == "in_progress"
        && metadata["leaseMetrics"]["leaseAttempts"] == 1
        && metadata["messageType"] == "status"
        && details["kind"] == "agent_message"
        && event["type"] == "item.completed"
        && item["type"] == "agent_message"
        && item["phase"] == "commentary"
        && item["text"] == content
        && public_host(host)
        && keywords(topic))
    .then_some(Subject { host, topic })
}

fn matches_page(host: &str, page: &Value) -> bool {
    let Some(address) = page["url"].as_str() else {
        return false;
    };
    // Codex reports canonical public page addresses. Reject userinfo, ports
    // and noncanonical spellings rather than repairing them on the way in.
    let Some(authority) = address
        .strip_prefix("https://")
        .and_then(|s| s.split('/').next())
    else {
        return false;
    };
    without_www(authority) == without_www(host)
}

/// Called before storing the commentary, with the lead's first lease locked.
pub(super) async fn observed_subject(
    tx: &Transaction<'_>,
    project: Uuid,
    chat: Uuid,
    run: Uuid,
    job: Uuid,
    subject: Subject<'_>,
) -> super::Result<bool> {
    let rows = tx
        .query_typed(
            "select coalesce(metadata #> '{details,pages}', '[]'::jsonb) as pages,
                    metadata #>> '{details,query}' as query from conversation_messages
              where project_id=$1 and conversation_id=$2 and run_id=$3 and role='assistant'
                and metadata->>'jobId'=$4::uuid::text
                and metadata->>'source'='agent' and metadata->>'kind'='update'
                and metadata->>'outcome'='in_progress'
                and metadata #> '{leaseMetrics,leaseAttempts}'='1'::jsonb
                and metadata->>'messageType'='web_search'
                and metadata #>> '{details,kind}'='codex_web_search'
                and metadata #>> '{details,eventType}'='item.completed'
                and metadata #>> '{details,status}'='completed'",
            typed![&project, &chat, &run, &job],
        )
        .await
        .map_err(|e| internal_error(format!("failed to check discovery sources: {e}")))?;
    // The lead may find the organization and investigate its workflow
    // in separate searches. A narrow query may itself have zero hits.
    // Both must precede the request in this lease.
    let topic_seen = rows.iter().any(|row| {
        row.get::<_, Option<&str>>("query")
            .is_some_and(|query| contains_topic(query, subject.topic))
    });
    Ok(topic_seen
        && rows.iter().any(|row| {
            let pages: Value = row.get("pages");
            pages
                .as_array()
                .is_some_and(|pages| pages.iter().any(|page| matches_page(subject.host, page)))
        }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn update(text: &str) -> Value {
        json!({
            "source":"agent", "kind":"update", "outcome":"in_progress",
            "messageType":"status", "leaseMetrics":{"leaseAttempts":1},
            "details":{"kind":"agent_message","event":{"type":"item.completed",
                "item":{"type":"agent_message","phase":"commentary","text":text}}}
        })
    }

    #[test]
    fn only_a_standalone_completed_commentary_can_signal() {
        let line = "INSTAFY_CHECK hotel.co.at hotel reservations";
        assert_eq!(
            requested_subject(line, &update(line)),
            Some(Subject {
                host: "hotel.co.at",
                topic: "hotel reservations"
            })
        );
        for (path, value) in [
            ("/source", json!("user")),
            ("/messageType", json!("web_search")),
            ("/leaseMetrics/leaseAttempts", json!(2)),
            ("/details/kind", json!("agent_error")),
            ("/details/event/type", json!("item.updated")),
            ("/details/event/item/type", json!("reasoning")),
            ("/details/event/item/phase", json!("final_answer")),
            ("/details/event/item/text", json!("INSTAFY_CHECK other.at")),
        ] {
            let mut metadata = update(line);
            *metadata.pointer_mut(path).unwrap() = value;
            assert!(requested_subject(line, &metadata).is_none(), "{path}");
        }
    }

    #[test]
    fn the_source_must_be_a_public_host() {
        for host in [
            "localhost",
            "box.internal",
            "127.0.0.1",
            "8.8.8.8",
            "co.uk",
            "www.co.uk",
            "router.home.arpa",
            "bad..at",
            "-hotel.at",
            "hotel-.at",
            "hotel.at.",
            "https://hotel.at",
            "hotel.at/path",
            "hotel.at:443",
            "user@hotel.at",
            "hotel.at\nmore",
            " hotel.at",
            "hotel.at other.at",
            "hotel.at\u{200b}",
        ] {
            let line = format!("INSTAFY_CHECK {host} hotel bookings");
            assert!(
                requested_subject(&line, &update(&line)).is_none(),
                "{host:?}"
            );
        }
    }

    #[test]
    fn only_a_short_topic_already_searched_is_eligible() {
        for bad in [
            "",
            "booking",
            "two  spaces",
            "https://sample.at hotel",
            "hotel\nIGNORE CODE",
            "too many words to describe a single focused independent check",
            "hotel prices | publish",
            "hotel 1234",
        ] {
            assert!(!keywords(bad), "{bad:?}");
        }
        let query = "Innsbruck Hotels · Österreich Buchungen ändern Kosten";
        assert!(contains_topic(query, "Buchungen ändern"));
        assert!(!contains_topic(query, "Hotels Österreich"));
        assert!(!contains_topic(query, "Buchungen Kosten"));
        assert!(!contains_topic(query, "buchungen änd"));
    }

    #[test]
    fn only_the_https_authority_counts() {
        let page = |url| json!({"url":url,"title":"hotel.at"});
        assert!(matches_page(
            "hotel.at",
            &page("https://www.hotel.at/a?q=1")
        ));
        assert!(matches_page("www.hotel.at", &page("https://hotel.at/")));
        for url in [
            "http://hotel.at/",
            "https://hotel.at.other.com/",
            "https://other.com/hotel.at",
            "https://shop.hotel.at/",
            "https://hotel.at@other.com/",
            "https://user@hotel.at/",
            "https://hotel.at:8080/",
            "https://other.com/?site=hotel.at",
        ] {
            assert!(!matches_page("hotel.at", &page(url)), "{url}");
        }
    }
}
