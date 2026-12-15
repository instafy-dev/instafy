import ARKit
import AVFoundation
import Capacitor
import QuickLook
import RealityKit
import RoomPlan
import SwiftUI

enum InstafyARResult {
    case cancelled, scan, measurement(Double), failure(InstafyARError)
}

@objc(InstafyARPlugin)
public final class InstafyARPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "InstafyARPlugin"
    public let jsName = "InstafyAR"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "preview", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "measure", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scanRoom", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "scanObject", returnType: CAPPluginReturnPromise)
    ]

    private enum Feature: String, CaseIterable {
        case preview, measure, scanRoom, scanObject

        @MainActor var supported: Bool {
            #if targetEnvironment(simulator)
            return false
            #else
            guard ARWorldTrackingConfiguration.isSupported else { return false }
            switch self {
            case .preview, .measure:
                return true
            case .scanRoom:
                if #available(iOS 16, *) { return RoomCaptureSession.isSupported }
            case .scanObject:
                if #available(iOS 17, *) {
                    return ObjectCaptureSession.isSupported && PhotogrammetrySession.isSupported
                }
            }
            return false
            #endif
        }
    }

    @MainActor private var pending: CAPPluginCall?
    @MainActor private var previewSource: InstafyARPreview?

    @objc func getStatus(_ call: CAPPluginCall) {
        Task { @MainActor in
            var status = JSObject()
            for feature in Feature.allCases { status[feature.rawValue] = feature.supported }
            status["editableObject"] = Feature.scanObject.supported
            call.resolve(status)
        }
    }

    @objc func preview(_ call: CAPPluginCall) { open(.preview, call) }
    @objc func measure(_ call: CAPPluginCall) { open(.measure, call) }
    @objc func scanRoom(_ call: CAPPluginCall) { open(.scanRoom, call) }
    @objc func scanObject(_ call: CAPPluginCall) { open(.scanObject, call) }

    private func open(_ feature: Feature, _ call: CAPPluginCall) {
        Task { @MainActor in
            guard feature.supported else { return call.reject(InstafyARError.unsupported.rawValue) }
            guard pending == nil else { return call.reject(InstafyARError.busy.rawValue) }
            pending = call
            bridge?.saveCall(call)
            do {
                if feature != .preview {
                    guard await AVCaptureDevice.requestAccess(for: .video) else { throw InstafyARError.camera }
                }
                let controller = try await makeController(feature, call)
                guard let host = bridge?.viewController, host.viewIfLoaded?.window != nil,
                      host.presentedViewController == nil else { throw InstafyARError.busy }
                controller.modalPresentationStyle = .fullScreen
                host.present(controller, animated: true)
            } catch {
                finish(call, error: error as? InstafyARError ?? .storage)
            }
        }
    }

    @MainActor private func makeController(_ feature: Feature, _ call: CAPPluginCall) async throws -> UIViewController {
        let files = try InstafyARFiles()
        if feature == .preview {
            guard call.getString("format") == "usdz", let encoded = call.getString("dataBase64") else {
                throw InstafyARError.invalid
            }
            try await Task.detached(priority: .userInitiated) { try files.writePreview(encoded) }.value
            let source = InstafyARPreview(files: files) { [weak self] in self?.finish(call) }
            previewSource = source
            let preview = QLPreviewController()
            preview.dataSource = source
            preview.delegate = source
            return preview
        }

        let complete: (InstafyARResult) -> Void = { [weak self] result in
            guard let self, pending === call else { return }
            let done = {
                switch result {
                case .cancelled:
                    self.finish(call, payload: ["cancelled": true])
                case .failure(let error):
                    self.finish(call, error: error)
                case .measurement(let metres):
                    self.finish(call, payload: ["metres": metres])
                case .scan:
                    // Legacy clients and room scans always receive the original USDZ.
                    let editable = feature == .scanObject && call.getString("format") == "glb"
                    Task { @MainActor in
                        do {
                            let result = try await Task.detached(priority: .userInitiated) {
                                try await files.captureResult(editableObject: editable)
                            }.value
                            self.finish(call, payload: ["format": result.format, "dataBase64": result.dataBase64])
                        } catch is CancellationError {
                            self.finish(call, payload: ["cancelled": true])
                        } catch {
                            self.finish(call, error: error as? InstafyARError ?? .storage)
                        }
                    }
                }
            }
            if let capture = bridge?.viewController?.presentedViewController {
                capture.dismiss(animated: true, completion: done)
            } else {
                done()
            }
        }
        switch feature {
        case .measure:
            return InstafyARMeasureController(complete: complete)
        case .scanRoom:
            if #available(iOS 16, *) { return InstafyARRoomController(files: files, complete: complete) }
        case .scanObject:
            #if !targetEnvironment(simulator)
            if #available(iOS 17, *) {
                try FileManager.default.createDirectory(at: files.images, withIntermediateDirectories: false)
                return UIHostingController(rootView: InstafyARObjectCapture(files: files, complete: complete))
            }
            #endif
        default:
            break
        }
        throw InstafyARError.unsupported
    }

    @MainActor private func finish(_ call: CAPPluginCall, payload: JSObject = [:], error: InstafyARError? = nil) {
        guard pending === call else { return }
        pending = nil
        previewSource = nil
        if let error {
            let code: String?
            switch error {
            case .camera: code = "CAMERA_DENIED"
            case .oversized: code = "MODEL_TOO_LARGE"
            case .object: code = "INCOMPLETE_OBJECT"
            default: code = nil
            }
            call.reject(error.rawValue, code)
        } else {
            call.resolve(payload)
        }
        bridge?.releaseCall(call)
    }
}

@MainActor
private final class InstafyARPreview: NSObject, QLPreviewControllerDataSource, @preconcurrency QLPreviewControllerDelegate {
    private let files: InstafyARFiles
    private let done: () -> Void

    init(files: InstafyARFiles, done: @escaping () -> Void) {
        self.files = files
        self.done = done
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        let item = ARQuickLookPreviewItem(fileAt: files.model)
        item.allowsContentScaling = false
        return item
    }

    func previewController(_ controller: QLPreviewController, shouldOpen url: URL, for item: QLPreviewItem) -> Bool {
        false
    }

    func previewControllerDidDismiss(_ controller: QLPreviewController) {
        done()
    }
}
