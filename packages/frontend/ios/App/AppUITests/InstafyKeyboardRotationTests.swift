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

    func testOutgoingFrameKeepsTheTopFixedAndClearsSend() {
        let transform = InstafyKeyboardRotation.outgoingTransform(height: 874)
        let top = CGPoint(x: 0, y: -437).applying(transform)
        let send = CGPoint(x: 378, y: 523 - 437).applying(transform)
        XCTAssertEqual(top.y, -437, accuracy: 0.01)
        XCTAssertEqual(send.x, 378)
        // At the last narrow frame the button needs about 110 pt of clearance.
        XCTAssertLessThan(send.y + 437, 523 - 110)
    }

    func testLeavesOtherSizesAlone() {
        let portrait = CGRect(x: 0, y: 0, width: 402, height: 874)
        let typing = CGRect(x: 0, y: 0, width: 874, height: 194)
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(portrait, turningTo: landscape))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: portrait.size))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: landscape))
    }
}
