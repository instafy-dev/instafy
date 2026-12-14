#if !targetEnvironment(simulator)
import RealityKit
import SwiftUI

@available(iOS 17, *)
@MainActor
struct InstafyARObjectCapture: View {
    let files: InstafyARFiles
    let complete: (InstafyARResult) -> Void

    @State private var session = ObjectCaptureSession()
    @State private var reconstruction: PhotogrammetrySession?
    @State private var progress = 0.0
    @State private var finished = false
    @State private var detectionMissed = false
    @State private var priorPasses = 0
    @State private var submittedShots: Int?
    @State private var unusedSamples = Set<Int>()
    @State private var downsampled = false

    var body: some View {
        VStack(spacing: 16) {
            HStack {
                Button("Cancel") { finish(.cancelled) }
                Spacer()
                Text("Scan object").font(.headline)
            }
            .padding(.horizontal)
            if session.state == .completed {
                Spacer()
                ProgressView("Building model on this device…", value: progress)
                    .padding()
                if !unusedSamples.isEmpty {
                    Text("Skipped \(unusedSamples.count) of \(submittedShots ?? 0) photos.").font(.caption)
                }
                if downsampled {
                    Text("Using smaller photos to fit device memory.").font(.caption)
                }
                Spacer()
            } else {
                ObjectCaptureView(session: session)
                controls
                    .multilineTextAlignment(.center)
                    .buttonStyle(.borderedProminent)
                    .padding(.horizontal)
            }
        }
        .padding(.vertical)
        .task {
            guard !finished, !Task.isCancelled else { return }
            let states = session.stateUpdates
            session.start(imagesDirectory: files.images)
            if case .failed(let error) = session.state { return fail(error) }
            for await state in states {
                guard !finished, !Task.isCancelled else { return finish(.cancelled) }
                switch state {
                case .completed:
                    guard let submittedShots else { return finish(.failure(.object)) }
                    await reconstruct(shots: submittedShots)
                    return
                case .failed(let error):
                    fail(error)
                    return
                default:
                    break
                }
            }
            finish(Task.isCancelled ? .cancelled : .failure(.object))
        }
        .onDisappear { finish(.cancelled) }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            finish(.cancelled)
        }
    }

    private var coverage: InstafyARCoverage {
        InstafyARCoverage(passComplete: session.userCompletedScanPass, priorPasses: priorPasses,
                          shots: session.numberOfShotsTaken, limit: session.maximumNumberOfInputImages)
    }

    private var guidance: String? {
        let feedback = session.feedback
        if feedback.contains(.environmentTooDark) { return "Add more light to continue." }
        if feedback.contains(.outOfFieldOfView) { return "Bring the whole box back into view." }
        if feedback.contains(.objectTooClose) { return "Step back until the whole object fits." }
        if feedback.contains(.objectTooFar) { return "Move closer while keeping the whole object in view." }
        if feedback.contains(.movingTooFast) { return "Slow down and hold the camera steady." }
        if feedback.contains(.environmentLowLight) { return "Use brighter, even light for a clearer model." }
        if #available(iOS 17.4, *), feedback.contains(.objectNotDetected) {
            return "Adjust the box manually to fit just the object."
        }
        switch session.cameraTracking {
        case .limited(reason: .relocalizing): return "Return to the last angle where the object was visible."
        case .limited(reason: .insufficientFeatures): return "Include some textured surroundings to help tracking."
        case .normal: return nil
        default: return "Hold the camera steady while tracking starts."
        }
    }

    @ViewBuilder private var controls: some View {
        switch session.state {
        case .initializing:
            ProgressView("Starting camera…")
        case .ready:
            Text(guidance ?? (detectionMissed ? "Move closer and center the object, then try again."
                                              : "Center a stationary object in good light."))
            Button("Detect object") { detectionMissed = !session.startDetecting() }
        case .detecting:
            Text(guidance ?? "Adjust the box to fit the object.")
            Text("Photos and depth data stay on this device.").font(.caption)
            HStack {
                Button("Reset") { _ = session.resetDetection() }
                Button("Start scan") { session.startCapturing() }
            }
        case .capturing:
            captureControls
        default:
            ProgressView("Preparing photos…")
        }
    }

    @ViewBuilder private var captureControls: some View {
        let status = coverage
        if status.needsRetake {
            Text("Photo limit reached before a full circle. Discard this scan and try again in even light.")
            Button("Discard scan", role: .destructive) { finish(.cancelled) }
        } else {
            if status.atLimit {
                Text("Photo limit reached. You have a complete pass and can finish.")
            } else if status.passComplete {
                Text("Pass complete. Finish or scan at another height without moving the object.")
            } else {
                Text(guidance ?? (priorPasses > 0 ? "Walk another circle at a different height, or finish now."
                                                 : "Walk slowly around the object until the dial fills."))
            }
            HStack {
                if status.canAddPass {
                    Button("Another pass") {
                        guard session.state == .capturing, submittedShots == nil, coverage.canAddPass else { return }
                        priorPasses += 1
                        session.beginNewScanPass()
                    }
                }
                Button("Finish scan") {
                    guard session.state == .capturing, submittedShots == nil, coverage.canFinish else { return }
                    submittedShots = session.numberOfShotsTaken
                    session.finish()
                }
                .disabled(!status.canFinish)
            }
            .disabled(submittedShots != nil)
        }
        Text("\(status.shots) of \(status.limit) photos").font(.caption)
    }

    private func reconstruct(shots: Int) async {
        do {
            let builder = try PhotogrammetrySession(input: files.images)
            reconstruction = builder
            let request = PhotogrammetrySession.Request.modelFile(url: files.model, detail: .reduced)
            var received = false
            var stitchingIncomplete = false
            try builder.process(requests: [request])
            for try await output in builder.outputs {
                guard !finished, !Task.isCancelled else { return finish(.cancelled) }
                switch output {
                case .requestProgress(_, let fraction):
                    progress = fraction
                case .invalidSample(let id, _), .skippedSample(let id):
                    unusedSamples.insert(id)
                case .automaticDownsampling:
                    downsampled = true
                case .stitchingIncomplete:
                    stitchingIncomplete = true
                case .requestComplete(let completed, .modelFile(let url)):
                    received = completed == request && url.standardizedFileURL == files.model.standardizedFileURL
                case .processingComplete:
                    reconstruction = nil
                    let valid = InstafyARCoverage.acceptsModel(received: received,
                        stitchingIncomplete: stitchingIncomplete, shots: shots, unusedSamples: unusedSamples)
                    finish(valid ? .scan : .failure(.object))
                    return
                case .processingCancelled:
                    finish(.cancelled)
                    return
                case .requestError(_, let error):
                    fail(error)
                    return
                default:
                    break
                }
            }
            finish(Task.isCancelled ? .cancelled : .failure(.object))
        } catch {
            fail(error)
        }
    }

    private func fail(_ error: Error) {
        switch error {
        case is CancellationError, ObjectCaptureSession.Error.cancelled:
            finish(.cancelled)
        case ObjectCaptureSession.Error.trackingFailed, ObjectCaptureSession.Error.sensorFailed:
            finish(.failure(.tracking))
        case ObjectCaptureSession.Error.insufficientStorage, ObjectCaptureSession.Error.directoryNotEmpty,
             PhotogrammetrySession.Error.insufficientStorage, PhotogrammetrySession.Error.invalidOutput:
            finish(.failure(.storage))
        default:
            finish(Task.isCancelled ? .cancelled : .failure(.object))
        }
    }

    private func finish(_ result: InstafyARResult) {
        guard !finished else { return }
        finished = true
        reconstruction?.cancel()
        switch session.state {
        case .completed, .failed: break
        default: session.cancel()
        }
        complete(result)
    }
}
#endif
