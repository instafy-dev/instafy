import XCTest

final class InstafyARTests: XCTestCase {
    // A one-layer, 64-byte-aligned USDZ containing a USDA Cube.
    private let cube = Data(base64Encoded:
        "UEsDBBQAAAAAAAAAIQDwUCA4NgAAADYAAAAKABgAbW9kZWwudXNkYYYZFAAAAAAAAAAAAAAAAAAAAAAAAAAAACN1c2RhIDEu" +
        "MAooIGRlZmF1bHRQcmltID0gIkN1YmUiICkKZGVmIEN1YmUgIkN1YmUiIHt9ClBLAQIUAxQAAAAAAAAAIQDwUCA4NgAAADY" +
        "AAAAKABgAAAAAAAAAAACAAQAAAABtb2RlbC51c2RhhhkUAAAAAAAAAAAAAAAAAAAAAAAAAAAAUEsFBgAAAAABAAEAUAAAAHYAAAAAAA=="
    )!

    func testModelRoundTripAndCleanup() throws {
        let directory: URL
        do {
            let files = try InstafyARFiles()
            directory = files.directory
            try files.writePreview(cube.base64EncodedString())
            XCTAssertEqual(try files.readScan(), cube.base64EncodedString())
            XCTAssertEqual(try Data(contentsOf: files.model), cube)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testInvalidBase64AndOversizeData() throws {
        let files = try InstafyARFiles()
        XCTAssertThrowsError(try files.writePreview("not a model"))
        XCTAssertThrowsError(try files.writePreview(String(repeating: "A", count: 16 * 1024 * 1024 + 4))) {
            XCTAssertEqual($0 as? InstafyARError, .oversized)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: files.model.path))
        try Data(count: InstafyARFiles.limit + 1).write(to: files.model)
        XCTAssertThrowsError(try files.readScan()) { XCTAssertEqual($0 as? InstafyARError, .oversized) }
    }

    func testTruncationAndUnsafeArchiveMetadata() {
        for size in 0..<cube.count {
            XCTAssertFalse(InstafyARFiles.accepts(cube.prefix(size)))
        }
        let central = 118
        for offsets in [
            [6, central + 8],    // encryption
            [8, central + 10],   // compression
            [22, central + 24],  // mismatched expansion
            [28],                // misplaced payload
            [30],                // mismatched filename
            [central + 41],      // symlink / special file
            [central + 42],      // redirected local header
            [cube.count - 6]     // corrupted directory offset
        ] {
            var bytes = cube
            for offset in offsets { bytes[offset] = 0xff }
            XCTAssertFalse(InstafyARFiles.accepts(bytes), "offsets \(offsets)")
        }
        for name in ["../ab.usda", "/evil.usda", "C:bad.usda", "model.usdz"] {
            var bytes = cube
            for offset in [30, central + 46] {
                bytes.replaceSubrange(offset..<(offset + 10), with: name.utf8)
            }
            XCTAssertFalse(InstafyARFiles.accepts(bytes), name)
        }
    }

    func testExternalReferencesAreRefused() {
        // A USDA prim referencing https://example.com/a.usda.
        let remote = Data(base64Encoded:
            "UEsDBBQAAAAAAAAAIQBPZCbWRAAAAEQAAAAKABgAbW9kZWwudXNkYYYZFAAAAAAAAAAAAAAAAAAAAAAAAAAAACN1c2RhIDEu" +
            "MApkZWYgIlByaW0iIChyZWZlcmVuY2VzID0gQGh0dHBzOi8vZXhhbXBsZS5jb20vYS51c2RhQCkge30KUEsBAhQDFAAAAAAA" +
            "AAAhAE9kJtZEAAAARAAAAAoAGAAAAAAAAAAAAIABAAAAAG1vZGVsLnVzZGGGGRQAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwUGAAAAAAEAAQBQAAAAhAAAAAAA"
        )!
        XCTAssertFalse(InstafyARFiles.accepts(remote))
    }
}
