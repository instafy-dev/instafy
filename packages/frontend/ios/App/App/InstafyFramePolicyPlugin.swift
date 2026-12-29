import Capacitor
import WebKit

/// What a page in a frame may load or open (InstafyOwnPage.cancelsLoad). Capacitor asks its plugins
/// first, before it loads an address or hands it to the system.
@objc(InstafyFramePolicyPlugin)
public class InstafyFramePolicyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "InstafyFramePolicyPlugin"
    public let jsName = "InstafyFramePolicy"
    public let pluginMethods: [CAPPluginMethod] = []

    // True cancels the load; nil leaves the decision to Capacitor.
    override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let url = navigationAction.request.url, let config = bridge?.config else {
            return nil
        }
        let cancels = InstafyOwnPage.cancelsLoad(
            url,
            targetIsMainFrame: navigationAction.targetFrame?.isMainFrame,
            sourceIsMainFrame: sourceFrame(of: navigationAction)?.isMainFrame,
            appURLs: [config.localURL, config.serverURL]
        )
        return cancels ? true : nil
    }

    // Declared non-optional, yet WebKit can leave it out; read it without trusting that.
    private func sourceFrame(of navigationAction: WKNavigationAction) -> WKFrameInfo? {
        navigationAction.value(forKey: "sourceFrame") as? WKFrameInfo
    }
}
