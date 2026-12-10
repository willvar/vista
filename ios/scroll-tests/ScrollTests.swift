import CoreGraphics
import ImageIO
import UIKit
import Vision
import XCTest

// notify_check retains posts made while XCTest is synchronously sending input.
// Discard its initial registration flag before the gesture; a pass requires a new post.
private final class PickerPost {
    private var token: Int32 = -1
    private var seen = false

    init(_ name: String) throws {
        let registered = name.withCString { notify_register_check($0, &token) }
        guard registered == 0 else { throw NSError(domain: "PickerPost.register", code: Int(registered)) }
        var initial: Int32 = 0
        let result = notify_check(token, &initial)
        guard result == 0 else { throw NSError(domain: "PickerPost.check", code: Int(result)) }
    }

    var posted: Bool {
        if !seen {
            var changed: Int32 = 0
            seen = notify_check(token, &changed) == 0 && changed != 0
        }
        return seen
    }

    deinit { if token >= 0 { notify_cancel(token) } }
}

final class ScrollTests: XCTestCase {
    @MainActor
    private func fixture(_ name: String, launchKey: String) -> XCUIApplication {
        let app = XCUIApplication(bundleIdentifier: "cn.willvar.vista")
        if let prepared = ProcessInfo.processInfo.environment["VISTA_UI_PRELAUNCHED"] {
            XCTAssertEqual(prepared, name, "Wrong simulator fixture selected")
            let state = app.state
            guard state == .runningForeground || state == .runningBackground || state == .runningBackgroundSuspended else {
                XCTFail("The prepared fixture is not running: \(name)"); return app
            }
            if state != .runningForeground { app.activate() }
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15), "The prepared fixture did not become foreground")
            print("VISTA_UI_ATTACHED \(name)")
        } else {
            // Interactive Xcode runs without smoke.sh still launch their own app.
            app.launchEnvironment[launchKey] = "1"
            app.launch()
        }
        return app
    }

    @MainActor
    func testOriginalDownloadCanBeRetriedAfterCancellingFiles() throws {
        continueAfterFailure = false
        let app = fixture("download", launchKey: "VISTA_IOS_DOWNLOAD_TEST")
        let download = app.webViews.firstMatch.links["Download original file"]
        XCTAssertTrue(download.waitForExistence(timeout: 25), "Original file preview did not open")
        XCTAssertFalse(app.staticTexts["Starting Vista…"].exists, "Startup cover is still visible")
        XCTAssertTrue(download.isHittable, "Original download control cannot be tapped")
        let pickerID = "Browse View (Picker)"
        let picker = app.descendants(matching: .any).matching(identifier: pickerID).firstMatch
        func openFiles(from link: XCUIElement, attempt: String) throws {
            // Each tap gets fresh registrations. UIKit can finish presenting
            // while tap() is still waiting for quiescence; preserve that post.
            let touched = try PickerPost("cn.willvar.vista.test.download-touch")
            let bridged = try PickerPost("cn.willvar.vista.test.download-bridge")
            let accepted = try PickerPost("cn.willvar.vista.test.download-accepted")
            let finished = try PickerPost("cn.willvar.vista.test.download-finished")
            let presented = try PickerPost("cn.willvar.vista.test.files-presented")
            let failed = try PickerPost("cn.willvar.vista.test.download-failed")
            link.tap()
            let terminal = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in presented.posted || failed.posted }, object: nil)
            // WebKit itself has a 30-second download timeout. Do not classify a
            // slow request as a missing presentation before it can finish.
            let result = XCTWaiter.wait(for: [terminal], timeout: 40)
            guard result == .completed, presented.posted, !failed.posted else {
                XCTFail("Files did not present on \(attempt): touched=\(touched.posted), bridged=\(bridged.posted), accepted=\(accepted.posted), finished=\(finished.posted), presented=\(presented.posted), failed=\(failed.posted), pickerExists=\(picker.exists)"); return
            }
            XCTAssertTrue(picker.waitForExistence(timeout: 20), "Files did not become visible on \(attempt)")
        }
        try openFiles(from: download, attempt: "first open")

        // Inspect only system controls on this disposable simulator. Navigation
        // inside Files is not a terminal picker outcome. Never retain a frame.
        var visible: [String: [CGRect]] = [:], lastImage: Data?
        var screenState = "not inspected"
        var mapsToApp = false, useSimulatorFrame = false
        let manager = FileManager.default
        let directory = manager.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("VistaFilesUITestFrames", isDirectory: true)
        var ownsDirectory = false, pending = 0, requestNumber = 0
        defer { if ownsDirectory { try? manager.removeItem(at: directory) } }
        func simulatorFrame() throws -> Data? {
#if targetEnvironment(simulator)
            if !ownsDirectory {
                guard !manager.fileExists(atPath: directory.path) else { return nil }
                try manager.createDirectory(at: directory, withIntermediateDirectories: false)
                ownsDirectory = true
            }
            if pending != 0 {
                let reply = directory.appendingPathComponent("\(pending).png")
                if manager.fileExists(atPath: reply.path) {
                    let data = try Data(contentsOf: reply)
                    try manager.removeItem(at: reply)
                    pending = 0
                    return data
                }
                let missing = directory.appendingPathComponent("\(pending).unavailable")
                guard manager.fileExists(atPath: missing.path) else { return nil }
                try manager.removeItem(at: missing)
                pending = 0
            }
            if requestNumber < 99 {
                requestNumber += 1
                try Data("\(requestNumber)\n".utf8).write(to: directory.appendingPathComponent("request"), options: .atomic)
                pending = requestNumber
            }
#endif
            return nil
        }
        func imageSize(_ data: Data) -> CGSize? {
            guard let src = CGImageSourceCreateWithData(data as CFData, nil),
                  let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any],
                  let w = props[kCGImagePropertyPixelWidth as String] as? NSNumber,
                  let h = props[kCGImagePropertyPixelHeight as String] as? NSNumber else { return nil }
            return CGSize(width: CGFloat(w.intValue), height: CGFloat(h.intValue))
        }
        func inspectScreen() throws {
            var data: Data?
            if !useSimulatorFrame {
                let screen = XCUIScreen.main.screenshot().pngRepresentation
                if let size = imageSize(screen), min(size.width, size.height) > 2 { data = screen }
                else { useSimulatorFrame = true }
            }
            if useSimulatorFrame { data = try simulatorFrame() }
            guard let data, let size = imageSize(data), min(size.width, size.height) > 2 else {
                mapsToApp = false
                screenState = "no usable frame; simulator requests=\(requestNumber)"
                return
            }
            let frame = app.frame
            mapsToApp = frame.width > 0 && frame.height > 0 && abs(frame.minX) < 1 && abs(frame.minY) < 1
                && abs(size.width / size.height - frame.width / frame.height) < 0.03
            guard data != lastImage else { return }
            lastImage = data; visible = [:]
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            request.recognitionLanguages = ["en-US"]
            do { try VNImageRequestHandler(data: data, options: [:]).perform([request]) }
            catch {
                // Vision can also reject a frame after decoding. Never treat an
                // unusable screen as a target or suppress a valid native action.
                screenState = "Vision code=\((error as NSError).code) pixels=\(Int(size.width))x\(Int(size.height))"
                mapsToApp = false; useSimulatorFrame = true
                return
            }
            let labels: Set<String> = ["cancel", "save", "done", "close", "browse", "recents", "search", "downloads", "on my iphone", "icloud drive", "locations", "save to files"]
            var found: [String: [CGRect]] = [:]
            for observation in request.results ?? [] {
                guard let text = observation.topCandidates(1).first, text.confidence >= 0.65 else { continue }
                let label = text.string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if labels.contains(label) { found[label, default: []].append(observation.boundingBox) }
            }
            visible = found
            screenState = "simulatorFrame=\(useSimulatorFrame) textRegions=\(request.results?.count ?? 0) screen=\(Int(size.width))x\(Int(size.height)) app=\(Int(frame.width))x\(Int(frame.height)) maps=\(mapsToApp) labels=\(found.keys.sorted())"
        }
        let buttons = picker.navigationBars.buttons
        let browserButtons = app.navigationBars.matching(identifier: "FullDocumentManagerViewControllerNavigationBar").buttons
        let save = app.buttons.matching(NSPredicate(format: "label ==[c] %@", "Save"))
        let cancelled = try PickerPost("cn.willvar.vista.test.files-cancelled")
        let picked = try PickerPost("cn.willvar.vista.test.files-picked")
        typealias Target = (element: XCUIElement?, point: CGVector?, role: String)

        func waitFor(_ seconds: TimeInterval, _ predicate: @escaping () -> Bool) -> Bool {
            let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in predicate() }, object: nil)
            return XCTWaiter.wait(for: [expectation], timeout: seconds) == .completed
        }
        func readVisible() {
            do { try inspectScreen() } catch {
                mapsToApp = false; screenState = "frame unavailable (code \((error as NSError).code))"
            }
        }
        func atLocations() -> Bool {
            guard picker.exists else { return false }
            // Save may be an icon: a missing OCR word alone isn't navigation.
            return mapsToApp && visible["browse"] != nil && visible["locations"] != nil
                && (visible["on my iphone"] != nil || visible["icloud drive"] != nil)
                && visible["save"] == nil
        }
        func control(_ query: XCUIElementQuery, _ role: String) -> Target? {
            guard query.count == 1 else { return nil }
            let item = query.firstMatch
            guard item.exists, item.isEnabled else { return nil }
            if item.isHittable { return (item, nil, role) }
            // A remote bar item can decline an AX scroll. Only accept a center
            // inside its named control, inside the app, and outside any Save button.
            guard let snap = try? item.snapshot() else { return nil }
            let box = snap.frame, bounds = app.frame, center = CGPoint(x: box.midX, y: box.midY)
            guard box.width > 1, box.height > 1, bounds.contains(box) else { return nil }
            for confirm in save.allElementsBoundByAccessibilityElement {
                guard let other = try? confirm.snapshot(), !other.frame.contains(center) else { return nil }
            }
            return (nil, CGVector(dx: (center.x-bounds.minX)/bounds.width, dy: (center.y-bounds.minY)/bounds.height), role)
        }
        func action(locations: Bool) -> Target? {
            let cancel = NSPredicate(format: "label ==[c] %@ OR identifier ==[c] %@", "Cancel", "Cancel")
            let close = NSPredicate(format: "label ==[c] %@", "Close")
            if let target = control(browserButtons.matching(cancel), "document browser Cancel") { return target }
            if let target = control(buttons.matching(cancel), "Files bar Cancel") { return target }
            if let target = control(picker.buttons.matching(cancel), "Files Cancel") { return target }
            if let target = control(picker.otherElements.matching(cancel), "Files Cancel element") { return target }
            if let target = control(app.buttons.matching(cancel), "presented Cancel") { return target }
            if !locations {
                // A location can have Back instead of Cancel. Reach the system
                // browser root; don't interpret that navigation as cancellation.
                let back = NSPredicate(format: "identifier == %@ OR label ==[c] %@ OR label ==[c] %@", "BackButton", "Back", "Browse")
                if let target = control(browserButtons.matching(back), "document browser back") { return target }
                if let target = control(buttons.matching(back), "Files browser back") { return target }
            }
            if let target = control(browserButtons.matching(close), "document browser Close") { return target }
            if let target = control(buttons.matching(close), "Files bar Close") { return target }
            if let target = control(picker.buttons.matching(close), "Files Close") { return target }
            if let target = control(app.buttons.matching(close), "presented Close") { return target }
            guard mapsToApp else { return nil }
            let words = (visible["cancel"] ?? []) + (visible["close"] ?? [])
            guard words.count == 1, let box = words.first,
                  !(visible["save"] ?? []).contains(where: { $0.intersects(box) }) else { return nil }
            return (nil, CGVector(dx: box.midX, dy: 1-box.midY), "rendered Files dismissal")
        }
        func touch(_ target: Target) {
            if let element = target.element { element.tap() }
            else if let point = target.point { app.coordinate(withNormalizedOffset: point).tap() }
            else { XCTFail("Invalid Files action"); return }
        }
        var first: Target?, firstAtLocations = false, outer: Target?
        guard waitFor(25, {
            readVisible()
            let root = atLocations(), saving = (save.count == 1 && save.firstMatch.isHittable)
                || (mapsToApp && visible["save"]?.count == 1)
            guard picker.exists, root || saving else { return false }
            firstAtLocations = root
            first = action(locations: root)
            return first != nil
        }), let initial = first else {
            XCTFail("No Files action on the presented destination: \(screenState), pickerPresent=\(picker.exists)"); return
        }
        print("VISTA_FILES_ACTION \(firstAtLocations ? "locations" : "destination"): \(initial.role)")
        touch(initial)
        var route = initial.role
        let changed = waitFor(25, {
            if cancelled.posted || picked.posted { return true }
            guard !firstAtLocations else { return false }
            readVisible()
            guard atLocations() else { return false }
            outer = action(locations: true)
            return outer != nil
        })
        if changed, !cancelled.posted, !picked.posted, let rootAction = outer {
            // A second touch is allowed only on the newly observed Browse/Locations
            // screen. A failed gesture on an unchanged screen is never repeated.
            route += " -> locations -> " + rootAction.role
            print("VISTA_FILES_ACTION locations: \(rootAction.role)")
            touch(rootAction)
            _ = waitFor(20) { cancelled.posted || picked.posted }
        }
        guard cancelled.posted, !picked.posted else {
            readVisible()
            XCTFail("Files cancellation not confirmed via \(route): picked=\(picked.posted), pickerPresent=\(picker.exists), atLocations=\(atLocations()); \(screenState)"); return
        }
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: picker)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 25), .completed, "Files did not dismiss after cancellation")
        let retry = app.webViews.firstMatch.links["Download original file"]
        XCTAssertTrue(retry.waitForExistence(timeout: 15), "The original preview did not return")
        XCTAssertTrue(retry.isHittable, "Returned original download control cannot be tapped")
        try openFiles(from: retry, attempt: "reopen")
    }

    @MainActor
    func testNativeMomentumAndLatestJump() {
        continueAfterFailure = false
        let app = fixture("scroll", launchKey: "VISTA_IOS_SCROLL_TEST")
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
