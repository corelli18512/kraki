import XCTest

/// Real touches against the production chat list (offline visible-scroll
/// fixture: 240 messages, each starting with "Message N:", the newest 30
/// loaded at entry). An older page that lands while a finger rests on the list
/// must leave the list where it is when the finger starts to drag: the page's
/// height used to be applied a second time on the finger's first move, which
/// threw the reader a whole page away.
final class ChatOlderPageUnderRestingFingerUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment["KRAKI_IOS_VISIBLE_SCROLL_SCENARIO"] = "1"
        // Older pages take 20 s to arrive (MessageProvider.debugOlderPageDelay),
        // long enough to put a finger on the list first.
        app.launchEnvironment["KRAKI_MAC_CHAT_PERF_PAGE"] = "1"
        app.launchEnvironment["KRAKI_MAC_CHAT_PAGE_DELAY_MS"] = "20000"
        app.launch()
        XCTAssertTrue(app.otherElements["ios.visibleScrollScenario"].waitForExistence(timeout: 20))
    }

    private func message(_ seq: Int) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Message \(seq):")).firstMatch
    }

    private func at(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
    }

    private func settle(_ seconds: Double) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

    func testAPageLandingUnderARestingFingerLeavesTheListWhereItIs() {
        XCTAssertTrue(app.collectionViews.firstMatch.waitForExistence(timeout: 10))
        settle(1.5)

        // To the top of what is loaded (message 211). The page above it is
        // requested on the way.
        var flings = 0
        while !message(211).exists, flings < 14 {
            at(0.5, 0.30).press(forDuration: 0.01, thenDragTo: at(0.5, 0.85), withVelocity: .fast, thenHoldForDuration: 0)
            flings += 1
        }
        at(0.5, 0.30).press(forDuration: 0.01, thenDragTo: at(0.5, 0.85), withVelocity: .fast, thenHoldForDuration: 0)
        settle(1.0)
        let first = message(211)
        XCTAssertTrue(first.exists, "the top of the loaded history is on screen")
        XCTAssertFalse(message(210).exists, "the older page must still be on its way when the finger goes down")
        let topBefore = first.frame.minY

        // The finger rests in the 12 pt side margin (no bubble, so no context
        // menu) until the page has landed under it, then drags 150 pt down the
        // screen, slowly, and stops before lifting. The page was requested
        // during the last flings, a few seconds before the finger went down:
        // it lands about 16 s into the press and 10 s before the drag.
        let dragged = app.frame.height * 0.17
        at(0.015, 0.40).press(forDuration: 26, thenDragTo: at(0.015, 0.57), withVelocity: 110, thenHoldForDuration: 0.6)
        settle(1.0)

        XCTAssertTrue(first.exists, "message 211 is still on screen after a \(Int(dragged)) pt drag")
        XCTAssertEqual(first.frame.minY, topBefore + dragged, accuracy: 60,
                       "the list moved with the finger and by nothing else")
        // Last: without it the assertions above showed nothing.
        XCTAssertTrue(message(210).exists, "the older page landed while the finger was resting (test premise)")
    }
}
