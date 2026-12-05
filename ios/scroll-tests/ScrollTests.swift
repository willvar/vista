import CoreGraphics
import XCTest

final class ScrollTests: XCTestCase {
    func testNativeMomentumAndLatestJump() {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "io.github.willvar.vista")
        app.launchEnvironment["VISTA_IOS_SCROLL_TEST"] = "1"
        app.launch()
        let web = app.webViews.firstMatch
        XCTAssertTrue(web.waitForExistence(timeout: 20), "WKWebView did not open")

        func wait(_ label: String, timeout: TimeInterval = 8) {
            if !web.staticTexts[label].waitForExistence(timeout: timeout) {
                let visibleLabels = web.staticTexts.allElementsBoundByIndex.prefix(8).map(\.label)
                XCTFail("Missing stage: \(label). WebView labels: \(visibleLabels)")
            }
        }
        func tap(_ label: String) { web.buttons[label].tap() }
        func gesture(from start: CGFloat, to end: CGFloat) {
            let from = web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: start))
            let to = web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: end))
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
        }

        wait("Native fixture ready")
        tap("Read earlier")
        wait("History window ready")
        tap("Arm momentum")
        wait("Swipe to exercise momentum")
        gesture(from: 0.65, to: 0.29)
        wait("Momentum preserved reading")

        tap("Hold jump")
        wait("Jump waiting for tail body")
        gesture(from: 0.32, to: 0.64)
        wait("Touch took over held jump")
        tap("Release tail")
        wait("Released tail did not take over")

        tap("Jump to latest")
        wait("Reached actual end")
        tap("Grow tail")
        wait("Stayed at end after growth")
    }
}
