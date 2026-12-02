import XCTest

/// Repro: the dictation glass box keeps a white (light) appearance after the
/// bright content under it scrolls away.
final class IOSVoiceGlassTintUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = true
        XCUIDevice.shared.orientation = .portrait
        app = XCUIApplication()
        app.launchEnvironment["KRAKI_IOS_VOICE_HOLD_SCENARIO"] = "1"
        app.launchEnvironment["KRAKI_VOICE_TEST_DARK"] = "1"
        app.launchEnvironment["KRAKI_VOICE_TEST_FINAL_MS"] = "3500"
        app.launch()
        XCTAssertTrue(app.buttons["chat-voice-microphone"].waitForExistence(timeout: 10))
    }

    private func shot(_ name: String) {
        let item = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); item.name = name; item.lifetime = .keepAlways; add(item)
    }

    private func drag(_ dy: CGFloat) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: dy)),
                    withVelocity: .slow, thenHoldForDuration: 0.3)
    }

    private func startRecording() {
        let mic = app.buttons["chat-voice-microphone"]
        print("MICDBG enabled=\(mic.isEnabled) hittable=\(mic.isHittable) frame=\(mic.frame)")
        for _ in 0..<4 where !app.buttons["voice-cancel"].exists {
            mic.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            _ = app.buttons["voice-cancel"].waitForExistence(timeout: 3)
        }
        XCTAssertTrue(app.buttons["voice-cancel"].exists, "recording started")
        sleep(1)
    }

    func testGlassFollowsContentWhileDictating() {
        app.buttons["White"].tap()
        sleep(2)
        startRecording()
        shot("00-recording-bottom")
        // Finger down: content moves down, the white image passes under the box.
        for step in 1...10 { drag(50); sleep(1); shot(String(format: "01-rec-up-%02d", step)) }
        for step in 1...10 { drag(-50); sleep(1); shot(String(format: "02-rec-down-%02d", step)) }
        app.buttons["voice-cancel"].tap()
        sleep(1)
        shot("03-rest")
    }

    /// The user's order: start dictating over the white image, then scroll it away.
    func testStartOverWhiteThenScrollAway() {
        app.buttons["White"].tap()
        sleep(2)
        for _ in 1...8 { drag(50) }
        sleep(1)
        shot("10-rest-over-white")
        startRecording()
        shot("11-rec-over-white")
        for step in 1...8 { drag(-50); sleep(1); shot(String(format: "12-rec-away-%02d", step)) }
        sleep(3)
        shot("13-rec-away-settled")
    }
}
