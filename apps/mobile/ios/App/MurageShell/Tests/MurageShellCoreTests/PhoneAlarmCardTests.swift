import XCTest
@testable import MurageShellCore

final class PhoneAlarmCardTests: XCTestCase {
    func testDurationsPreserveSecondsAndLocalizeUnits() {
        for (seconds, expected) in [(1, "1 second"), (59, "59 seconds"), (60, "1 minute"), (90, "90 seconds"),
                                    (3600, "1 hour"), (5400, "1 hour, 30 minutes"), (5401, "1 hour, 30 minutes, 1 second"),
                                    (86400, "24 hours")] {
            XCTAssertEqual(PhoneAlarmCard.duration(seconds, locale: Locale(identifier: "en_US")), expected)
        }
        XCTAssertEqual(PhoneAlarmCard.duration(300, locale: Locale(identifier: "de_DE")), "5 Minuten")
    }

    func testDeliveryIsIndependentOfLocalFailure() {
        XCTAssertNil(PhoneAlarmCard.notice(failure: nil, outcome: "set", delivered: true))
        XCTAssertEqual(PhoneAlarmCard.notice(failure: nil, outcome: "set", delivered: false), .delivery)
        XCTAssertEqual(PhoneAlarmCard.notice(failure: nil, outcome: "clock_app_opened", delivered: false), .handoff)
        for delivered in [true, false] {
            for reason in [PhoneAlarmCard.Notice.permission, .connection, .consent, .failed] {
                XCTAssertEqual(PhoneAlarmCard.notice(failure: reason, outcome: nil, delivered: delivered), reason)
            }
        }
    }
}
