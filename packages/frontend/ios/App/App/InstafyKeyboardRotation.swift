import CoreGraphics

enum InstafyKeyboardRotation {
    // Restore the portrait web view before UIKit applies the landscape size
    // delta. Otherwise it also subtracts the old keyboard from the new height.
    static func expandedFrame(_ frame: CGRect, turningTo size: CGSize) -> CGRect? {
        guard size.width > size.height, frame.width == size.height, frame.maxY < size.width else { return nil }
        return CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: size.width - frame.minY)
    }
}
