import UIKit
import Capacitor

// The app's one window. UIKit builds it from Main.storyboard, as the scene
// manifest in Info.plist says, and sends the links that open the app here
// instead of to the app delegate. Capacitor hands them on to the page.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["INSTAFY_IOS_CHAT_FIXTURE"] == "1" {
            NotificationCenter.default.addObserver(self, selector: #selector(returnToPortrait),
                                                   name: UIResponder.keyboardWillHideNotification, object: nil)
        }
        #endif
        // A link that started the app reaches the page once its view appears.
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    #if DEBUG && targetEnvironment(simulator)
    // Queue the return as the portrait keyboard leaves. Waiting for the
    // landscape keyboard to appear costs the entire forward animation and
    // can miss Capacitor's 200 ms resize window on a busy simulator.
    @objc private func returnToPortrait() {
        guard #available(iOS 16, *), let scene = window?.windowScene,
              scene.effectiveGeometry.interfaceOrientation == .landscapeRight else { return }
        scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
    }
    #endif

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
