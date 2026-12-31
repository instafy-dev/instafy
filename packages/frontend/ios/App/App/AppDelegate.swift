import UIKit
import Capacitor
import WebKit
import GameController
import AVFoundation
import Speech
import AVFAudio

private let nativeShakeEventName = "instafy:native-shake"
private let nativeVoiceInputEventName = "instafy:native-voice-input"
private let nativeVoiceInputBridgeName = "instafyVoiceInput"
private let nativeAudioSessionEventName = "instafy:native-audio-session"
private let nativeAudioSessionBridgeName = "instafyAudioSession"
private let navigationScreenBridgeName = "instafyNavigationScreen"
private let nativeUiTestSessionEnvironmentKey = "INSTAFY_UI_TEST_SESSION"
private let nativeOtaUiTestEnvironmentKey = "INSTAFY_UI_TEST_DISABLE_NATIVE_OTA"
private let nativeOtaUiTestJavascriptFlag = "__INSTAFY_UI_TEST_DISABLE_NATIVE_OTA__"

private func nativeOtaDisabledForUiTesting() -> Bool {
    #if DEBUG
    return ProcessInfo.processInfo.environment[nativeOtaUiTestEnvironmentKey] == "1"
    #else
    return false
    #endif
}

private func nativeUiTestSessionIsActive() -> Bool {
    #if DEBUG
    return ProcessInfo.processInfo.environment[nativeUiTestSessionEnvironmentKey] == "1"
    #else
    return false
    #endif
}

#if DEBUG
private let pageDialogsUiTestEnvironmentKey = "INSTAFY_UI_TEST_PAGE_DIALOGS"

// Buttons on the app's own page that open its dialogs, and one that opens a dialog from a frame
// in it, each writing what the page heard back. For AppUITests/InstafyPageDialogTests only.
private let pageDialogsUiTestScript = """
(() => {
  const panel = document.createElement("div");
  Object.assign(panel.style, {
    position: "fixed", left: "0", right: "0", bottom: "0", zIndex: "2147483647",
    display: "flex", flexWrap: "wrap", gap: "8px", padding: "12px 12px 40px", background: "#fff",
  });
  const result = document.createElement("p");
  result.textContent = "Dialog result: none";
  const frame = document.createElement("iframe");
  frame.title = "Dialog test frame";
  Object.assign(frame.style, { width: "1px", height: "1px", border: "0" });
  const add = (label, run) => {
    const button = document.createElement("button");
    button.textContent = label;
    button.addEventListener("click", () => { result.textContent = "Dialog result: " + run(); });
    panel.appendChild(button);
  };
  add("Page confirm", () => "confirm " + window.confirm("Confirm from the page"));
  add("Page alert", () => { window.alert("Alert from the page"); return "alert closed"; });
  add("Page prompt", () => "prompt " + window.prompt("Prompt from the page", "typed text"));
  add("Frame confirm", () => "frame confirm " + frame.contentWindow.confirm("Confirm from a frame"));
  panel.append(result, frame);
  document.body.appendChild(panel);
})();
"""
#endif

private func resetNativeOtaForUiTestingIfNeeded() {
    guard nativeOtaDisabledForUiTesting() else {
        return
    }

    // Capacitor consults this persisted path before the WebView (and therefore
    // the JavaScript OTA guard) exists. Reset it first so XCTest always starts
    // from the web bundle embedded by the current physical-device build.
    KeyValueStore.standard["serverBasePath"] = nil as String?

    guard let libraryDirectory = FileManager.default.urls(
        for: .libraryDirectory,
        in: .userDomainMask
    ).first else {
        return
    }
    let downloadedBundlesDirectory = libraryDirectory
        .appendingPathComponent("NoCloud", isDirectory: true)
        .appendingPathComponent("ionic_built_snapshots", isDirectory: true)
    try? FileManager.default.removeItem(at: downloadedBundlesDirectory)
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    // With scenes the window is SceneDelegate's; this one stays empty for
    // code that still asks the app delegate for it.
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        resetNativeOtaForUiTestingIfNeeded()
        if nativeUiTestSessionIsActive() {
            // Keep an already-unlocked physical device awake while XCTest is
            // driving it. This cannot and must not bypass the device passcode.
            application.isIdleTimerDisabled = true
        }
        application.applicationSupportsShakeToEdit = false
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

}

/// Answers a page's dialog exactly once. The page waits until it hears back, and WebKit stops
/// the app if it never does, so a dialog that goes away without a choice (UIKit wouldn't show
/// it, or other code closed it) answers as a closed one: confirm false, prompt null.
private final class PageDialogReply<Answer> {
    private var reply: ((Answer) -> Void)?
    private let unanswered: Answer

    init(unanswered: Answer, _ reply: @escaping (Answer) -> Void) {
        self.unanswered = unanswered
        self.reply = reply
    }

    func send(_ answer: Answer) {
        reply?(answer)
        reply = nil
    }

    deinit {
        reply?(unanswered)
    }
}

class InstafyBridgeViewController: CAPBridgeViewController, WKScriptMessageHandler, WKUIDelegate {
    private var audioEngine: AVAudioEngine?
    private var navigationExpiry: Timer?
    private var holdsIdleTimer = false
    private var voiceBridgeInstalled = false
    private var audioSessionBridgeInstalled = false
    private var audioSessionObserversInstalled = false
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var voiceStopRequested = false
    private var voiceStartInFlight = false
    private var voiceStartBlockedUntil = Date.distantPast
    private var voiceAuthorizationRequestId = 0
    private var deferredVoiceCleanupWorkItem: DispatchWorkItem?
    private var audioSessionInterrupted = false
    private var audioSessionInterruptionReason: String?
    private var lastAudioRouteChangeReason: String?
    private var microphonePermissionOverride: String?

    override var canBecomeFirstResponder: Bool {
        true
    }

    // Keep the web view at the window origin. Otherwise the status bar plugin
    // moves the old portrait header under the clock before WebKit can reflow it.
    // Studio already reserves the safe area in CSS.
    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        var statusBar = descriptor.pluginConfigurations["StatusBar"] as? [String: Any] ?? [:]
        statusBar["overlaysWebView"] = true
        descriptor.pluginConfigurations["StatusBar"] = statusBar
        return descriptor
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        addUiTestScripts()
        if traitCollection.userInterfaceIdiom == .phone {
            webView?.configuration.userContentController.addUserScript(WKUserScript(
                source: """
                document.documentElement.toggleAttribute('data-iphone-keyboard',
                    (sessionStorage.iphoneKeyboard ?? '\(GCKeyboard.coalesced == nil)') === 'true');
                """,
                injectionTime: .atDocumentEnd, forMainFrameOnly: true
            ))
            for name in [Notification.Name.GCKeyboardDidConnect, .GCKeyboardDidDisconnect] {
                NotificationCenter.default.addObserver(self, selector: #selector(updateKeyboardMode), name: name, object: nil)
            }
        }
    }

    // Remember hot-plug changes across page reloads, only for this web view.
    @objc private func updateKeyboardMode() {
        webView?.evaluateJavaScript("""
            sessionStorage.iphoneKeyboard = document.documentElement.toggleAttribute(
                'data-iphone-keyboard', \(GCKeyboard.coalesced == nil));
            """)
    }

    // Scripts the UI tests ask for. They go in here, before the first page loads: Capacitor
    // replaces the script list of the configuration that webViewConfiguration(for:) returns,
    // so a script added there never reached the page.
    private func addUiTestScripts() {
        guard let scripts = webView?.configuration.userContentController else {
            return
        }
        if nativeOtaDisabledForUiTesting() {
            scripts.addUserScript(WKUserScript(
                source: "window.\(nativeOtaUiTestJavascriptFlag) = true;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        }
        #if DEBUG
        if ProcessInfo.processInfo.environment[pageDialogsUiTestEnvironmentKey] == "1" {
            scripts.addUserScript(WKUserScript(
                source: pageDialogsUiTestScript,
                injectionTime: .atDocumentEnd,
                forMainFrameOnly: true
            ))
        }
        #endif
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardWillHide(_:)),
                                               name: UIResponder.keyboardWillHideNotification, object: nil)
        bridge?.registerPluginInstance(InstafyARPlugin())
        bridge?.registerPluginInstance(InstafyCameraExtensionPlugin())
        bridge?.registerPluginInstance(InstafyLanDiscoveryBridgePlugin())
        bridge?.registerPluginInstance(InstafySpeechHttpBridgePlugin())
        bridge?.registerPluginInstance(InstafyFramePolicyPlugin())
        bridge?.webView?.uiDelegate = self
        UIApplication.shared.applicationSupportsShakeToEdit = false
        bridge?.webView?.configuration.userContentController.add(self, name: navigationScreenBridgeName)
        installVoiceInputBridgeIfNeeded()
        installAudioSessionBridgeIfNeeded()
        startAudioSessionMonitoringIfNeeded()
        publishAudioSessionSnapshot(reason: "view_did_load")
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        if traitCollection.userInterfaceIdiom == .phone, let webView {
            let expanded = InstafyKeyboardRotation.expandedFrame(webView.frame, turningTo: size)
            let peak = expanded.map { InstafyKeyboardRotation.outgoingTransform(height: $0.height) }
                ?? InstafyKeyboardRotation.returningTransform(webView.frame, turningTo: size)
            if coordinator.isAnimated, let peak {
                // On return the scroll view narrows before WebKit reflows. Fit its
                // contents inside the shrinking clip, keeping the view itself in place.
                let returning = expanded == nil
                let layer = returning ? webView.scrollView.layer : webView.layer
                let fit = CAKeyframeAnimation(keyPath: returning ? "sublayerTransform" : "transform")
                let rest = NSValue(caTransform3D: CATransform3DIdentity)
                fit.values = [rest, NSValue(caTransform3D: CATransform3DMakeAffineTransform(peak)), rest]
                // Follow the accelerating keyboard until WebKit paints the wider chat.
                // Peak at 140 ms, then ease out through the first landscape layouts.
                fit.keyTimes = [0, 0.56, 1]
                fit.timingFunctions = [CAMediaTimingFunction(name: .easeIn), CAMediaTimingFunction(name: .easeInEaseOut)]
                fit.duration = 0.25
                fit.isAdditive = true
                layer.add(fit, forKey: "keyboardRotation")
            }
            if let expanded { webView.frame = expanded }
        }
        super.viewWillTransition(to: size, with: coordinator)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        becomeFirstResponder()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        updateNavigationScreen()
        becomeFirstResponder()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        releaseNavigationScreen()
        resignFirstResponder()
        stopVoiceInputRecognition(clearTranscript: false)
        publishAudioSessionSnapshot(reason: "view_did_disappear")
    }

    deinit {
        navigationExpiry?.invalidate()
        bridge?.webView?.configuration.userContentController.removeScriptMessageHandler(forName: navigationScreenBridgeName)
        if voiceBridgeInstalled {
            bridge?.webView?.configuration.userContentController.removeScriptMessageHandler(forName: nativeVoiceInputBridgeName)
        }
        if audioSessionBridgeInstalled {
            bridge?.webView?.configuration.userContentController.removeScriptMessageHandler(forName: nativeAudioSessionBridgeName)
        }
        stopAudioSessionMonitoring()
    }

    @objc private func keyboardWillHide(_ note: Notification) {
        // Capacitor copied the page background to the window on show. Match it
        // while WebKit repaints the area newly exposed by the shrinking keyboard.
        if let backdrop = webView?.window?.backgroundColor {
            webView?.backgroundColor = backdrop
            webView?.scrollView.backgroundColor = backdrop
        }

        // On a turn UIKit reports the incoming keyboard height in the old portrait
        // coordinates. Capacitor's next show event arrives after the animation.
        guard traitCollection.userInterfaceIdiom == .phone, let size = view.window?.bounds.size,
              let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
              size.width > size.height, frame.width == size.height, frame.height > 0, frame.height < size.height else { return }
        let keyboardOnLeft = view.window?.windowScene?.interfaceOrientation == .landscapeLeft
        bridge?.triggerWindowJSEvent(
            eventName: "instafyKeyboardRotation",
            data: "{ \"width\": \(Int(size.width)), \"height\": \(Int(size.height - frame.height)), \"keyboardOnLeft\": \(keyboardOnLeft) }"
        )
    }

    // Studio listens for DeviceMotion samples only when reporting is enabled.
    // Forward UIKit's discrete shake without running another sensor subscription.
    override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
        super.motionEnded(motion, with: event)
        guard motion == .motionShake else {
            return
        }
        dispatchShakeEvent(source: "uikit")
    }

    private func dispatchShakeEvent(source: String) {
        print("Instafy shake bridge: dispatching native shake (\(source))")
        publishShakeBridgeLog("Instafy shake bridge: dispatching native shake (\(source))")
        bridge?.triggerWindowJSEvent(
            eventName: nativeShakeEventName,
            data: "{ \"source\": \"\(source)\" }"
        )
        let js = "window.dispatchEvent(new CustomEvent('\(nativeShakeEventName)', { detail: { source: '\(source)' } }));"
        bridge?.webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func installVoiceInputBridgeIfNeeded() {
        guard !voiceBridgeInstalled, let userContentController = bridge?.webView?.configuration.userContentController else {
            return
        }
        userContentController.add(self, name: nativeVoiceInputBridgeName)
        voiceBridgeInstalled = true
    }

    private func installAudioSessionBridgeIfNeeded() {
        guard !audioSessionBridgeInstalled, let userContentController = bridge?.webView?.configuration.userContentController else {
            return
        }
        userContentController.add(self, name: nativeAudioSessionBridgeName)
        audioSessionBridgeInstalled = true
    }

    private func startAudioSessionMonitoringIfNeeded() {
        guard !audioSessionObserversInstalled else {
            return
        }
        audioSessionObserversInstalled = true
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(handleAudioSessionRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleAudioSessionInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleApplicationStateNotification(_:)),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleApplicationStateNotification(_:)),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleApplicationStateNotification(_:)),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        center.addObserver(
            self,
            selector: #selector(handleApplicationStateNotification(_:)),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
    }

    private func stopAudioSessionMonitoring() {
        guard audioSessionObserversInstalled else {
            return
        }
        NotificationCenter.default.removeObserver(self, name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: UIApplication.willEnterForegroundNotification, object: nil)
        audioSessionObserversInstalled = false
    }

    /// The addresses the app serves Studio from: its bundled page, and a development build's server.
    private var appURLs: [URL] {
        guard let config = bridge?.config else {
            return []
        }
        return [config.localURL, config.serverURL]
    }

    /// The app's own page: the main frame of the app's web view at one of its addresses
    /// (InstafyOwnPage). A page in a frame, such as a site preview, never is.
    private func isOwnPage(_ frame: WKFrameInfo, of webView: WKWebView?) -> Bool {
        guard let appWebView = bridge?.webView, webView === appWebView else {
            return false
        }
        let origin = frame.securityOrigin
        return InstafyOwnPage.isOwnPage(
            isMainFrame: frame.isMainFrame,
            scheme: origin.protocol,
            host: origin.host,
            port: origin.port,
            appURLs: appURLs
        )
    }

    // A preview never controls the idle timer directly. Only the app's own
    // page can renew it. Lost web processes stop renewing automatically.
    private func receiveNavigationScreen(_ message: WKScriptMessage) {
        guard let command = message.body as? String else { return }
        switch command {
        case "release":
            navigationExpiry?.invalidate()
            navigationExpiry = nil
            releaseNavigationScreen()
        case "hold":
            navigationExpiry?.invalidate()
            navigationExpiry = Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { [weak self] _ in
                self?.releaseNavigationScreen()
            }
            updateNavigationScreen()
        default:
            break
        }
    }

    private func updateNavigationScreen() {
        let app = UIApplication.shared
        guard app.applicationState == .active, viewIfLoaded?.window != nil,
              let expiry = navigationExpiry, expiry.isValid, expiry.fireDate > Date() else {
            releaseNavigationScreen()
            return
        }
        // Never undo a pre-existing hold, including an XCTest session's.
        if !app.isIdleTimerDisabled {
            app.isIdleTimerDisabled = true
            holdsIdleTimer = true
        }
    }

    private func releaseNavigationScreen() {
        if holdsIdleTimer {
            UIApplication.shared.isIdleTimerDisabled = false
            holdsIdleTimer = false
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // Voice input, the audio session and the screen answer the app's own page only.
        guard isOwnPage(message.frameInfo, of: message.webView) else {
            return
        }
        if message.name == navigationScreenBridgeName {
            receiveNavigationScreen(message)
            return
        }
        if message.name == nativeAudioSessionBridgeName {
            let body = message.body as? [String: Any]
            let type = body?["type"] as? String ?? "refresh"
            let requestId = body?["requestId"] as? String

            switch type {
            case "requestMicrophonePermission":
                requestNativeMicrophonePermission(requestId: requestId)
            default:
                publishAudioSessionSnapshot(reason: "refresh", requestId: requestId)
            }
            return
        }
        guard message.name == nativeVoiceInputBridgeName else {
            return
        }
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
            return
        }

        switch type {
        case "start":
            startVoiceInputRecognition()
        case "stop":
            stopVoiceInputRecognition(clearTranscript: false)
        case "cancel":
            stopVoiceInputRecognition(clearTranscript: true)
        default:
            break
        }
    }

    private func requestNativeMicrophonePermission(requestId: String?) {
        requestRecordPermission { granted in
            DispatchQueue.main.async {
                self.microphonePermissionOverride = granted ? "granted" : "denied"
                self.publishAudioSessionSnapshot(
                    reason: "request_microphone_permission",
                    requestId: requestId
                )
                self.scheduleMicrophonePermissionFollowUpSnapshots()
            }
        }
    }

    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        // Camera and microphone for the app's own page only, never for a page in a frame.
        guard isOwnPage(frame, of: webView),
              InstafyOwnPage.isAppOrigin(scheme: origin.protocol, host: origin.host, port: origin.port, appURLs: appURLs) else {
            decisionHandler(.deny)
            return
        }

        let finish: (Bool) -> Void = { granted in
            DispatchQueue.main.async {
                if type == .microphone || type == .cameraAndMicrophone {
                    self.microphonePermissionOverride = granted ? "granted" : "denied"
                }
                self.publishAudioSessionSnapshot(reason: "webview_media_capture_permission")
                if type == .microphone || type == .cameraAndMicrophone {
                    self.scheduleMicrophonePermissionFollowUpSnapshots()
                }
                decisionHandler(granted ? .grant : .deny)
            }
        }

        switch type {
        case .microphone:
            requestRecordPermission(completion: finish)
        case .camera:
            requestCameraPermission(completion: finish)
        case .cameraAndMicrophone:
            requestCameraPermission { cameraGranted in
                guard cameraGranted else {
                    finish(false)
                    return
                }
                self.requestRecordPermission(completion: finish)
            }
        @unknown default:
            decisionHandler(.prompt)
        }
    }

    // The page's own dialogs. Being the web view's UI delegate took alert, confirm and prompt
    // from Capacitor's delegate, and a web view with no one to show them answers at once:
    // confirm() false, so every "Are you sure?" step in Studio did nothing. The app's own page
    // gets the system's alerts. A page in a frame, such as a site preview, gets the answer of a
    // dialog nobody saw, as before, so it can't pass for the app. (Capacitor's cookie bridge
    // also speaks through prompt(); it is off, see capacitor.config.ts.)

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard isOwnPage(frame, of: webView) else {
            completionHandler()
            return
        }
        let reply = PageDialogReply(unanswered: ()) { _ in completionHandler() }
        let dialog = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "OK", style: .default) { _ in reply.send(()) })
        presentPageDialog(dialog)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard isOwnPage(frame, of: webView) else {
            completionHandler(false)
            return
        }
        let reply = PageDialogReply(unanswered: false, completionHandler)
        let dialog = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply.send(false) })
        dialog.addAction(UIAlertAction(title: "OK", style: .default) { _ in reply.send(true) })
        presentPageDialog(dialog)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        guard isOwnPage(frame, of: webView) else {
            completionHandler(nil)
            return
        }
        let reply = PageDialogReply<String?>(unanswered: nil, completionHandler)
        let dialog = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        dialog.addTextField { field in
            field.text = defaultText
        }
        dialog.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply.send(nil) })
        dialog.addAction(UIAlertAction(title: "OK", style: .default) { [weak dialog] _ in
            reply.send(dialog?.textFields?.first?.text ?? "")
        })
        presentPageDialog(dialog)
    }

    /// Shows a page's dialog over whatever the app shows now. If UIKit won't show it (another
    /// screen is still on its way in or out), the dialog goes away unseen and its reply answers.
    private func presentPageDialog(_ dialog: UIAlertController) {
        var presenter: UIViewController = self
        while let presented = presenter.presentedViewController, !presented.isBeingDismissed {
            presenter = presented
        }
        presenter.present(dialog, animated: true)
    }

    private func startVoiceInputRecognition() {
        if voiceStartInFlight {
            return
        }
        if recognitionTask != nil || recognitionRequest != nil || audioEngine?.isRunning == true || deferredVoiceCleanupWorkItem != nil {
            setVoiceStartCooldown(0.9)
            publishVoiceInputError("Voice input is resetting. Try again in a moment.")
            return
        }
        if Date() < voiceStartBlockedUntil {
            publishVoiceInputError("Voice input is resetting. Try again in a moment.")
            return
        }
        voiceStartInFlight = true
        voiceAuthorizationRequestId += 1
        let authorizationRequestId = voiceAuthorizationRequestId
        voiceStopRequested = false
        requestVoiceInputAuthorization { [weak self] granted, errorMessage in
            guard let self else {
                return
            }
            let handleAuthorizationResult = {
                guard authorizationRequestId == self.voiceAuthorizationRequestId else {
                    self.voiceStartInFlight = false
                    return
                }
                if self.voiceStopRequested {
                    self.voiceStartInFlight = false
                    self.finishVoiceInputRecognition(
                        clearTranscript: false,
                        cancelTask: true,
                        publishStoppedState: false
                    )
                    return
                }
                guard granted else {
                    self.voiceStartInFlight = false
                    self.publishVoiceInputError(errorMessage ?? "Voice input permission was denied.")
                    return
                }
                self.beginVoiceInputRecognition()
            }

            if Thread.isMainThread {
                handleAuthorizationResult()
            } else {
                DispatchQueue.main.async(execute: handleAuthorizationResult)
            }
        }
    }

    private func requestVoiceInputAuthorization(completion: @escaping (Bool, String?) -> Void) {
        SFSpeechRecognizer.requestAuthorization { speechStatus in
            guard speechStatus == .authorized else {
                let message: String
                switch speechStatus {
                case .authorized:
                    message = "Speech recognition permission was not granted."
                case .denied:
                    message = "Speech recognition permission was denied."
                case .restricted:
                    message = "Speech recognition is restricted on this device."
                case .notDetermined:
                    message = "Speech recognition permission was not granted."
                @unknown default:
                    message = "Speech recognition is unavailable right now."
                }
                completion(false, message)
                return
            }

            self.requestRecordPermission { granted in
                completion(granted, granted ? nil : "Microphone permission was denied.")
            }
        }
    }

    private func beginVoiceInputRecognition() {
        defer {
            voiceStartInFlight = false
        }
        stopVoiceInputRecognition(clearTranscript: true, publishStoppedState: false, applyCooldown: false)
        voiceStopRequested = false
        deferredVoiceCleanupWorkItem?.cancel()
        deferredVoiceCleanupWorkItem = nil

        let locale = Locale.autoupdatingCurrent
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer() else {
            publishVoiceInputError("Voice input is unavailable for the current language.")
            return
        }

        guard recognizer.isAvailable else {
            publishVoiceInputError("Voice input is temporarily unavailable.")
            return
        }

        speechRecognizer = recognizer

        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            recognitionRequest = request

            let engine = AVAudioEngine()
            audioEngine = engine
            let inputNode = engine.inputNode
            let recordingFormat = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak self] buffer, _ in
                self?.recognitionRequest?.append(buffer)
            }

            engine.prepare()
            try engine.start()
            publishAudioSessionSnapshot(reason: "voice_input_started")
            publishVoiceInputState(listening: true)

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                guard let self else {
                    return
                }

                if let result {
                    let transcript = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    let stillListening = !result.isFinal && !self.voiceStopRequested
                    self.publishVoiceInputTranscript(transcript, listening: stillListening)
                    if result.isFinal || self.voiceStopRequested {
                        self.finishVoiceInputRecognition(clearTranscript: false, cancelTask: false)
                    }
                    return
                }

                if let error {
                    if self.voiceStopRequested {
                        self.finishVoiceInputRecognition(clearTranscript: false, cancelTask: false)
                        return
                    }
                    let nsError = error as NSError
                    self.setVoiceStartCooldown(self.voiceRestartCooldown(for: nsError))
                    self.publishVoiceInputError("Voice input failed: \(error.localizedDescription)")
                    self.finishVoiceInputRecognition(clearTranscript: false, cancelTask: true)
                }
            }
        } catch {
            publishVoiceInputError("Unable to start voice input: \(error.localizedDescription)")
            finishVoiceInputRecognition(clearTranscript: true, cancelTask: true)
        }
    }

    private func stopVoiceInputRecognition(
        clearTranscript: Bool,
        publishStoppedState: Bool = true,
        applyCooldown: Bool = true
    ) {
        voiceStopRequested = true
        voiceStartInFlight = false
        voiceAuthorizationRequestId += 1
        deferredVoiceCleanupWorkItem?.cancel()
        deferredVoiceCleanupWorkItem = nil
        if applyCooldown {
            setVoiceStartCooldown(clearTranscript ? 0.25 : 0.35)
        }
        if let audioEngine, audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
        if publishStoppedState {
            publishVoiceInputState(listening: false)
        }
        if clearTranscript {
            finishVoiceInputRecognition(clearTranscript: true, cancelTask: true, publishStoppedState: false)
            return
        }
        recognitionRequest?.endAudio()
        let cleanupWorkItem = DispatchWorkItem { [weak self] in
            self?.finishVoiceInputRecognition(clearTranscript: false, cancelTask: true, publishStoppedState: false)
        }
        deferredVoiceCleanupWorkItem = cleanupWorkItem
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: cleanupWorkItem)
        publishAudioSessionSnapshot(reason: "voice_input_stop_requested")
    }

    private func finishVoiceInputRecognition(
        clearTranscript: Bool,
        cancelTask: Bool,
        publishStoppedState: Bool = true
    ) {
        deferredVoiceCleanupWorkItem?.cancel()
        deferredVoiceCleanupWorkItem = nil

        if let audioEngine, audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
        recognitionRequest?.endAudio()
        if cancelTask {
            recognitionTask?.cancel()
        }
        recognitionTask = nil
        recognitionRequest = nil
        speechRecognizer = nil

        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            // Ignore audio session cleanup failures.
        }
        publishAudioSessionSnapshot(reason: "voice_input_finished")

        if publishStoppedState {
            publishVoiceInputState(listening: false)
        }
        if clearTranscript {
            publishVoiceInputTranscript("", listening: false)
        }
        voiceStopRequested = false
    }

    private func setVoiceStartCooldown(_ duration: TimeInterval) {
        guard duration > 0 else {
            return
        }
        let blockedUntil = Date().addingTimeInterval(duration)
        if blockedUntil > voiceStartBlockedUntil {
            voiceStartBlockedUntil = blockedUntil
        }
    }

    private func voiceRestartCooldown(for error: NSError) -> TimeInterval {
        if error.domain == "kAFAssistantErrorDomain" {
            switch error.code {
            case 1107:
                return 2.5
            case 1100:
                return 1.2
            case 1110:
                return 0.35
            default:
                break
            }
        }
        return 0.5
    }

    private func publishVoiceInputState(listening: Bool) {
        publishVoiceInputEvent([
            "type": "state",
            "listening": listening,
        ])
    }

    private func publishVoiceInputTranscript(_ transcript: String, listening: Bool) {
        publishVoiceInputEvent([
            "type": "transcript",
            "transcript": transcript,
            "listening": listening,
        ])
    }

    private func publishVoiceInputError(_ message: String) {
        publishVoiceInputEvent([
            "type": "error",
            "message": message,
        ])
    }

    private func publishVoiceInputEvent(_ payload: [String: Any]) {
        publishBridgeEvent(eventName: nativeVoiceInputEventName, payload: payload)
    }

    @objc private func handleAudioSessionRouteChange(_ notification: Notification) {
        if let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt {
            lastAudioRouteChangeReason = describeAudioSessionRouteChangeReason(rawReason)
        } else {
            lastAudioRouteChangeReason = "route changed"
        }
        publishAudioSessionSnapshot(reason: "route_change")
    }

    @objc private func handleAudioSessionInterruption(_ notification: Notification) {
        guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let interruptionType = AVAudioSession.InterruptionType(rawValue: rawType) else {
            audioSessionInterrupted = true
            audioSessionInterruptionReason = "audio interruption"
            publishAudioSessionSnapshot(reason: "interruption")
            return
        }

        switch interruptionType {
        case .began:
            audioSessionInterrupted = true
            audioSessionInterruptionReason = "system interruption began"
        case .ended:
            audioSessionInterrupted = false
            if let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt,
               AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume) {
                audioSessionInterruptionReason = "interruption ended and may resume"
            } else {
                audioSessionInterruptionReason = nil
            }
        @unknown default:
            audioSessionInterrupted = true
            audioSessionInterruptionReason = "audio interruption"
        }

        publishAudioSessionSnapshot(reason: "interruption")
    }

    @objc private func handleApplicationStateNotification(_ notification: Notification) {
        if notification.name == UIApplication.didBecomeActiveNotification {
            updateNavigationScreen()
        } else {
            releaseNavigationScreen()
        }
        publishAudioSessionSnapshot(reason: "app_state")
    }

    private func publishAudioSessionSnapshot(reason: String, requestId: String? = nil) {
        var payload: [String: Any] = [
            "type": "status",
            "snapshot": createAudioSessionSnapshot(reason: reason),
        ]
        if let requestId {
            payload["requestId"] = requestId
        }
        publishAudioSessionEvent(payload)
    }

    private func publishAudioSessionEvent(_ payload: [String: Any]) {
        publishBridgeEvent(eventName: nativeAudioSessionEventName, payload: payload)
    }

    private func requestRecordPermission(completion: @escaping (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission(completionHandler: completion)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission(completion)
        }
    }

    private func requestCameraPermission(completion: @escaping (Bool) -> Void) {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            completion(true)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video, completionHandler: completion)
        case .denied, .restricted:
            completion(false)
        @unknown default:
            completion(false)
        }
    }

    private func scheduleMicrophonePermissionFollowUpSnapshots() {
        let delays: [TimeInterval] = [0.35, 1.0, 2.0]
        for delay in delays {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.publishAudioSessionSnapshot(reason: "microphone_permission_follow_up")
            }
        }
    }

    private func currentRecordPermissionDescription() -> String {
        let resolvedPermission = resolveCurrentRecordPermissionDescription()
        if resolvedPermission == "granted" || resolvedPermission == "denied" {
            microphonePermissionOverride = nil
            return resolvedPermission
        }
        return microphonePermissionOverride ?? resolvedPermission
    }

    private func resolveCurrentRecordPermissionDescription() -> String {
        let legacyPermission = describeLegacyRecordPermission(AVAudioSession.sharedInstance().recordPermission)
        if #available(iOS 17.0, *) {
            let applicationPermission = describeRecordPermission(AVAudioApplication.shared.recordPermission)
            if applicationPermission == "granted" || legacyPermission == "granted" {
                return "granted"
            }
            if applicationPermission == "denied" || legacyPermission == "denied" {
                return "denied"
            }
            if applicationPermission == "prompt" || legacyPermission == "prompt" {
                return "prompt"
            }
            return applicationPermission == "unknown" ? legacyPermission : applicationPermission
        }
        return legacyPermission
    }

    private func createAudioSessionSnapshot(reason: String) -> [String: Any] {
        let audioSession = AVAudioSession.sharedInstance()
        let route = audioSession.currentRoute
        let outputLabels = route.outputs.map(\.portName)
        let inputLabels = route.inputs.map(\.portName)
        let bluetoothLikeOutputLabels = route.outputs
            .filter { output in
                isBluetoothLikePort(output.portType) || isBluetoothLikeLabel(output.portName)
            }
            .map(\.portName)

        return [
            "platform": "ios",
            "appState": describeApplicationState(UIApplication.shared.applicationState),
            "microphonePermission": currentRecordPermissionDescription(),
            "audioSessionActive": (audioEngine?.isRunning == true) || recognitionTask != nil || recognitionRequest != nil,
            "voiceCaptureActive": audioEngine?.isRunning == true,
            "interrupted": audioSessionInterrupted,
            "interruptionReason": audioSessionInterruptionReason ?? NSNull(),
            "routeChangeReason": lastAudioRouteChangeReason ?? NSNull(),
            "inputLabels": inputLabels,
            "outputLabels": outputLabels,
            "preferredOutputLabel": outputLabels.first ?? NSNull(),
            "bluetoothLikeOutputLabels": bluetoothLikeOutputLabels,
            "routeKind": describeAudioRouteKind(for: route.outputs),
            "reason": reason,
            "updatedAt": ISO8601DateFormatter().string(from: Date()),
        ]
    }

    private func describeApplicationState(_ state: UIApplication.State) -> String {
        switch state {
        case .active:
            return "active"
        case .inactive:
            return "inactive"
        case .background:
            return "background"
        @unknown default:
            return "unknown"
        }
    }

    @available(iOS 17.0, *)
    private func describeRecordPermission(_ permission: AVAudioApplication.recordPermission) -> String {
        switch permission {
        case .granted:
            return "granted"
        case .undetermined:
            return "prompt"
        case .denied:
            return "denied"
        @unknown default:
            return "unknown"
        }
    }

    private func describeLegacyRecordPermission(_ permission: AVAudioSession.RecordPermission) -> String {
        switch permission {
        case .granted:
            return "granted"
        case .undetermined:
            return "prompt"
        case .denied:
            return "denied"
        @unknown default:
            return "unknown"
        }
    }

    private func describeAudioRouteKind(for outputs: [AVAudioSessionPortDescription]) -> String {
        if outputs.contains(where: { isBluetoothLikePort($0.portType) }) {
            return "bluetooth"
        }
        if outputs.contains(where: { $0.portType == .builtInSpeaker }) {
            return "speaker"
        }
        if outputs.contains(where: { $0.portType == .builtInReceiver }) {
            return "receiver"
        }
        if outputs.isEmpty {
            return "unknown"
        }
        return "wired_or_builtin"
    }

    private func isBluetoothLikePort(_ portType: AVAudioSession.Port) -> Bool {
        switch portType {
        case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE:
            return true
        default:
            return false
        }
    }

    private func isBluetoothLikeLabel(_ label: String) -> Bool {
        let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized.contains("airpods")
            || normalized.contains("beats")
            || normalized.contains("bluetooth")
            || normalized.contains("headset")
            || normalized.contains("headphone")
            || normalized.contains("earbud")
            || normalized.contains("hands-free")
            || normalized.contains("pods")
    }

    private func describeAudioSessionRouteChangeReason(_ rawValue: UInt) -> String {
        guard let reason = AVAudioSession.RouteChangeReason(rawValue: rawValue) else {
            return "route changed"
        }
        switch reason {
        case .newDeviceAvailable:
            return "new device available"
        case .oldDeviceUnavailable:
            return "device disconnected"
        case .categoryChange:
            return "audio category changed"
        case .override:
            return "route override"
        case .wakeFromSleep:
            return "woke from sleep"
        case .noSuitableRouteForCategory:
            return "no suitable route"
        case .routeConfigurationChange:
            return "route configuration changed"
        case .unknown:
            return "route changed"
        @unknown default:
            return "route changed"
        }
    }

    private func publishBridgeEvent(eventName: String, payload: [String: Any]) {
        let sendEvent = { [weak self] in
            guard let webView = self?.bridge?.webView else {
                return
            }
            guard
                let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
                let encoded = String(data: data, encoding: .utf8)
            else {
                return
            }

            let js = "window.dispatchEvent(new CustomEvent('\(eventName)', { detail: \(encoded) }));"
            webView.evaluateJavaScript(js, completionHandler: nil)
        }

        if Thread.isMainThread {
            sendEvent()
        } else {
            DispatchQueue.main.async(execute: sendEvent)
        }
    }

    private func publishShakeBridgeLog(_ message: String, severity: String = "info") {
        let emitLog = { [weak self] in
            guard let webView = self?.bridge?.webView else {
                return
            }
            let payload: [String: String] = [
                "message": message,
                "severity": severity,
            ]
            guard
                let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
                let encoded = String(data: data, encoding: .utf8)
            else {
                return
            }

            let js = """
            (function() {
              const entry = \(encoded);
              const level = entry.severity === "error"
                ? "error"
                : (entry.severity === "warn" ? "warn" : "info");
              if (window.console && typeof window.console[level] === "function") {
                window.console[level](entry.message);
              }
            })();
            """
            webView.evaluateJavaScript(js, completionHandler: nil)
        }

        if Thread.isMainThread {
            emitLog()
        } else {
            DispatchQueue.main.async(execute: emitLog)
        }
    }
}
