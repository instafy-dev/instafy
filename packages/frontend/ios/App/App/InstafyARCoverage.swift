/// A full RealityKit dial is evidence of coverage. A photo count alone isn't.
/// Starting another pass resets the dial but keeps every earlier photo.
struct InstafyARCoverage {
    let passComplete: Bool
    let priorPasses: Int
    let shots: Int
    let limit: Int

    var atLimit: Bool { shots >= limit }
    var canFinish: Bool { shots >= 3 && shots <= limit && (passComplete || priorPasses > 0) }
    var canAddPass: Bool { passComplete && canFinish && !atLimit }
    var needsRetake: Bool { atLimit && !canFinish }

    /// Evaluate only after processing completes. A single sample can be
    /// reported more than once, so count distinct unusable sample IDs.
    static func acceptsModel(received: Bool, stitchingIncomplete: Bool, shots: Int,
                             unusedSamples: Set<Int>) -> Bool {
        received && !stitchingIncomplete && shots >= 3 && shots - unusedSamples.count >= 3
    }
}
