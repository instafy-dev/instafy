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
            session.start(imagesDirectory: files.images)
            for await state in session.stateUpdates {
                guard !finished, !Task.isCancelled else { return }
                switch state {
                case .completed:
                    await reconstruct()
                    return
                case .failed:
                    finish(.failure(.object))
                    return
                default:
                    break
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            finish(.cancelled)
        }
    }

    @ViewBuilder private var controls: some View {
        switch session.state {
        case .initializing:
            ProgressView("Starting camera…")
        case .ready:
            Text(detectionMissed ? "Move closer and center the object, then try again."
                                 : "Center a stationary object in good light.")
            Button("Detect object") { detectionMissed = !session.startDetecting() }
        case .detecting:
            Text("Adjust the box to fit the object.")
            HStack {
                Button("Reset") { _ = session.resetDetection() }
                Button("Start scan") { session.startCapturing() }
            }
        case .capturing:
            Text(session.userCompletedScanPass ? "One pass complete. Finish or scan from another height."
                                               : "Walk slowly around the object to complete a circle.")
            Text("\(session.numberOfShotsTaken) photos").font(.caption)
            HStack {
                if session.userCompletedScanPass && session.numberOfShotsTaken < session.maximumNumberOfInputImages {
                    Button("Another pass") { session.beginNewScanPass() }
                }
                Button("Finish scan") { session.finish() }
                    .disabled(session.numberOfShotsTaken < 3)
            }
        default:
            ProgressView("Preparing photos…")
        }
    }

    private func reconstruct() async {
        do {
            let builder = try PhotogrammetrySession(input: files.images)
            reconstruction = builder
            try builder.process(requests: [.modelFile(url: files.model, detail: .reduced)])
            for try await output in builder.outputs {
                guard !finished, !Task.isCancelled else { return }
                switch output {
                case .requestProgress(_, let fraction):
                    progress = fraction
                case .processingComplete:
                    reconstruction = nil
                    finish(.scan)
                    return
                case .processingCancelled:
                    finish(.cancelled)
                    return
                case .requestError:
                    finish(.failure(.object))
                    return
                default:
                    break
                }
            }
            finish(.failure(.object))
        } catch {
            finish(.failure(.object))
        }
    }

    private func finish(_ result: InstafyARResult) {
        guard !finished else { return }
        finished = true
        reconstruction?.cancel()
        if session.state != .completed { session.cancel() }
        complete(result)
    }
}
#endif
