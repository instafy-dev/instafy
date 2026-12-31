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
        // At 46° the shrinking layer is 632 pt tall and the keyboard starts
        // 47 pt below its center. The old portrait paint can still be visible.
        let rim = CGPoint(x: 378, y: 523 - 316).applying(transform)
        XCTAssertLessThanOrEqual(rim.y, 47 - 8)
    }

    func testLeavesOtherSizesAlone() {
        let portrait = CGRect(x: 0, y: 0, width: 402, height: 874)
        let typing = CGRect(x: 0, y: 0, width: 874, height: 194)
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(portrait, turningTo: landscape))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: portrait.size))
        XCTAssertNil(InstafyKeyboardRotation.expandedFrame(typing, turningTo: landscape))
    }

    func testWideDraftFitsTheDiagonalUntilTheFirstPortraitPaint() throws {
        let portrait = CGSize(width: 402, height: 874)
        let typing = CGRect(x: 0, y: 0, width: 874, height: 194)
        let fit = try XCTUnwrap(InstafyKeyboardRotation.returningTransform(typing, turningTo: portrait))
        // At 52° the center of Send is still 384 pt to the right and 144 pt
        // above the center of the rotating display. Include its 22 pt radius.
        let angle = CGFloat.pi * 52 / 180
        let send = CGPoint(x: 384, y: -144).applying(fit)
        XCTAssertLessThan(send.x * cos(angle) - send.y * sin(angle) + 22, portrait.width / 2)
        XCTAssertEqual(fit.a, fit.d)
        // Leave the bottom of a draft that has already reflowed above the keys.
        XCTAssertLessThan(CGPoint(x: 0, y: -40).applying(fit).y, 39)
        XCTAssertNil(InstafyKeyboardRotation.returningTransform(CGRect(origin: .zero, size: landscape), turningTo: portrait))
        XCTAssertNil(InstafyKeyboardRotation.returningTransform(typing, turningTo: landscape))
    }
}
