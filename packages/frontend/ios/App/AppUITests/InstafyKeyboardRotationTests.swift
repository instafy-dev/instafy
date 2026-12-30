import XCTest

final class InstafyKeyboardRotationTests: XCTestCase {
    private let landscape = CGSize(width: 874, height: 402)

    func testPortraitKeyboardDoesNotShrinkTheLandscapeFrame() {
        for top in [CGFloat(0), 54] {
            let frame = CGRect(x: 0, y: top, width: 402, height: 539 - top)
            let restored = InstafyKeyboardRotation.expandedFrame(frame, turningTo: landscape)
            XCTAssertEqual(restored, CGRect(x: 0, y: top, width: 402, height: 874 - top))
        }
    }

    func testLeavesOtherSizesAlone() {
        let portrait = CGRect(x: 0, y: 0, width: 402, height: 874)
        let typing = CGRect(x: 0, y: 0, width: 874, height: 194)
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(portrait, turningTo: landscape))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: portrait.size))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: landscape))
    }
}
