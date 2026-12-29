import Foundation

/// The page that may use the app's native side, and what a page in a frame may load or open.
///
/// The app's own page is the web view's main frame at an address the app serves Studio from: its
/// bundled page (`capacitor://localhost`), or a development build's server. A page that Studio shows
/// in a frame, such as a site preview, never is one, and no frame shows one of the app's addresses
/// (docs/Capacitor.md, "The app's own page").
///
/// Plain values in and out, without WebKit, so that the UI test bundle can test it.
enum InstafyOwnPage {
    /// Whether a frame is the app's own page: the main frame, at one of the app's addresses.
    static func isOwnPage(isMainFrame: Bool, scheme: String, host: String, port: Int, appURLs: [URL]) -> Bool {
        isMainFrame && isAppOrigin(scheme: scheme, host: host, port: port, appURLs: appURLs)
    }

    /// Whether an origin is one of the app's addresses: the same scheme, host and port, where a
    /// port of 0 or none is the scheme's own.
    static func isAppOrigin(scheme: String, host: String, port: Int, appURLs: [URL]) -> Bool {
        guard !host.isEmpty else {
            return false
        }
        return appURLs.contains { appURL in
            sameScheme(appURL.scheme, scheme)
                && appURL.host?.lowercased() == host.lowercased()
                && effectivePort(appURL.port, scheme: appURL.scheme) == effectivePort(port, scheme: scheme)
        }
    }

    /// Whether a frame may load an address: never one of the app's. The app's own scheme serves the
    /// app's files whatever the host says, so every address with it counts. A web address counts
    /// when it is the app's server.
    static func mayLoadInFrame(_ url: URL, appURLs: [URL]) -> Bool {
        guard let scheme = url.scheme else {
            return true
        }
        return !appURLs.contains { appURL in
            guard sameScheme(appURL.scheme, scheme) else {
                return false
            }
            guard isWebScheme(scheme) else {
                return true
            }
            return isAppOrigin(scheme: scheme, host: url.host ?? "", port: url.port ?? 0, appURLs: [appURL])
        }
    }

    /// Whether a frame may hand an address to the system, which opens it outside the app: web, mail,
    /// phone and message addresses, as a browser would, and no other scheme (another app's links, or
    /// this app's own).
    static func mayOpenFromFrame(_ url: URL) -> Bool {
        ["http", "https", "mailto", "tel", "sms"].contains(url.scheme?.lowercased() ?? "")
    }

    /// Whether the app cancels a load (InstafyFramePolicyPlugin); false leaves it to Capacitor.
    /// `targetIsMainFrame` is nil for a new window, and `sourceIsMainFrame` nil when WebKit names no
    /// source frame. A frame loads none of the app's addresses; a new window or a move of the top page
    /// that a frame starts reaches only what a frame may open, and never one of the app's addresses.
    static func cancelsLoad(_ url: URL, targetIsMainFrame: Bool?, sourceIsMainFrame: Bool?, appURLs: [URL]) -> Bool {
        switch targetIsMainFrame {
        case false?:
            return !mayLoadInFrame(url, appURLs: appURLs)
        case nil:
            // WebKit names the source of every new window; one without counts as a frame's.
            return sourceIsMainFrame != true && !mayOpenFromFrame(url)
        case true?:
            return sourceIsMainFrame == false && !(mayOpenFromFrame(url) && mayLoadInFrame(url, appURLs: appURLs))
        }
    }

    private static func sameScheme(_ appScheme: String?, _ scheme: String) -> Bool {
        appScheme?.lowercased() == scheme.lowercased()
    }

    private static func isWebScheme(_ scheme: String) -> Bool {
        ["http", "https"].contains(scheme.lowercased())
    }

    private static func effectivePort(_ port: Int?, scheme: String?) -> Int? {
        if let port, port != 0 {
            return port
        }
        return ["http": 80, "https": 443][scheme?.lowercased() ?? ""]
    }
}
