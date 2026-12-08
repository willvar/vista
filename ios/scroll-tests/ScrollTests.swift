import CoreGraphics
import XCTest

final class ScrollTests: XCTestCase {
    func testOriginalDownloadCanBeRetriedAfterCancellingFiles() {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "io.github.willvar.vista")
        app.launchEnvironment["VISTA_IOS_DOWNLOAD_TEST"] = "1"
        app.launch()
        let download = app.webViews.firstMatch.links["Download original file"]
        XCTAssertTrue(download.waitForExistence(timeout: 25), "Original file preview did not open")
        XCTAssertFalse(app.staticTexts["Starting Vista…"].exists, "Startup cover is still visible")
        XCTAssertTrue(download.isHittable, "Original download control cannot be tapped")
        download.tap()
        let picker = app.descendants(matching: .any)
            .matching(identifier: "Browse View (Picker)").firstMatch
        guard picker.waitForExistence(timeout: 20) else {
            XCTFail("Original download did not open the system file picker: \(app.debugDescription.prefix(5000))")
            return
        }
        // Files may expose its Cancel control as an Other element, not a Button.
        let cancel = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", "Cancel")).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 8), "Files picker has no Cancel control")
        // The remote picker doesn't implement the AX scroll that element.tap() requests.
        // Tap the visible control's measured center, not a device-specific coordinate.
        func tapCenter(_ element: XCUIElement) {
            let frame = element.frame
            let bounds = app.frame
            let center = CGPoint(x: frame.midX, y: frame.midY)
            XCTAssertTrue(!frame.isEmpty && bounds.contains(center), "Control is not on screen: \(element.label)")
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: center.x - bounds.minX, dy: center.y - bounds.minY)).tap()
        }
        func waitUntilDismissed(_ element: XCUIElement, _ message: String) {
            let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element)
            XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 25), .completed, message)
        }
        tapCenter(cancel)
        waitUntilDismissed(picker, "Files picker did not dismiss")

        // Retrying the original control tests both the WebView handoff and native cleanup.
        let retry = app.webViews.firstMatch.links["Download original file"]
        XCTAssertTrue(retry.waitForExistence(timeout: 15), "The original preview did not return")
        retry.tap()
        XCTAssertTrue(picker.waitForExistence(timeout: 30), "Vista could not reopen Files after cancellation")
    }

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
