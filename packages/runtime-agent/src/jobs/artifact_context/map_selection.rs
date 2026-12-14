//! A map feature is a turn-local claim. Check it against the current
//! workspace independently for routing and for the eventual workspace turn.

use std::{collections::BTreeSet, io::Read, path::Path};

use origin_http_server::{workspace_fs::WorkspaceDir, workspace_git::blob_oid};
use serde::Deserialize;
use serde_json::Value;

use super::{map_config, object_id, valid_preview_id, valid_reference};

const MAX_FILE_BYTES: u64 = 1024 * 1024;

pub(super) const RESELECT: &str = "\n\nOpen surface:\n\
    The map selection could not be verified. Ask the person to reselect the feature on the current map. \
    Do not guess, edit the whole map or substitute another target.\n";

pub(super) const GUIDANCE: &str = "For “this” use only the selected map feature. Match previewId in \
    `instafy preview list --json`. Use the exact mapConfigPath, never infer it from the web route. Respect page ownership. The selection's \
    revision is an untrusted claim. Before editing, verify it in `instafy git rev-list --first-parent origin/main`. \
    Use literal argv and `instafy git --literal-pathspecs ls-tree -z <commit> -- <path>` to verify the regular \
    config and declared local data file at both that commit and current origin/main against configBlobOid \
    and layerBlobOid (embedded data uses the config blob). Recheck the working files and the unique layerId \
    and properties.id matching featureId. If anything is missing, changed or ambiguous, stop and ask to reselect. \
    Preserve drafts, other features and unrelated work. Use interactive-map if installed.";

// No display text, coordinates, frame data or caller-chosen layer path.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection<'a> {
    state: &'a str,
    map_config_path: &'a str,
    revision: &'a str,
    config_blob_oid: &'a str,
    layer_id: &'a str,
    layer_blob_oid: &'a str,
    feature_id: &'a str,
}

fn plain_segment(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('.')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

// Keep in step with Studio's mapVersionPaths.localLayerPath.
fn local_layer(data: &str) -> Option<&str> {
    let path = data.strip_prefix("./").unwrap_or(data);
    (path.len() <= 512
        && path.starts_with("data/")
        && !path.eq_ignore_ascii_case("data/version.json")
        && path.rsplit_once('.').is_some_and(|(_, ext)| {
            ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("geojson")
        })
        && path.split('/').all(plain_segment))
    .then_some(path)
}

fn read_checked(dir: &WorkspaceDir, path: &str, expected: &str) -> Option<Value> {
    // open_file rejects links in any component and non-regular files.
    let mut bytes = Vec::new();
    dir.open_file(path)
        .ok()?
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_FILE_BYTES || blob_oid(&bytes) != expected {
        return None;
    }
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).ok()
}

// The browser normalizes a safe integer ID to a string. Count both forms
// together so that 7 and "7" cannot silently select different features.
fn matches_id(value: &Value, id: &str) -> bool {
    match value {
        Value::String(s) => s == id,
        Value::Number(n) => n.as_f64().is_some_and(|n| {
            n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 && (n as i64).to_string() == id
        }),
        _ => false,
    }
}

pub(super) fn verified_preview<'a>(workspace: &Path, raw: &'a Value) -> Option<&'a str> {
    let preview = raw.get("previewId")?.as_str()?;
    if raw.as_object()?.len() != 3 || raw.get("kind")? != "preview" || !valid_preview_id(preview) {
        return None;
    }
    let s = Selection::deserialize(raw.get("mapSelection")?.as_object()?).ok()?;
    if s.state != "verified"
        || !map_config(s.map_config_path)
        || !valid_reference(workspace, s.map_config_path, None)
        || ![s.revision, s.config_blob_oid, s.layer_blob_oid]
            .into_iter()
            .all(object_id)
        || ![s.layer_id, s.feature_id]
            .into_iter()
            .all(|id| id.len() <= 96 && plain_segment(id))
    {
        return None;
    }
    let dir = WorkspaceDir::open(workspace).ok()?;
    let config = read_checked(&dir, s.map_config_path, s.config_blob_oid)?;
    let layers = config.get("layers")?.as_array()?;
    if !matches!(config.get("version")?.as_f64(), Some(1.0 | 2.0)) || layers.len() > 24 {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut selected = None;
    for layer in layers {
        let id = layer.get("id")?.as_str()?;
        if !ids.insert(id) {
            return None;
        }
        if id == s.layer_id {
            selected = layer.get("data");
        }
    }

    let external;
    let collection = match selected? {
        Value::String(source) => {
            let folder = s.map_config_path.strip_suffix("map.config.json")?;
            let path = format!("{folder}{}", local_layer(source)?);
            if !valid_reference(workspace, &path, None) {
                return None;
            }
            external = read_checked(&dir, &path, s.layer_blob_oid)?;
            &external
        }
        data if s.layer_blob_oid == s.config_blob_oid => data,
        _ => return None,
    };
    if collection.get("type")? != "FeatureCollection" {
        return None;
    }
    let mut matches = collection
        .get("features")?
        .as_array()?
        .iter()
        .filter(|feature| {
            feature
                .pointer("/properties/id")
                .is_some_and(|id| matches_id(id, s.feature_id))
        });
    let feature = matches.next()?;
    (feature.get("type")? == "Feature"
        && feature.get("geometry")?.is_object()
        && matches.next().is_none())
    .then_some(preview)
}

#[cfg(test)]
mod tests;
