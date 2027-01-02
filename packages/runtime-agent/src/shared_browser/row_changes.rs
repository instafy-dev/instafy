//! Optional control list compression after the browser has finished a step.
//! A reading cannot answer a request. Only the current masked page supplies
//! output, and only the immediately preceding reading can be a base.

use super::{
    CallToolResult, JsonObject, JsonValue, SharedBrowserRequest, Uuid, json, valid_snapshot_id,
};
use sha2::{Digest, Sha256};

const ACTIVITY_ROWS: &str = "instafy.dev/pageRows";
const MIN_ROWS: usize = 16;

pub(super) struct Reading {
    key: String,
    scope: [u8; 32],
    snapshot: String,
    rows: Vec<[u8; 32]>,
}

impl Reading {
    fn from_page(page: &JsonValue) -> Option<Self> {
        let controls = page.get("controlRows")?.as_array()?;
        if !(MIN_ROWS..=200).contains(&controls.len())
            || !page.get("ok")?.as_bool()?
            || page.get("secretScreen")?.as_bool()?
            || [
                "message",
                "blank",
                "stepTimedOut",
                "busy",
                "withheld",
                "terminalConsent",
                "interactiveElements",
                "changedRows",
                "rowSet",
                "rowsSince",
            ]
            .iter()
            .any(|key| page.get(key).is_some())
        {
            return None;
        }
        let snapshot = page.get("snapshotId")?.as_str()?;
        let owner = page.get("browserPageId")?.as_str()?;
        let url = page.get("url")?.as_str()?;
        let tab = match page.get("tabId") {
            Some(tab) => tab.as_str()?,
            None => owner,
        };
        if !valid_snapshot_id(snapshot)
            || owner.is_empty()
            || tab.is_empty()
            || !(url.starts_with("https://") || url.starts_with("http://"))
        {
            return None;
        }
        // snapshotId alone omits state such as checked and expanded. Compare
        // every printed field, preserving array order and explicit indices.
        // Leave headroom for the current page in the bounded MCP event.
        let mut remaining = 128 * 1024usize;
        let mut rows = Vec::with_capacity(controls.len());
        for (index, row) in controls.iter().enumerate() {
            if row.get(0)?.as_u64()? != index as u64 {
                return None;
            }
            let bytes = serde_json::to_vec(row).ok()?;
            remaining = remaining.checked_sub(bytes.len())?;
            rows.push(Sha256::digest(bytes).into());
        }
        Some(Self {
            key: Uuid::new_v4().simple().to_string()[..16].to_owned(),
            scope: Sha256::digest(serde_json::to_vec(&(owner, tab, url)).ok()?).into(),
            snapshot: snapshot.to_owned(),
            rows,
        })
    }
}

/// A missing or mismatched base simply gets all current rows. Explicit page
/// reads, navigation and tab changes never accept a base in the first place.
pub(super) fn present(
    result: &mut CallToolResult,
    request: &SharedBrowserRequest,
    previous: Option<&Reading>,
    since: Option<&str>,
) -> Option<Reading> {
    let page = result.structured_content.as_mut()?;
    let current = Reading::from_page(page)?;
    page["rowSet"] = json!(current.key);
    let Some(base) = previous.filter(|base| {
        Some(base.key.as_str()) == since
            && base.scope == current.scope
            && base.rows.len() == current.rows.len()
            && (request.path == "/v1/scroll"
                || request
                    .body
                    .as_ref()
                    .and_then(|body| body.get("snapshotId"))
                    .and_then(JsonValue::as_str)
                    == Some(base.snapshot.as_str()))
    }) else {
        return Some(current);
    };
    let changed: Vec<_> = current
        .rows
        .iter()
        .zip(&base.rows)
        .enumerate()
        .filter_map(|(i, (new, old))| (new != old).then_some(i))
        .collect();
    if changed.len() > current.rows.len() / 2 {
        return Some(current);
    }
    let updates: Vec<_> = changed
        .iter()
        .map(|&i| page["controlRows"][i].clone())
        .collect();
    // Preserve the full fresh list for link and search attribution. Codex
    // excludes MCP client metadata from both model and code-cell results.
    let mut activity = json!({"snapshotId": page["snapshotId"], "url": page["url"]});
    activity["controlRows"] = page.as_object_mut()?.remove("controlRows")?;
    let mut metadata = JsonObject::new();
    metadata.insert(ACTIVITY_ROWS.to_owned(), activity);
    result.meta = Some(metadata.into());
    page["changedRows"] = JsonValue::Array(updates);
    page["rowsSince"] = json!(base.key);
    Some(current)
}

pub(crate) fn activity_page(result: &codex_protocol::mcp::CallToolResult) -> Option<&JsonValue> {
    let page = result.structured_content.as_ref()?;
    if page.get("changedRows").is_some() {
        let reading = result.meta.as_ref()?.get(ACTIVITY_ROWS)?;
        return (reading["snapshotId"] == page["snapshotId"] && reading["url"] == page["url"])
            .then_some(reading);
    }
    Some(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_test_wire::wire_result;
    use crate::shared_browser::{browser_call, successful_tool_result};
    use crate::shared_browser_activity::step_page_links;

    fn page() -> JsonValue {
        let mut elements: Vec<_> = (0..20)
            .map(|i| {
                json!({
                    "index":i,"tag":"button","label":format!("Button {i}")
                })
            })
            .collect();
        elements[2] = json!({"index":2,"tag":"a","label":"Link","href":"/route"});
        elements[3] = json!({"index":3,"tag":"input","label":"City","inputType":"search"});
        json!({"ok":true,"snapshotId":"a".repeat(64),"browserPageId":"chat",
               "url":"https://example.test/","secretScreen":false,
               "visibleText":"Read this","interactiveElements":elements})
    }

    fn result(page: JsonValue, base: Option<&Reading>) -> (CallToolResult, Option<Reading>) {
        let (tool, args) = if let Some(base) = base {
            (
                "click",
                json!({"rows":true,"rowsSince":base.key,"snapshotId":base.snapshot,"index":0}),
            )
        } else {
            ("snapshot", json!({"rows":true}))
        };
        let (request, format) = browser_call(tool, args.as_object().cloned()).unwrap();
        let mut response = successful_tool_result(tool, page, format.rows);
        let fresh = present(&mut response, &request, base, format.since.as_deref());
        (response, fresh)
    }

    #[tokio::test]
    async fn changes_follow_every_printed_field_even_when_the_snapshot_id_is_unchanged() {
        let (full, base) = result(page(), None);
        let base = base.unwrap();
        let mut old = full.structured_content.unwrap();
        assert_eq!(old["rowSet"], base.key);
        let mut updated = page();
        updated["interactiveElements"][0]["checked"] = json!(true);
        updated["interactiveElements"][1]["expanded"] = json!(false);
        updated["interactiveElements"][4]["label"] = json!("[redacted secret]");
        updated["interactiveElements"][5]["futureField"] = json!({"choice":"Å"});
        updated["done"] = json!("The button changed.");
        let (step, next) = result(updated.clone(), Some(&base));
        let read: codex_protocol::mcp::CallToolResult =
            serde_json::from_value(wire_result(step).await).unwrap();
        let output = read
            .as_function_call_output_payload()
            .body
            .to_text()
            .unwrap();
        let patch: JsonValue = serde_json::from_str(&output).unwrap();
        assert_eq!(patch["rowsSince"], base.key);
        assert_ne!(patch["rowSet"], base.key);
        assert_eq!(patch["snapshotId"], base.snapshot);
        assert_eq!(patch["done"], updated["done"]);
        assert_eq!(patch["changedRows"].as_array().unwrap().len(), 4);
        assert!(patch.get("controlRows").is_none());
        assert!(!output.contains("/route"));
        assert_eq!(
            step_page_links(activity_page(&read)),
            step_page_links(Some(&updated))
        );
        for row in patch["changedRows"].as_array().unwrap() {
            old["controlRows"][row[0].as_u64().unwrap() as usize] = row.clone();
        }
        assert_eq!(
            old["controlRows"],
            result(updated.clone(), None).0.structured_content.unwrap()["controlRows"]
        );

        let (same, _) = result(updated.clone(), next.as_ref());
        assert_eq!(same.structured_content.unwrap()["changedRows"], json!([]));
        updated["snapshotId"] = json!("b".repeat(64));
        updated["interactiveElements"][2]["href"] = json!("/new");
        let (different, _) = result(updated.clone(), next.as_ref());
        let next_read = serde_json::from_value(wire_result(different).await).unwrap();
        assert_eq!(
            step_page_links(activity_page(&next_read)),
            step_page_links(Some(&updated))
        );
        assert_eq!(
            next_read.structured_content.unwrap()["changedRows"][0][3]["href"],
            "/new"
        );
    }

    #[test]
    fn ambiguous_or_withheld_pages_never_replace_the_list_with_changes() {
        let base = result(page(), None).1.unwrap();
        for (field, value) in [
            ("browserPageId", json!("different")),
            ("tabId", json!("octo_3")),
            ("url", json!("https://example.test/other")),
            ("secretScreen", json!(true)),
            ("message", json!("Stop here.")),
            ("stepTimedOut", json!(true)),
            ("busy", json!(true)),
            ("blank", json!(true)),
            ("withheld", json!(true)),
            ("terminalConsent", json!({})),
        ] {
            let mut input = page();
            input[field] = value;
            let (response, reading) = result(input, Some(&base));
            assert!(response.meta.is_none(), "{field}");
            let output = response.structured_content.unwrap();
            assert!(output["controlRows"].is_array(), "{field}");
            if !matches!(field, "url" | "tabId" | "browserPageId") {
                assert!(reading.is_none(), "{field}");
                assert!(output.get("rowSet").is_none(), "{field}");
            }
        }
        let mut missing = page();
        missing["interactiveElements"].as_array_mut().unwrap().pop();
        let mut sparse = page();
        sparse["interactiveElements"][2]["index"] = json!(0);
        let mut large = page();
        large["interactiveElements"][1]["label"] = json!("x".repeat(128 * 1024));
        let mut reordered = page();
        reordered["interactiveElements"]
            .as_array_mut()
            .unwrap()
            .reverse();
        let mut replaced = page();
        for row in replaced["interactiveElements"].as_array_mut().unwrap() {
            row["disabled"] = json!(true);
        }
        for input in [missing, sparse, large, reordered, replaced] {
            let (response, _) = result(input, Some(&base));
            assert!(response.structured_content.unwrap()["controlRows"].is_array());
            assert!(response.meta.is_none());
        }
    }

    #[test]
    fn a_key_from_another_call_or_another_target_is_never_a_base() {
        let base = result(page(), None).1.unwrap();
        let other = result(page(), None).1.unwrap();
        for (key, snapshot) in [
            (other.key, "a".repeat(64)),
            (base.key.clone(), "b".repeat(64)),
        ] {
            let args = json!({"index":0,"snapshotId":snapshot,"rows":true,"rowsSince":key});
            let (request, format) = browser_call("click", args.as_object().cloned()).unwrap();
            let mut response = successful_tool_result("click", page(), format.rows);
            present(
                &mut response,
                &request,
                Some(&base),
                format.since.as_deref(),
            );
            assert!(response.structured_content.unwrap()["controlRows"].is_array());
        }
    }
}
