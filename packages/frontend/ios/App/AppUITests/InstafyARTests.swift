import XCTest

final class InstafyARTests: XCTestCase {
    func testCoverageRequiresAFullPassAndKeepsItThroughOptionalPasses() {
        let partial = InstafyARCoverage(passComplete: false, priorPasses: 0, shots: 19, limit: 20)
        XCTAssertFalse(partial.canFinish)
        XCTAssertFalse(partial.canAddPass)
        XCTAssertFalse(partial.needsRetake)
        let missed = InstafyARCoverage(passComplete: false, priorPasses: 0, shots: 20, limit: 20)
        XCTAssertTrue(missed.needsRetake)
        XCTAssertFalse(missed.canFinish)
        let full = InstafyARCoverage(passComplete: true, priorPasses: 0, shots: 14, limit: 20)
        XCTAssertTrue(full.canFinish)
        XCTAssertTrue(full.canAddPass)
        let extra = InstafyARCoverage(passComplete: false, priorPasses: 1, shots: 20, limit: 20)
        XCTAssertTrue(extra.canFinish)
        XCTAssertFalse(extra.canAddPass)
        XCTAssertFalse(extra.needsRetake)
    }

    func testNoExportOnMissingResultIncompleteStitchingOrInsufficientPhotos() {
        let accepts = InstafyARCoverage.acceptsModel
        XCTAssertFalse(accepts(false, false, 5, []))
        XCTAssertFalse(accepts(true, true, 5, []))
        XCTAssertFalse(accepts(true, false, 5, [1, 2, 4]))
        XCTAssertTrue(accepts(true, false, 5, [1, 1, 3]))
    }

    // A metre-based USDA wedge in a stored ZIP, with a 90° parent rotation,
    // translation and nonuniform child scale. Final size is 100 × 60 × 40 mm.
    // The ninth face [0, 1, 0] collapses to a line. Keep all eight real faces.
    private let wedge = Data(base64Encoded:
        "UEsDBAoAAAAAAGCLjl0TYTG6bgMAAG4DAAAMABYAd2VkZ2UtbS51c2RhhhkSAAAAAAAAAAAAAAAAAAAAAAAAACN1c2RhIDEu" +
        "MAooCiAgICBkZWZhdWx0UHJpbSA9ICJTeW50aGV0aWMiCiAgICBtZXRlcnNQZXJVbml0ID0gMQogICAgdXBBeGlzID0gIlki" +
        "CikKCmRlZiBYZm9ybSAiU3ludGhldGljIgp7CiAgICBkb3VibGUzIHhmb3JtT3A6dHJhbnNsYXRlID0gKDAuMDIsIDAuMDEs" +
        "IC0wLjAxKQogICAgZmxvYXQgeGZvcm1PcDpyb3RhdGVZID0gOTAKICAgIHVuaWZvcm0gdG9rZW5bXSB4Zm9ybU9wT3JkZXIg" +
        "PSBbInhmb3JtT3A6dHJhbnNsYXRlIiwgInhmb3JtT3A6cm90YXRlWSJdCgogICAgZGVmIFhmb3JtICJBbmlzb3Ryb3BpYyIK" +
        "ICAgIHsKICAgICAgICBmbG9hdDMgeGZvcm1PcDpzY2FsZSA9ICgyLCAxLjUsIDEuMjUpCiAgICAgICAgdW5pZm9ybSB0b2tl" +
        "bltdIHhmb3JtT3BPcmRlciA9IFsieGZvcm1PcDpzY2FsZSJdCgogICAgICAgIGRlZiBNZXNoICJBc3ltbWV0cmljV2VkZ2Ui" +
        "CiAgICAgICAgewogICAgICAgICAgICBwb2ludDNmW10gcG9pbnRzID0gWygwLCAwLCAwKSwgKDAsIDAsIDAuMDgpLCAoMCwg" +
        "MC4wNCwgMC4wMTYpLCAoMC4wMiwgMCwgMCksICgwLjAyLCAwLCAwLjA4KSwgKDAuMDIsIDAuMDQsIDAuMDE2KV0KICAgICAg" +
        "ICAgICAgZmxvYXQzW10gZXh0ZW50ID0gWygwLCAwLCAwKSwgKDAuMDIsIDAuMDQsIDAuMDgpXQogICAgICAgICAgICBpbnRb" +
        "XSBmYWNlVmVydGV4Q291bnRzID0gWzMsIDMsIDMsIDMsIDMsIDMsIDMsIDMsIDNdCiAgICAgICAgICAgIGludFtdIGZhY2VW" +
        "ZXJ0ZXhJbmRpY2VzID0gWzAsMSwyLCAzLDUsNCwgMCwzLDQsIDAsNCwxLCAxLDQsNSwgMSw1LDIsIDAsMiw1LCAwLDUsMywg" +
        "MCwxLDBdCiAgICAgICAgICAgIHVuaWZvcm0gdG9rZW4gc3ViZGl2aXNpb25TY2hlbWUgPSAibm9uZSIKICAgICAgICB9CiAg" +
        "ICB9Cn0KUEsBAgAACgAAAAAAYIuOXRNhMbpuAwAAbgMAAAwAFgAAAAAAAAAAAIABAAAAAHdlZGdlLW0udXNkYYYZEgAAAAAA" +
        "AAAAAAAAAAAAAAAAAABQSwUGAAAAAAEAAQBQAAAArgMAAAAA"
    )!

    func testEditableCaptureAndOriginalUseDifferentFormats() async throws {
        let files = try InstafyARFiles()
        try wedge.write(to: files.model)
        let original = try await files.captureResult(editableObject: false)
        XCTAssertEqual(original.format, "usdz")
        XCTAssertEqual(Data(base64Encoded: original.dataBase64), wedge)
        guard #available(iOS 17, *) else { return }
        let result = try await files.captureResult(editableObject: true)
        XCTAssertEqual(result.format, "glb")
        let bytes = try XCTUnwrap(Data(base64Encoded: result.dataBase64))
        XCTAssertLessThanOrEqual(bytes.count, InstafyARFiles.limit)
        XCTAssertTrue(bytes.starts(with: "glTF".utf8))
        let length = bytes[12..<16].reversed().reduce(0) { $0 * 256 + Int($1) }
        let json = try JSONSerialization.jsonObject(with: bytes[20..<(20 + length)])
        let doc = try XCTUnwrap(json as? [String: Any])
        XCTAssertNil(doc["images"])
        XCTAssertNil(doc["textures"])
        let nodes = try XCTUnwrap(doc["nodes"] as? [[String: Any]])
        XCTAssertEqual(nodes.count, 1)
        XCTAssertEqual((nodes[0]["extras"] as? [String: Bool])?["objectCapture"], true)
        let accessors = try XCTUnwrap(doc["accessors"] as? [[String: Any]])
        XCTAssertEqual(accessors.last?["count"] as? Int, 8 * 3)
        let min = try XCTUnwrap(accessors.first?["min"] as? [Double])
        let max = try XCTUnwrap(accessors.first?["max"] as? [Double])
        for (i, expected) in [100.0, 60.0, 40.0].enumerated() {
            XCTAssertEqual((max[i] - min[i]) * 1000, expected, accuracy: 0.01)
        }
        XCTAssertEqual(min[1], 0, accuracy: 0.00001)
        XCTAssertEqual(try Data(contentsOf: files.model), wedge)
    }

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
