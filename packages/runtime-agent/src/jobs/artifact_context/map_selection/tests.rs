use super::*;
use crate::jobs::artifact_context::section;
use serde_json::json;
use std::fs;

const CONFIG: &str = "sites/port/map.config.json";
const LAYER: &str = "sites/port/data/stops.geojson";
const SOURCE: &str = "./data/stops.geojson";

fn collection(ids: &[Value]) -> Value {
    let features: Vec<_> = ids
        .iter()
        .map(|id| {
            json!({
                "type": "Feature", "properties": {"id": id, "note": "keep-this-private"},
                "geometry": {"type": "Point", "coordinates": [15, 20]}
            })
        })
        .collect();
    json!({"type": "FeatureCollection", "features": features})
}

fn fixture(root: &Path) -> Value {
    fs::create_dir_all(root.join("sites/port/data")).unwrap();
    let data = collection(&[json!("pin"), json!(42)]).to_string();
    fs::write(root.join(LAYER), &data).unwrap();
    let config = json!({"version": 2, "layers": [{"id":"stops", "type":"points", "data":SOURCE}]})
        .to_string();
    fs::write(root.join(CONFIG), &config).unwrap();
    json!({
        "artifactContext": {"kind":"preview", "previewId":"preview-port", "mapSelection":{
            "state":"verified", "mapConfigPath":CONFIG, "revision":"a".repeat(40),
            "configBlobOid":blob_oid(config.as_bytes()), "layerBlobOid":blob_oid(data.as_bytes()),
            "layerId":"stops", "featureId":"pin"
        }},
        "artifactAwareness":{"mode":"auto", "open":[{"kind":"file","path":"other.md"}]}
    })
}

fn reselect(root: &Path, metadata: &Value) {
    for routing in [true, false] {
        assert_eq!(
            section(root, Some(metadata), routing).as_deref(),
            Some(RESELECT)
        );
    }
}

#[test]
fn the_feature_is_primary_on_both_routes_and_never_part_of_a_nearby_view() {
    let tmp = tempfile::tempdir().unwrap();
    let mut m = fixture(tmp.path());
    for (mode, feature) in [("auto", "pin"), ("picked", "42")] {
        m["artifactAwareness"]["mode"] = json!(mode);
        m["artifactContext"]["mapSelection"]["featureId"] = json!(feature);
        for routing in [true, false] {
            let text = section(tmp.path(), Some(&m), routing).unwrap();
            assert!(text.contains(&m["artifactContext"].to_string()));
            assert!(text.contains("other.md"));
            assert!(!text.contains("keep-this-private"));
            assert_eq!(text.contains(GUIDANCE), !routing);
        }
    }
    m["artifactAwareness"] = json!({"mode":"auto", "open":[m["artifactContext"]]});
    m["artifactContext"] = json!({"kind":"file", "path":"other.md"});
    let text = section(tmp.path(), Some(&m), false).unwrap();
    assert!(text.contains("other.md") && !text.contains("preview-port"));
}

#[test]
fn changes_to_either_file_require_a_new_selection_even_after_routing() {
    let tmp = tempfile::tempdir().unwrap();
    for path in [LAYER, CONFIG] {
        let m = fixture(tmp.path());
        assert!(
            section(tmp.path(), Some(&m), true)
                .unwrap()
                .contains("preview-port")
        );
        let file = tmp.path().join(path);
        fs::write(&file, format!("{} ", fs::read_to_string(&file).unwrap())).unwrap();
        reselect(tmp.path(), &m);
        fs::remove_file(file).unwrap();
        reselect(tmp.path(), &m);
    }
}

#[test]
fn malformed_or_pending_selections_never_offer_an_alternative_target() {
    let tmp = tempfile::tempdir().unwrap();
    let m = fixture(tmp.path());
    for (key, value) in [
        ("state", "reselect"),
        ("state", "pending"),
        ("revision", "main"),
        ("revision", &"F".repeat(40)),
        ("layerId", "other"),
        ("featureId", "missing"),
        ("featureId", "42.0"),
        ("layerBlobOid", &"b".repeat(40)),
        ("configBlobOid", &"c".repeat(40)),
        ("mapConfigPath", "sites/../map.config.json"),
        ("pageTitle", "leak"),
    ] {
        let mut bad = m.clone();
        bad["artifactContext"]["mapSelection"][key] = json!(value);
        reselect(tmp.path(), &bad);
    }
    let s = &m["artifactContext"]["mapSelection"];
    for (key, value) in [
        ("kind", json!("model")),
        ("previewId", json!("https://example.invalid")),
        ("revision", json!("a".repeat(40))),
        ("mapSelection", Value::Null),
        ("mapSelection", json!({"state":"reselect"})),
        (
            "mapSelection",
            json!([
                "verified",
                CONFIG,
                s["revision"],
                s["configBlobOid"],
                "stops",
                s["layerBlobOid"],
                "pin"
            ]),
        ),
    ] {
        let mut bad = m.clone();
        bad["artifactContext"][key] = value;
        reselect(tmp.path(), &bad);
    }
}

#[test]
fn only_an_unambiguous_feature_of_the_declared_source_can_be_selected() {
    let tmp = tempfile::tempdir().unwrap();
    let mut m = fixture(tmp.path());
    let layer = |data: Value| json!({"id":"stops","type":"points","data":data});
    let good = layer(collection(&[json!("pin")]));
    let mut missing_geometry = good.clone();
    missing_geometry["data"]["features"][0]["geometry"] = Value::Null;
    let mut too_many = vec![good.clone()];
    too_many.extend((1..=24).map(|i| json!({"id":format!("layer{i}")})));
    for layers in [
        json!([good, good]),
        Value::Array(too_many),
        json!([missing_geometry]),
        json!([layer(collection(&[json!("pin"), json!("pin")]))]),
        json!([layer(
            json!({"type":"FeatureCollection","features":[{"type":"Feature","id":"pin"}]})
        )]),
        json!([layer(json!({"type":"other","features":[]}))]),
        json!([layer(json!("https://example.invalid/file.geojson"))]),
        json!([layer(json!("data/../stops.geojson"))]),
    ] {
        let config = json!({"version":1,"layers":layers}).to_string();
        fs::write(tmp.path().join(CONFIG), &config).unwrap();
        let oid = blob_oid(config.as_bytes());
        m["artifactContext"]["mapSelection"]["configBlobOid"] = json!(oid);
        m["artifactContext"]["mapSelection"]["layerBlobOid"] = json!(oid);
        reselect(tmp.path(), &m);
    }

    m["artifactContext"]["mapSelection"]["featureId"] = json!("42");
    for (ids, accepted) in [
        (vec![json!(42), json!("42")], false),
        (vec![json!(42)], true),
    ] {
        let config = format!(
            "\u{feff}{}",
            json!({"version":1,"layers":[layer(collection(&ids))]})
        );
        fs::write(tmp.path().join(CONFIG), &config).unwrap();
        let oid = blob_oid(config.as_bytes());
        m["artifactContext"]["mapSelection"]["configBlobOid"] = json!(oid);
        reselect(tmp.path(), &m);
        m["artifactContext"]["mapSelection"]["layerBlobOid"] = json!(oid);
        if accepted {
            assert!(
                section(tmp.path(), Some(&m), false)
                    .unwrap()
                    .contains(GUIDANCE)
            );
        } else {
            reselect(tmp.path(), &m);
        }
    }
}

#[test]
fn only_safe_local_paths_and_bounded_regular_files() {
    for bad in [
        "data/version.JSON",
        "/data/q.json",
        "data//q.json",
        "data/../q.json",
        "data/.q.json",
        "data/q.json?x",
        "data/q.csv",
        "data/q\\t.json",
    ] {
        assert!(local_layer(bad).is_none());
    }
    assert_eq!(
        local_layer("./data/some-dir/name.v1.GEOJSON"),
        Some("data/some-dir/name.v1.GEOJSON")
    );
    let tmp = tempfile::tempdir().unwrap();
    let mut m = fixture(tmp.path());
    let file = tmp.path().join(LAYER);
    let mut bytes = fs::read(&file).unwrap();
    bytes.resize(MAX_FILE_BYTES as usize + 1, b' ');
    fs::write(&file, &bytes).unwrap();
    m["artifactContext"]["mapSelection"]["layerBlobOid"] = json!(blob_oid(&bytes));
    reselect(tmp.path(), &m);
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        let m = fixture(tmp.path());
        fs::rename(&file, outside.path().join("stops.geojson")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("stops.geojson"), file).unwrap();
        reselect(tmp.path(), &m);
    }
}
