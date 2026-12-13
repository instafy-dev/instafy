import ARKit
import RealityKit
import RoomPlan
import UIKit

@MainActor
class InstafyARCaptureController: UIViewController {
    private var completion: ((InstafyARResult) -> Void)?
    let instructions = UILabel()
    let action = UIButton(configuration: .filled())
    let reset = UIButton(configuration: .plain())

    init(complete: @escaping (InstafyARResult) -> Void) {
        completion = complete
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func install(camera: UIView) {
        view.backgroundColor = .systemBackground
        instructions.font = .preferredFont(forTextStyle: .body)
        instructions.adjustsFontForContentSizeCategory = true
        instructions.textAlignment = .center
        instructions.numberOfLines = 0

        let cancel = UIButton(configuration: .plain())
        cancel.setTitle("Cancel", for: .normal)
        cancel.addAction(UIAction { [weak self] _ in self?.finish(.cancelled) }, for: .touchUpInside)
        reset.setTitle("Reset", for: .normal)
        reset.isHidden = true
        let controls = UIStackView(arrangedSubviews: [cancel, reset, UIView(), action])
        let content = UIStackView(arrangedSubviews: [controls, camera, instructions])
        content.axis = .vertical
        content.spacing = 12
        content.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(content)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8),
            content.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 12),
            content.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -12),
            content.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -16),
            controls.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(backgrounded),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @objc private func backgrounded() { finish(.cancelled) }

    func stop() {}

    func finish(_ result: InstafyARResult) {
        guard let complete = completion else { return }
        completion = nil
        stop()
        complete(result)
    }
}

final class InstafyARMeasureController: InstafyARCaptureController, ARSessionDelegate {
    private let camera = ARView(frame: .zero, cameraMode: .ar, automaticallyConfigureSession: false)
    private var start: SIMD3<Float>?
    private var metres: Double?

    override func viewDidLoad() {
        super.viewDidLoad()
        install(camera: camera)
        camera.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(selectPoint(_:))))
        reset.addAction(UIAction { [weak self] _ in self?.clear() }, for: .touchUpInside)
        action.setTitle("Use distance", for: .normal)
        action.addAction(UIAction { [weak self] _ in
            if let metres = self?.metres { self?.finish(.measurement(metres)) }
        }, for: .touchUpInside)
        clear()
        let config = ARWorldTrackingConfiguration()
        config.planeDetection = [.horizontal, .vertical]
        camera.session.delegate = self
        camera.session.run(config)
    }

    override func stop() {
        camera.session.delegate = nil
        camera.session.pause()
    }

    private func clear() {
        camera.scene.anchors.removeAll()
        start = nil
        metres = nil
        action.isEnabled = false
        reset.isHidden = true
        instructions.text = "Move slowly to detect a surface, then tap the first point."
    }

    @objc private func selectPoint(_ tap: UITapGestureRecognizer) {
        guard metres == nil else { return }
        guard let frame = camera.session.currentFrame, case .normal = frame.camera.trackingState,
              let hit = camera.raycast(from: tap.location(in: camera), allowing: .existingPlaneGeometry,
                                       alignment: .any).first else {
            instructions.text = "Move slowly, then tap a detected wall, floor or tabletop."
            return
        }
        let position = hit.worldTransform.columns.3
        let point = SIMD3<Float>(position.x, position.y, position.z)
        let materials = [UnlitMaterial(color: .systemCyan)]
        if let start {
            let delta = point - start
            let length = simd_length(delta)
            guard length.isFinite, length > 0.001 else {
                instructions.text = "Tap a different point."
                return
            }
            let line = ModelEntity(mesh: .generateBox(size: [0.004, 0.004, length]), materials: materials)
            line.orientation = simd_quatf(from: [0, 0, 1], to: delta / length)
            mark(line, at: (start + point) / 2)
            metres = Double(length)
            action.isEnabled = true
            instructions.text = String(format: "Estimated distance  %.2f m", length)
        } else {
            start = point
            reset.isHidden = false
            instructions.text = "Tap the second point on a detected surface."
        }
        mark(ModelEntity(mesh: .generateSphere(radius: 0.008), materials: materials), at: point)
    }

    private func mark(_ entity: ModelEntity, at point: SIMD3<Float>) {
        let anchor = AnchorEntity(world: point)
        anchor.addChild(entity)
        camera.scene.addAnchor(anchor)
    }

    nonisolated func session(_ session: ARSession, didFailWithError error: Error) {
        Task { @MainActor in finish(.failure(.tracking)) }
    }

    nonisolated func sessionWasInterrupted(_ session: ARSession) {
        Task { @MainActor in finish(.cancelled) }
    }
}

@available(iOS 16, *)
final class InstafyARRoomController: InstafyARCaptureController, @preconcurrency RoomCaptureViewDelegate {
    private let camera = RoomCaptureView(frame: .zero)
    private let files: InstafyARFiles

    init(files: InstafyARFiles, complete: @escaping (InstafyARResult) -> Void) {
        self.files = files
        super.init(complete: complete)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        install(camera: camera)
        instructions.text = "Move around the room, following the guidance on screen."
        action.setTitle("Finish scan", for: .normal)
        action.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            action.isEnabled = false
            instructions.text = "Creating room model…"
            camera.captureSession.stop()
        }, for: .touchUpInside)
        camera.delegate = self
        camera.captureSession.run(configuration: .init())
    }

    override func stop() {
        camera.delegate = nil
        if action.isEnabled { camera.captureSession.stop() }
    }

    func captureView(shouldPresent roomDataForProcessing: CapturedRoomData, error: Error?) -> Bool {
        guard error == nil else {
            finish(.failure(.room))
            return false
        }
        return true
    }

    func captureView(didPresent processedResult: CapturedRoom, error: Error?) {
        guard error == nil, !processedResult.walls.isEmpty else { return finish(.failure(.room)) }
        Task {
            do {
                try await Task.detached(priority: .userInitiated) { [files] in
                    try processedResult.export(to: files.model, exportOptions: .mesh)
                }.value
                finish(.scan)
            } catch {
                finish(.failure(.room))
            }
        }
    }
}
