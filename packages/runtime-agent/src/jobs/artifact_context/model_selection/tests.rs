use super::*;
use crate::jobs::artifact_context::section;
use serde_json::json;
use std::fs;

const PATH: &str = "parts/twins.GLB";

fn model() -> Value {
    // Two instances with the same label and mesh, in reverse traversal order.
    json!({
        "asset":{"version":"2.0"}, "scenes":[{"nodes":[0]}],
        "nodes":[{"children":[2,1]}, {"mesh":0,"name":"private-label"}, {"mesh":0,"name":"private-label"}],
        "meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1,"material":0}]}],
        "materials":[{"name":"private-material"}], "buffers":[{"byteLength":39}],
        "bufferViews":[{"buffer":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":3}],
        "accessors":[
            {"bufferView":0,"type":"VEC3","componentType":5126,"count":3},
            {"bufferView":1,"type":"SCALAR","componentType":5121,"count":3}
        ]
    })
}

fn encode(document: &str) -> Vec<u8> {
    let mut json = document.as_bytes().to_vec();
    json.resize(json.len().next_multiple_of(4), b' ');
    let mut bytes = b"glTF".to_vec();
    bytes.extend(2u32.to_le_bytes());
    bytes.extend(((28 + json.len() + 40) as u32).to_le_bytes());
    bytes.extend((json.len() as u32).to_le_bytes());
    bytes.extend(b"JSON");
    bytes.extend(json);
    bytes.extend(40u32.to_le_bytes());
    bytes.extend(b"BIN\0");
    for component in [0f32, 0., 0., 1., 0., 0., 0., 1., 0.] {
        bytes.extend(component.to_le_bytes());
    }
    bytes.extend([0, 1, 2, 0]);
    bytes
}

fn save(root: &Path, bytes: &[u8]) -> Value {
    fs::create_dir_all(root.join("parts")).unwrap();
    fs::write(root.join(PATH), bytes).unwrap();
    json!({
        "artifactContext":{"kind":"model","path":PATH,"modelSelection":{
            "state":"verified","revision":"a".repeat(40),"blobOid":blob_oid(bytes),"nodeIndex":2
        }},
        "artifactAwareness":{"mode":"auto","open":[{"kind":"file","path":"other.md"}]}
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
fn original_node_survives_both_routes_without_labels() {
    let root = tempfile::tempdir().unwrap();
    let mut doc = model();
    doc["nodes"][1]["extras"] = json!({"note": "private-note about the other part"});
    let mut metadata = save(root.path(), &encode(&doc.to_string()));
    for mode in ["auto", "picked"] {
        metadata["artifactAwareness"]["mode"] = json!(mode);
        for routing in [true, false] {
            let prompt = section(root.path(), Some(&metadata), routing).unwrap();
            assert!(prompt.contains(&metadata["artifactContext"].to_string()));
            assert!(prompt.contains(VERIFY));
            assert_eq!(prompt.contains(EDIT), !routing);
            for rule in [
                "inspect <source.glb> --node-index <nodeIndex> --expect-blob <blobOid>",
                "selectedPart.nodeIndex",
                "selectedPart.label",
                "the selected part",
                "transform <source.glb> <new.glb> --node-index <nodeIndex> --expect-blob <blobOid>",
            ] {
                assert_eq!(prompt.contains(rule), !routing, "{rule}");
            }
            assert!(!prompt.contains("private-"));
        }
    }
    metadata["artifactAwareness"] = json!({"mode":"auto", "open":[metadata["artifactContext"]]});
    metadata["artifactContext"] = json!({"kind":"file","path":"other.md"});
    let prompt = section(root.path(), Some(&metadata), false).unwrap();
    assert!(prompt.contains("other.md") && !prompt.contains(PATH) && !prompt.contains(VERIFY));
}

#[test]
fn an_editable_preview_requires_its_matching_record_and_installed_command() {
    let root = tempfile::tempdir().unwrap();
    let mut metadata = save(root.path(), &encode(&model().to_string()));
    let file = root.path().join("parts/twins.scene.json");
    let mut record = json!({
        "glb": {"path": PATH, "blob": metadata["artifactContext"]["modelSelection"]["blobOid"]},
        "note": "private-instructions", "command": "private-command"
    });
    fs::write(&file, record.to_string()).unwrap();
    for mode in ["auto", "picked"] {
        metadata["artifactAwareness"]["mode"] = json!(mode);
        let raw = &metadata["artifactContext"];
        assert_eq!(edit_rule(root.path(), PATH, raw, false), NO_EDITOR);
        assert_eq!(edit_rule(root.path(), PATH, raw, true), SCENE_EDIT);
        for routing in [true, false] {
            let prompt = section(root.path(), Some(&metadata), routing).unwrap();
            assert!(prompt.contains(VERIFY) && prompt.contains(&raw.to_string()));
            // The router can ask for clarification before handing off to an editor.
            assert!(prompt.contains("stop before using tools and ask which parts"));
            assert!(
                prompt.contains(
                    "Never infer a group from matching geometry or reuse an earlier amount"
                )
            );
            assert!(!prompt.contains("private-") && !prompt.contains("instafy-ar"));
            assert_eq!(
                prompt.contains(SCENE_EDIT) || prompt.contains(NO_EDITOR),
                !routing
            );
        }
    }
    assert!(
        SCENE_EDIT
            .contains("recolor-part <source.glb> <blobOid> <nodeIndex> '<#RRGGBB>' <new-stem>")
    );
    assert!(SCENE_EDIT.contains("change-part <source.glb> <blobOid> <nodeIndex> <change.json>"));
    assert!(SCENE_EDIT.contains("only the selected part by default"));
    assert!(SCENE_EDIT.contains("explicitly requests related parts"));
    assert!(SCENE_EDIT.contains("scene-edit part-scope <source.glb> <blobOid> <nodeIndex>"));
    assert!(SCENE_EDIT.contains("verify the exact requested scope"));
    assert!(SCENE_EDIT.contains("ask which parts before editing"));
    for guidance in [
        EDIT,
        NO_EDITOR,
        SCENE_BLOCKED,
        RESELECT,
        AUTO_RESELECT,
        VERIFY,
    ] {
        assert!(!guidance.contains("part-scope"));
    }
    let raw = &metadata["artifactContext"];
    for (field, wrong) in [("path", "other.glb".to_string()), ("blob", "0".repeat(40))] {
        let saved = record["glb"][field].take();
        record["glb"][field] = json!(wrong);
        fs::write(&file, record.to_string()).unwrap();
        assert_eq!(edit_rule(root.path(), PATH, raw, true), SCENE_BLOCKED);
        record["glb"][field] = saved;
    }
    for invalid in [
        "{".into(),
        r#"{"glb":null,"glb":{}}"#.into(),
        " ".repeat(65537),
    ] {
        fs::write(&file, invalid).unwrap();
        assert_eq!(edit_rule(root.path(), PATH, raw, true), SCENE_BLOCKED);
    }
    fs::write(&file, r#"{"notes":"unrelated"}"#).unwrap();
    assert_eq!(edit_rule(root.path(), PATH, raw, true), EDIT);
    fs::remove_file(&file).unwrap();
    assert_eq!(edit_rule(root.path(), PATH, raw, true), EDIT);
    #[cfg(unix)]
    {
        fs::write(root.path().join("other.json"), record.to_string()).unwrap();
        std::os::unix::fs::symlink("../other.json", &file).unwrap();
        assert_eq!(edit_rule(root.path(), PATH, raw, true), SCENE_BLOCKED);
    }
}

#[test]
fn automatic_reselection_exposes_no_target_for_an_independent_follow_up() {
    let root = tempfile::tempdir().unwrap();
    let mut metadata = save(root.path(), &encode(&model().to_string()));
    metadata["artifactContext"]["modelSelection"] = json!({"state":"reselect"});
    assert_ne!(AUTO_RESELECT, RESELECT);
    for routing in [true, false] {
        let prompt = section(root.path(), Some(&metadata), routing).unwrap();
        assert!(prompt.starts_with(AUTO_RESELECT));
        assert_eq!(prompt.contains("instafy-ar/SKILL.md"), !routing);
        assert!(prompt.contains("normal chat reply with no actions"));
        assert!(prompt.contains("tap the part again"));
        assert!(prompt.contains("separate whole copy you returned earlier"));
        assert!(prompt.contains("Verify its path and full blob ID"));
        for private in [PATH, "private-label", "other.md", "nodeIndex"] {
            assert!(!prompt.contains(private));
        }
    }

    // Missing or malformed awareness must not default to automatic focus.
    for awareness in [
        json!({"mode":"picked","open":[]}),
        json!({"mode":"unknown","open":[]}),
        json!({"mode":"auto"}),
        json!({"mode":"auto","open":[],"extra":true}),
    ] {
        let mut bad = metadata.clone();
        bad["artifactAwareness"] = awareness;
        reselect(root.path(), &bad);
    }
    metadata
        .as_object_mut()
        .unwrap()
        .remove("artifactAwareness");
    reselect(root.path(), &metadata);
}

#[test]
fn automatic_reselection_requires_only_a_model_path_and_the_exact_marker() {
    let root = tempfile::tempdir().unwrap();
    let mut metadata = save(root.path(), &encode(&model().to_string()));
    metadata["artifactContext"]["modelSelection"] = json!({"state":"reselect"});
    for change in [
        json!({"kind":"file"}),
        json!({"path":"../twins.GLB"}),
        json!({"path":"parts/twins.usdz"}),
        json!({"revision":"a".repeat(40)}),
        json!({"mapSelection":{"state":"reselect"}}),
        json!({"modelSelection":{"state":"reselect","nodeIndex":2}}),
        json!({"modelSelection":{"state":"pending"}}),
    ] {
        let mut bad = metadata.clone();
        bad["artifactContext"]
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        reselect(root.path(), &bad);
    }
}

#[test]
fn stale_or_mixed_selections_never_fall_back_to_another_view() {
    let root = tempfile::tempdir().unwrap();
    let metadata = save(root.path(), &encode(&model().to_string()));
    for change in [
        json!({"modelSelection":null}),
        json!({"modelSelection":["verified","a".repeat(40),metadata["artifactContext"]["modelSelection"]["blobOid"],2]}),
        json!({"kind":"file"}),
        json!({"kind":"preview"}),
        json!({"scalePercent":100}),
        json!({"yaw":0}),
        json!({"mapSelection":{"state":"reselect"}}),
        json!({"blobOid":"a".repeat(40)}),
        json!({"revision":"a".repeat(40)}),
        json!({"path":"../twins.GLB"}),
        json!({"path":"parts/other.glb"}),
    ] {
        let mut bad = metadata.clone();
        bad["artifactContext"]
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        reselect(root.path(), &bad);
    }
    for change in [
        json!({"nodeIndex":0}),
        json!({"nodeIndex":3}),
        json!({"nodeIndex":-1}),
        json!({"nodeIndex":1.5}),
        json!({"nodeIndex":"2"}),
        json!({"nodeIndex":null}),
        json!({"label":"private-label"}),
        json!({"state":"pending"}),
        json!({"revision":"invalid"}),
        json!({"blobOid":"b".repeat(40)}),
    ] {
        let mut bad = metadata.clone();
        bad["artifactContext"]["modelSelection"]
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        reselect(root.path(), &bad);
    }
    let mut modified = model();
    modified["nodes"][2]["name"] = json!("renamed");
    fs::write(root.path().join(PATH), encode(&modified.to_string())).unwrap();
    reselect(root.path(), &metadata);
}

#[cfg(unix)]
#[test]
fn identical_bytes_behind_a_link_are_not_a_target() {
    let root = tempfile::tempdir().unwrap();
    let metadata = save(root.path(), &encode(&model().to_string()));
    let file = root.path().join(PATH);
    fs::rename(&file, root.path().join("original.glb")).unwrap();
    std::os::unix::fs::symlink("../original.glb", file).unwrap();
    reselect(root.path(), &metadata);
}

#[test]
fn rejects_duplicate_keys_unsupported_data_and_ambiguous_graphs() {
    let root = tempfile::tempdir().unwrap();
    let duplicate = model()
        .to_string()
        .replacen(r#""mesh":0"#, r#""mesh":1,"m\u0065sh":0"#, 1);
    reselect(root.path(), &save(root.path(), &encode(&duplicate)));
    for (pointer, value) in [
        ("/nodes/0/children", json!([2, 1, 2])),
        ("/nodes/0/children", json!([1])),
        ("/nodes/0/children", json!([0, 2, 1])),
        ("/nodes/2", json!({"mesh":0,"children":[1]})),
        ("/nodes/2/mesh", json!(1)),
        ("/nodes/2/mesh", json!("0")),
        ("/scenes/0/nodes", json!([0, 2])),
        ("/scenes", json!([{"nodes":[0]},{"nodes":[0]}])),
        ("/buffers/0", json!({"byteLength":39,"uri":"external.bin"})),
        ("/meshes/0/primitives", json!([])),
        ("/meshes/0/primitives/0/indices", json!(0)),
        ("/accessors/0/count", json!(4)),
        ("/bufferViews/1/byteLength", json!(4)),
    ] {
        let mut doc = model();
        *doc.pointer_mut(pointer).unwrap() = value;
        reselect(root.path(), &save(root.path(), &encode(&doc.to_string())));
    }
}

#[test]
fn checks_binary_lengths_and_indices_and_supports_nonindexed_triangles() {
    let mut doc = model();
    let mut bytes = encode(&doc.to_string());
    for end in [0, 4, 12, 24, bytes.len() - 4] {
        assert!(glb::check_node(&bytes[..end], 2).is_none());
    }
    let end = bytes.len();
    bytes[end - 2] = 3;
    assert!(glb::check_node(&bytes, 2).is_none());
    doc["meshes"][0]["primitives"][0]
        .as_object_mut()
        .unwrap()
        .remove("indices");
    assert!(glb::check_node(&encode(&doc.to_string()), 2).is_some());
}
