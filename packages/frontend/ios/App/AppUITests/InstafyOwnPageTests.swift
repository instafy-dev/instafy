import XCTest

/// Which page may use the app's native side, and what a page in a frame may load or open
/// (App/InstafyOwnPage.swift).
final class InstafyOwnPageTests: XCTestCase {
    // A bundled app's local and server addresses are the same; a live-reload build serves from a computer.
    private let bundled = [URL(string: "capacitor://localhost")!, URL(string: "capacitor://localhost")!]
    private let liveReload = [URL(string: "capacitor://localhost")!, URL(string: "http://192.168.1.20:5173")!]

    func testTheAppsMainFrameIsItsOwnPage() {
        XCTAssertTrue(InstafyOwnPage.isOwnPage(isMainFrame: true, scheme: "capacitor", host: "localhost", port: 0, appURLs: bundled))
        XCTAssertTrue(InstafyOwnPage.isOwnPage(isMainFrame: true, scheme: "CAPACITOR", host: "LocalHost", port: 0, appURLs: bundled))
        XCTAssertTrue(InstafyOwnPage.isOwnPage(isMainFrame: true, scheme: "http", host: "192.168.1.20", port: 5173, appURLs: liveReload))
    }

    func testAFrameIsNeverTheOwnPageEvenAtTheAppsAddress() {
        XCTAssertFalse(InstafyOwnPage.isOwnPage(isMainFrame: false, scheme: "capacitor", host: "localhost", port: 0, appURLs: bundled))
    }

    func testAnotherOriginInTheMainFrameIsNotTheOwnPage() {
        for (scheme, host, port) in [
            ("http", "127.0.0.1", 5190),
            ("https", "p-site.preview.example", 0),
            ("capacitor", "other", 0),
            ("capacitor", "localhost", 8080),
            ("http", "localhost", 0),
            ("", "", 0),
        ] {
            XCTAssertFalse(
                InstafyOwnPage.isOwnPage(isMainFrame: true, scheme: scheme, host: host, port: port, appURLs: bundled),
                "\(scheme)://\(host):\(port)"
            )
        }
        XCTAssertFalse(InstafyOwnPage.isOwnPage(isMainFrame: true, scheme: "http", host: "192.168.1.20", port: 5174, appURLs: liveReload))
    }

    func testAWebPortOfZeroIsTheSchemesOwn() {
        let server = [URL(string: "https://studio.example")!]
        XCTAssertTrue(InstafyOwnPage.isAppOrigin(scheme: "https", host: "studio.example", port: 0, appURLs: server))
        XCTAssertTrue(InstafyOwnPage.isAppOrigin(scheme: "https", host: "studio.example", port: 443, appURLs: server))
        XCTAssertFalse(InstafyOwnPage.isAppOrigin(scheme: "https", host: "studio.example", port: 8443, appURLs: server))
    }

    func testAFrameMayNotLoadTheAppsAddresses() {
        for address in [
            "capacitor://localhost/",
            "capacitor://localhost/index.html",
            "capacitor://localhost/_capacitor_file_/var/mobile/a.html",
            "capacitor://other/index.html",
            "CAPACITOR://localhost/",
        ] {
            XCTAssertFalse(InstafyOwnPage.mayLoadInFrame(URL(string: address)!, appURLs: bundled), address)
        }
        XCTAssertFalse(InstafyOwnPage.mayLoadInFrame(URL(string: "http://192.168.1.20:5173/")!, appURLs: liveReload))
    }

    func testAFrameMayLoadEverythingElse() {
        for address in [
            "http://127.0.0.1:5190/frame.html",
            "https://p-site.preview.example/",
            "http://192.168.1.20:5174/",
            "about:blank",
            "about:srcdoc",
            "data:text/html,hello",
        ] {
            XCTAssertTrue(InstafyOwnPage.mayLoadInFrame(URL(string: address)!, appURLs: liveReload), address)
        }
    }

    private func cancels(_ address: String, target: Bool?, source: Bool?) -> Bool {
        InstafyOwnPage.cancelsLoad(URL(string: address)!, targetIsMainFrame: target, sourceIsMainFrame: source, appURLs: bundled)
    }

    func testALoadInsideAFrameNeverReachesTheAppsAddresses() {
        XCTAssertTrue(cancels("capacitor://localhost/index.html", target: false, source: false))
        XCTAssertTrue(cancels("capacitor://localhost/index.html", target: false, source: true))
        XCTAssertFalse(cancels("https://p-site.preview.example/", target: false, source: false))
        XCTAssertFalse(cancels("about:srcdoc", target: false, source: true))
    }

    func testANewWindowFromAFrameReachesOnlyWhatAFrameMayOpen() {
        XCTAssertTrue(cancels("instafy://auth", target: nil, source: false))
        XCTAssertTrue(cancels("itms-apps://apps.apple.com/", target: nil, source: false))
        XCTAssertFalse(cancels("https://example.com/", target: nil, source: false))
        XCTAssertFalse(cancels("mailto:a@example.com", target: nil, source: false))
        XCTAssertTrue(cancels("instafy://auth", target: nil, source: nil))
        XCTAssertFalse(cancels("instafy://auth", target: nil, source: true))
    }

    func testAFrameMovesTheTopPageOnlyToWhatAFrameMayOpen() {
        XCTAssertTrue(cancels("capacitor://localhost/cli-login", target: true, source: false))
        XCTAssertTrue(cancels("instafy://auth", target: true, source: false))
        XCTAssertFalse(cancels("https://example.com/", target: true, source: false))
        XCTAssertFalse(cancels("capacitor://localhost/", target: true, source: true))
        XCTAssertFalse(cancels("capacitor://localhost/", target: true, source: nil))
    }

    func testAFrameOpensOnlyWebPagesMailCallsAndMessages() {
        for address in ["https://example.com/", "http://example.com/", "mailto:a@example.com", "tel:+15550100", "sms:+15550100", "HTTPS://example.com/"] {
            XCTAssertTrue(InstafyOwnPage.mayOpenFromFrame(URL(string: address)!), address)
        }
        for address in ["instafy://auth", "capacitor://localhost/", "itms-apps://apps.apple.com/", "maps://", "about:blank", "data:text/html,hello", "javascript:alert(1)"] {
            XCTAssertFalse(InstafyOwnPage.mayOpenFromFrame(URL(string: address)!), address)
        }
    }
}
