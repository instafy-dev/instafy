import Combine
import Foundation
import RealityKit
import simd

/// Only for the private USDZ just produced by PhotogrammetrySession. Never
/// call the native scene loader on an imported file or a URL from JavaScript.
enum InstafyARMesh {
    private enum Failure: Error { case invalid, oversized }
    private static let inputLimit = 96 * 1024 * 1024
    private static let outputLimit = 12 * 1024 * 1024

    static func convert(_ url: URL) async throws -> Data {
        do {
            try Task.checkCancellation()
            guard url.isFileURL, url.pathExtension.lowercased() == "usdz" else { throw Failure.invalid }
            let info = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize, size > 0
            else { throw Failure.invalid }
            guard size <= inputLimit else { throw Failure.oversized }

            let parts = try await read(url)
            var mesh = Mesh()
            for part in parts {
                try Task.checkCancellation()
                try mesh.append(part)
            }
            return try mesh.encode()
        } catch let error as Failure {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            // Framework errors can contain the private capture URL.
            throw Failure.invalid
        }
    }

    private struct Part: Sendable {
        let transform: simd_float4x4
        let positions: [SIMD3<Float>]
        let indices: [UInt32]
    }

    // RealityKit loads the entire scene as one model. Its root transform
    // converts USD stage units and the up axis to metres and Y-up. Instance
    // transforms still carry the original hierarchy's rotation and scale.
    @MainActor private static func read(_ url: URL) async throws -> [Part] {
        let entity: ModelEntity
        if #available(iOS 18, macOS 15, *) {
            entity = try await ModelEntity(contentsOf: url)
        } else {
            var loaded: ModelEntity?
            for try await model in Entity.loadModelAsync(contentsOf: url).values {
                loaded = model
                break
            }
            guard let loaded else { throw Failure.invalid }
            entity = loaded
        }
        try Task.checkCancellation()
        guard entity.children.isEmpty, let contents = entity.model?.mesh.contents,
              !contents.instances.isEmpty else { throw Failure.invalid }
        let root = entity.transformMatrix(relativeTo: nil)
        var parts = [Part]()
        var vertices = 0, triangles = 0
        for instance in contents.instances {
            guard let model = contents.models[instance.model], !model.parts.isEmpty else { throw Failure.invalid }
            let transform = root * instance.transform
            for part in model.parts {
                try Task.checkCancellation()
                let positions = part.positions
                guard let indices = part.triangleIndices, indices.count > 0, indices.count % 3 == 0,
                      positions.count >= 3 else { throw Failure.invalid }
                vertices += positions.count
                triangles += indices.count / 3
                guard parts.count < 256, vertices <= 500_000, triangles <= 500_000 else { throw Failure.oversized }
                parts.append(Part(transform: transform, positions: positions.elements, indices: indices.elements))
            }
        }
        return parts
    }

    private struct Mesh {
        var positions = [SIMD3<Float>]()
        var indices = [UInt32]()
        var minimum = SIMD3<Float>(repeating: .infinity)
        var maximum = SIMD3<Float>(repeating: -.infinity)
        // Removing the textures makes matching positions on UV seams
        // shareable. Weld exact coordinates only, without quantizing scale.
        var vertexIDs = [SIMD3<Float>: UInt32]()

        mutating func append(_ part: Part) throws {
            let determinant = simd_determinant(part.transform)
            guard determinant.isFinite, determinant != 0 else { throw Failure.invalid }
            var remap = [UInt32](repeating: .max, count: part.positions.count)
            for i in part.indices.indices {
                if i % 16384 == 0 { try Task.checkCancellation() }
                // Reflections reverse the face winding.
                let corner = determinant < 0 ? i + [0, 1, -1][i % 3] : i
                let source = Int(part.indices[corner])
                guard part.positions.indices.contains(source) else { throw Failure.invalid }
                if remap[source] == .max {
                    let p = part.transform * SIMD4<Float>(part.positions[source], 1)
                    guard p.x.isFinite, p.y.isFinite, p.z.isFinite, p.w == 1 else { throw Failure.invalid }
                    let point = SIMD3<Float>(p.x, p.y, p.z)
                    if let id = vertexIDs[point] {
                        remap[source] = id
                    } else {
                        let id = UInt32(positions.count)
                        vertexIDs[point] = id
                        remap[source] = id
                        positions.append(point)
                        minimum = simd_min(minimum, point)
                        maximum = simd_max(maximum, point)
                    }
                }
                indices.append(remap[source])
                // Reconstruction can produce a face with two identical corners
                // after welding. It contributes no surface or normal.
                if i % 3 == 2 {
                    let end = indices.count
                    let a = indices[end - 3], b = indices[end - 2], c = indices[end - 1]
                    if a == b || b == c || c == a { indices.removeLast(3) }
                }
            }
        }

        mutating func encode() throws -> Data {
            vertexIDs.removeAll()
            let vectorBytes = positions.count * 12
            let length = 2 * vectorBytes + indices.count * 4
            guard length <= outputLimit else { throw Failure.oversized }
            let size = maximum - minimum
            guard size.min() > 0, size.max().isFinite else { throw Failure.invalid }
            let origin = minimum + SIMD3<Float>(size.x / 2, 0, size.z / 2)
            minimum -= origin
            maximum -= origin
            for i in positions.indices { positions[i] -= origin }

            // Compute area-weighted normals from the final triangles so
            // non-uniform transforms and the welded seams are both handled.
            var normals = [SIMD3<Float>](repeating: .zero, count: positions.count)
            for i in stride(from: 0, to: indices.count, by: 3) {
                if i % 16384 == 0 { try Task.checkCancellation() }
                let a = Int(indices[i]), b = Int(indices[i + 1]), c = Int(indices[i + 2])
                let face = simd_cross(positions[b] - positions[a], positions[c] - positions[a])
                let area = simd_length_squared(face)
                guard area > 0, area.isFinite else { throw Failure.invalid }
                normals[a] += face
                normals[b] += face
                normals[c] += face
            }
            for i in normals.indices {
                let length = simd_length(normals[i])
                guard length > 0, length.isFinite else { throw Failure.invalid }
                normals[i] /= length
            }

            let doc: [String: Any] = [
                "asset": ["version": "2.0", "generator": "Instafy"],
                "scene": 0, "scenes": [["nodes": [0]]],
                "nodes": [["name": "Scanned object", "mesh": 0, "extras": ["objectCapture": true]]],
                "meshes": [["primitives": [["attributes": ["POSITION": 0, "NORMAL": 1], "indices": 2, "material": 0]]]],
                "materials": [["pbrMetallicRoughness": [
                    "baseColorFactor": [0.09, 0.36, 0.46, 1], "metallicFactor": 0, "roughnessFactor": 0.68
                ]]],
                "accessors": [
                    ["bufferView": 0, "componentType": 5126, "type": "VEC3", "count": positions.count,
                     "min": [minimum.x, minimum.y, minimum.z], "max": [maximum.x, maximum.y, maximum.z]],
                    ["bufferView": 1, "componentType": 5126, "type": "VEC3", "count": positions.count],
                    ["bufferView": 2, "componentType": 5125, "type": "SCALAR", "count": indices.count]
                ],
                "buffers": [["byteLength": length]],
                "bufferViews": [
                    ["buffer": 0, "byteOffset": 0, "byteLength": vectorBytes, "target": 34962],
                    ["buffer": 0, "byteOffset": vectorBytes, "byteLength": vectorBytes, "target": 34962],
                    ["buffer": 0, "byteOffset": 2 * vectorBytes, "byteLength": indices.count * 4, "target": 34963]
                ]
            ]
            var json = try JSONSerialization.data(withJSONObject: doc, options: .sortedKeys)
            while !json.count.isMultiple(of: 4) { json.append(0x20) }
            let total = 28 + json.count + length
            guard total <= outputLimit else { throw Failure.oversized }

            // GLB VEC3 is three packed float32s. SIMD3 storage has padding.
            var data = Data(capacity: total)
            func word(_ bits: UInt32) {
                withUnsafeBytes(of: bits.littleEndian) { data.append(contentsOf: $0) }
            }
            word(0x46546c67)
            word(2)
            word(UInt32(total))
            word(UInt32(json.count))
            word(0x4e4f534a)
            data.append(json)
            word(UInt32(length))
            word(0x004e4942)
            for vectors in [positions, normals] {
                try Task.checkCancellation()
                for v in vectors {
                    word(v.x.bitPattern)
                    word(v.y.bitPattern)
                    word(v.z.bitPattern)
                }
            }
            for index in indices { word(index) }
            return data
        }
    }
}
