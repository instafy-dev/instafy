import Foundation

extension InstafyARFiles {
    /// Only call after a successful native reconstruction. The input is the
    /// session's own file, never a preview, URL or archive supplied by the web view.
    func captureResult(editableObject: Bool) async throws -> (format: String, dataBase64: String) {
        if editableObject, #available(iOS 17, macOS 14, *) {
            do {
                let mesh = try await InstafyARMesh.convert(model)
                try Task.checkCancellation()
                guard !mesh.isEmpty, mesh.count <= Self.limit else { throw InstafyARError.oversized }
                return ("glb", mesh.base64EncodedString())
            } catch {
                // Keep the original available for explicit preview or save if
                // geometry conversion failed. Never substitute it for cancellation.
                if error is CancellationError || Task.isCancelled { throw CancellationError() }
            }
        }
        try Task.checkCancellation()
        return ("usdz", try readScan())
    }
}
