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
                                                   name: UIResponder.keyboardDidShowNotification, object: nil)
        }
        #endif
        // A link that started the app reaches the page once its view appears.
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    #if DEBUG && targetEnvironment(simulator)
    // XCTest waits for the app to idle after setting device.orientation. Return
    // inside Capacitor's 200 ms delay between keyboard display and web view resize.
    @objc private func returnToPortrait() {
        guard #available(iOS 16, *), let scene = window?.windowScene,
              scene.coordinateSpace.bounds.width > scene.coordinateSpace.bounds.height else { return }
        NotificationCenter.default.removeObserver(self, name: UIResponder.keyboardDidShowNotification, object: nil)
        DispatchQueue.main.async {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
        }
    }
    #endif

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
