//! Mirror Studio's static triangle limits (frontend/src/ar/glb.ts).
//! The graph, rather than a mesh name, determines the selectable part.

use super::json::Document;
use serde_json::Value;

pub(super) const MAX_BYTES: usize = 12 * 1024 * 1024;
pub(super) const MAX_NODES: usize = 2048;

fn number(value: &Value) -> Option<usize> {
    value.as_u64()?.try_into().ok()
}

fn optional(object: &Value, key: &str, default: usize) -> Option<usize> {
    object.get(key).map_or(Some(default), number)
}

fn chunks(bytes: &[u8]) -> Option<(Value, &[u8])> {
    let uint = |offset| -> Option<usize> {
        Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?) as usize)
    };
    if bytes.len() > MAX_BYTES
        || bytes.len() % 4 != 0
        || bytes.get(..4)? != b"glTF"
        || uint(4)? != 2
        || uint(8)? != bytes.len()
    {
        return None;
    }
    let len = uint(12)?;
    if len > 2 * 1024 * 1024 || len % 4 != 0 || bytes.get(16..20)? != b"JSON" {
        return None;
    }
    let binary = bytes.get(28 + len..)?;
    if binary.is_empty()
        || uint(20 + len)? != binary.len()
        || bytes.get(24 + len..28 + len)? != b"BIN\0"
    {
        return None;
    }
    let Document(doc) = serde_json::from_slice(&bytes[20..20 + len]).ok()?;
    let buffers = doc.get("buffers")?.as_array()?;
    let size = number(buffers.first()?.get("byteLength")?)?;
    if doc.pointer("/asset/version")? != "2.0"
        || buffers.len() != 1
        || binary.len().checked_sub(size)? > 3
    {
        return None;
    }
    Some((doc, &binary[..size]))
}

struct View<'a> {
    bytes: &'a [u8],
    stride: Option<usize>,
}

fn views<'a>(doc: &Value, bin: &'a [u8]) -> Option<Vec<View<'a>>> {
    let mut remaining = 32 * 1024 * 1024_usize;
    let mut views = Vec::new();
    for view in doc.get("bufferViews")?.as_array()? {
        let start = optional(view, "byteOffset", 0)?;
        let size = number(view.get("byteLength")?)?;
        if number(view.get("buffer")?)? != 0 || size == 0 {
            return None;
        }
        remaining = remaining.checked_sub(size)?;
        let stride = match view.get("byteStride") {
            Some(value) => {
                let stride = number(value)?;
                if !(4..=252).contains(&stride) || stride % 4 != 0 {
                    return None;
                }
                Some(stride)
            }
            None => None,
        };
        views.push(View {
            bytes: bin.get(start..start.checked_add(size)?)?,
            stride,
        });
    }
    Some(views)
}

// A drawable triangle needs a valid position accessor and, if indexed,
// unsigned scalar indices into that accessor.
fn mesh_triangles(doc: &Value, views: &[View<'_>], mesh: &Value) -> Option<usize> {
    let accessors = doc.get("accessors")?.as_array()?;
    let mut triangles = 0_usize;
    for primitive in mesh.get("primitives")?.as_array()? {
        if optional(primitive, "mode", 4)? != 4 {
            return None;
        }
        if let Some(material) = primitive.get("material") {
            doc.get("materials")?.get(number(material)?)?.as_object()?;
        }
        let pos = accessors.get(number(primitive.pointer("/attributes/POSITION")?)?)?;
        let vertices = number(pos.get("count")?)?;
        let view = views.get(number(pos.get("bufferView")?)?)?;
        let stride = view.stride.unwrap_or(12);
        let offset = optional(pos, "byteOffset", 0)?;
        if pos.get("type")? != "VEC3"
            || number(pos.get("componentType")?)? != 5126
            || stride < 12
            || offset % 4 != 0
            || vertices.checked_sub(1)?
                > view.bytes.len().checked_sub(offset)?.checked_sub(12)? / stride
        {
            return None;
        }
        let count = if let Some(index) = primitive.get("indices") {
            let indices = accessors.get(number(index)?)?;
            let view = views.get(number(indices.get("bufferView")?)?)?;
            if indices.get("type")? != "SCALAR" || view.stride.is_some() {
                return None;
            }
            let width = match number(indices.get("componentType")?)? {
                5121 => 1,
                5123 => 2,
                5125 => 4,
                _ => return None,
            };
            let count = number(indices.get("count")?)?;
            let start = optional(indices, "byteOffset", 0)?;
            if start % width != 0
                || count > view.bytes.len().checked_sub(start)? / width
                || count > 3_000_000 - triangles * 3
            {
                return None;
            }
            for raw in view.bytes[start..].chunks_exact(width).take(count) {
                let mut word = [0; 4];
                word[..width].copy_from_slice(raw);
                if u32::from_le_bytes(word) as usize >= vertices {
                    return None;
                }
            }
            count
        } else {
            vertices
        };
        if count == 0 || count % 3 != 0 || count / 3 > 1_000_000 - triangles {
            return None;
        }
        triangles += count / 3;
    }
    (triangles > 0).then_some(triangles)
}

pub(super) fn check_node(bytes: &[u8], selected: usize) -> Option<()> {
    let (doc, bin) = chunks(bytes)?;
    let scenes = doc.get("scenes")?.as_array()?;
    let nodes = doc.get("nodes")?.as_array()?;
    if scenes.len() != 1 || optional(&doc, "scene", 0)? != 0 || nodes.len() > MAX_NODES {
        return None;
    }
    nodes.get(selected)?.get("mesh")?;
    let views = views(&doc, bin)?;
    for accessor in doc.get("accessors")?.as_array()? {
        let view = views.get(number(accessor.get("bufferView")?)?)?;
        if !(1..=view.bytes.len()).contains(&number(accessor.get("count")?)?) {
            return None;
        }
    }
    let meshes = doc.get("meshes")?.as_array()?;
    let mut counts = vec![None; meshes.len()];
    let mut visited = vec![false; nodes.len()];
    let roots = scenes.first()?.get("nodes")?.as_array()?;
    let mut stack: Vec<_> = roots.iter().map(|root| (root, 0)).collect();
    let mut remaining = 1_000_000_usize;
    while let Some((index, depth)) = stack.pop() {
        let index = number(index)?;
        if depth > 64 || std::mem::replace(visited.get_mut(index)?, true) {
            return None;
        }
        let node = nodes[index].as_object()?;
        if let Some(mesh) = node.get("mesh") {
            let id = number(mesh)?;
            let cached = counts.get_mut(id)?;
            let triangles = match *cached {
                Some(count) => count,
                None => *cached.insert(mesh_triangles(&doc, &views, meshes.get(id)?)?),
            };
            remaining = remaining.checked_sub(triangles)?;
        }
        if let Some(children) = node.get("children") {
            stack.extend(children.as_array()?.iter().map(|child| (child, depth + 1)));
        }
    }
    visited.into_iter().all(|seen| seen).then_some(())
}
