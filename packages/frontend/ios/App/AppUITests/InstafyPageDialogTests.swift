import XCTest

/// The page's own dialogs on iPhone: the app's own page asks through the system's alert and hears
/// the answer, and a page in a frame gets no dialog (docs/Capacitor.md, "The app's own page").
/// Debug builds show test buttons on the app's page when INSTAFY_UI_TEST_PAGE_DIALOGS is 1.
final class InstafyPageDialogTests: XCTestCase {
    private let app = XCUIApplication()

    override func setUpWithError() throws {
        continueAfterFailure = false
        app.launchEnvironment["INSTAFY_UI_TEST_SESSION"] = "1"
        app.launchEnvironment["INSTAFY_UI_TEST_DISABLE_NATIVE_OTA"] = "1"
        app.launchEnvironment["INSTAFY_UI_TEST_PAGE_DIALOGS"] = "1"
        app.launch()
        XCTAssertTrue(
            button("Page confirm").waitForExistence(timeout: 60),
            "The test buttons never appeared on the app's page"
        )
    }

    func testTheAppsOwnPageAsksAndHearsTheAnswer() {
        button("Page confirm").tap()
        answer("Confirm from the page", with: "OK")
        expectResult("confirm true")

        button("Page confirm").tap()
        answer("Confirm from the page", with: "Cancel")
        expectResult("confirm false")

        button("Page alert").tap()
        answer("Alert from the page", with: "OK")
        expectResult("alert closed")

        button("Page prompt").tap()
        answer("Prompt from the page", with: "OK")
        expectResult("prompt typed text")

        button("Page prompt").tap()
        answer("Prompt from the page", with: "Cancel")
        expectResult("prompt null")
    }

    func testAPageInAFrameGetsNoDialog() {
        button("Frame confirm").tap()
        expectResult("frame confirm false")
        XCTAssertFalse(app.alerts.firstMatch.exists, "A page in a frame showed a dialog")
    }

    private func button(_ label: String) -> XCUIElement {
        app.webViews.buttons[label].firstMatch
    }

    private func answer(_ message: String, with choice: String, file: StaticString = #filePath, line: UInt = #line) {
        let dialog = app.alerts.firstMatch
        XCTAssertTrue(dialog.waitForExistence(timeout: 10), "No dialog said \(message)", file: file, line: line)
        XCTAssertTrue(dialog.staticTexts[message].exists, "The dialog doesn't say \(message)", file: file, line: line)
        dialog.buttons[choice].tap()
        XCTAssertTrue(dialog.waitForNonExistence(timeout: 10), "The dialog stayed after \(choice)", file: file, line: line)
    }

    private func expectResult(_ heard: String, file: StaticString = #filePath, line: UInt = #line) {
        let result = app.webViews.staticTexts["Dialog result: \(heard)"].firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 10), "The page didn't hear \(heard)", file: file, line: line)
    }
}
