import Foundation

enum InstafyARError: String, Error {
    case unsupported = "This AR feature is unavailable on this device."
    case camera = "Allow camera access for Instafy in Settings to use AR."
    case busy = "Close the current view before starting AR."
    case oversized = "The model exceeds 12 MiB. Try a smaller model or scan."
    case invalid = "Choose a self-contained, uncompressed USDZ model."
    case storage = "Could not read or write the local AR model."
    case tracking = "AR tracking stopped. Try again in good light."
    case object = "Could not reconstruct the object. Try capturing it from more angles."
    case room = "Could not create a room model. Try scanning more of the walls."
}

/// Each operation owns its own temporary directory. No path or URL comes from JavaScript.
final class InstafyARFiles {
    static let limit = 12 * 1024 * 1024
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    var model: URL { directory.appendingPathComponent("Model.usdz") }
    var images: URL { directory.appendingPathComponent("Images", isDirectory: true) }

    init() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    }

    deinit {
        try? FileManager.default.removeItem(at: directory)
    }

    func writePreview(_ encoded: String) throws {
        guard encoded.utf8.count <= Self.limit / 3 * 4 else { throw InstafyARError.oversized }
        guard let data = Data(base64Encoded: encoded), Self.accepts(data) else { throw InstafyARError.invalid }
        try data.write(to: model, options: [.atomic, .completeFileProtection])
    }

    func readScan() throws -> String {
        let size = try model.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size <= Self.limit else { throw InstafyARError.oversized }
        let data = try Data(contentsOf: model, options: .mappedIfSafe)
        guard Self.accepts(data) else { throw InstafyARError.invalid }
        return data.base64EncodedString()
    }

    /// USDZ permits only stored ZIP entries aligned to 64 bytes. Check both indexes
    /// and never extract the files. Quick Look handles the binary USD scene itself.
    static func accepts(_ data: Data) -> Bool {
        guard data.count >= 22, data.count <= limit else { return false }
        let end = data.count - 22
        func word(_ offset: Int) -> Int {
            Int(data[offset]) | Int(data[offset + 1]) << 8
        }
        func dword(_ offset: Int) -> Int {
            word(offset) | word(offset + 2) << 16
        }
        let count = word(end + 10)
        let central = dword(end + 16)
        guard dword(end) == 0x06054b50, dword(end + 4) == 0, word(end + 20) == 0,
              (1...1024).contains(count), word(end + 8) == count,
              central + dword(end + 12) == end else { return false }

        var cursor = central
        var local = 0
        var names = Set<String>()
        var references = Set<String>()
        for index in 0..<count {
            guard cursor + 46 <= end, local + 30 <= central,
                  dword(cursor) == 0x02014b50, dword(local) == 0x04034b50,
                  dword(cursor + 42) == local, word(cursor + 34) == 0,
                  [0, 0x8000].contains(word(cursor + 40) & 0xf000), // regular files
                  [0, 0x800].contains(word(local + 6)), word(local + 8) == 0,
                  data[(local + 6)..<(local + 28)] == data[(cursor + 8)..<(cursor + 30)]
            else { return false }

            let length = word(local + 26)
            let start = local + 30 + length + word(local + 28)
            let size = dword(local + 18)
            guard (1...1024).contains(length), start % 64 == 0, start + size <= central,
                  dword(local + 22) == size, cursor + 46 + length <= end else { return false }
            let nameBytes = data[(local + 30)..<(local + 30 + length)]
            guard nameBytes == data[(cursor + 46)..<(cursor + 46 + length)],
                  let name = String(bytes: nameBytes, encoding: .utf8), safePath(name),
                  names.insert(name).inserted else { return false }

            let bytes = data[start..<(start + size)]
            switch (name as NSString).pathExtension.lowercased() {
            case "usd", "usda", "usdc":
                if bytes.starts(with: "#usda ".utf8) {
                    guard let text = String(bytes: bytes, encoding: .utf8) else { return false }
                    let fields = text.split(separator: "@", maxSplits: 8193, omittingEmptySubsequences: false)
                    guard fields.count <= 8193, fields.count % 2 == 1 else { return false }
                    for i in stride(from: 1, to: fields.count, by: 2) {
                        let path = fields[i].hasPrefix("./") ? fields[i].dropFirst(2) : fields[i]
                        guard safePath(String(path)) else { return false }
                        references.insert(String(path))
                    }
                } else {
                    guard bytes.starts(with: "PXR-USDC".utf8),
                          !["://", "file:", "../", "..\\"].contains(where: {
                              bytes.range(of: Data($0.utf8)) != nil
                          }) else { return false }
                }
            case "png", "jpg", "jpeg", "exr", "avif", "m4a", "mp3", "wav":
                guard index > 0 else { return false }
            default:
                return false
            }
            cursor += 46 + length + word(cursor + 30) + word(cursor + 32)
            local = start + size
        }
        return cursor == end && local == central && references.isSubset(of: names)
    }

    private static func safePath(_ name: String) -> Bool {
        let invalid = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: ":\\%?#[]"))
        return !name.isEmpty && name.utf8.count <= 1024 && name.rangeOfCharacter(from: invalid) == nil &&
            name.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
                !$0.isEmpty && $0 != "." && $0 != ".."
            }
    }
}
