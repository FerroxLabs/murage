import Foundation

public enum PhoneAlarmCard {
    public enum Notice: Equatable, Sendable {
        case connection, permission, consent, failed, delivery, handoff

        public func title(timer: Bool) -> String {
            let prefix = timer ? "phone_timer_" : "phone_alarm_"
            switch self {
            case .delivery: return prefix + "delivery"
            case .handoff: return prefix + "handoff"
            default: return prefix + "failed"
            }
        }
    }

    public static func handled(_ target: PhoneJobsContract.TargetedAnswer?) -> Bool {
        if case .handled = target { return true }
        return false
    }

    public static func notice(failure: Notice?, outcome: String?, delivered: Bool) -> Notice? {
        if let failure { return failure }
        guard !delivered else { return nil }
        return outcome == "set" ? .delivery : .handoff
    }

    public static func duration(_ seconds: Int, locale: Locale = .autoupdatingCurrent) -> String {
        let short = seconds < 120 && seconds % 60 != 0
        let units: Set<Duration.UnitsFormatStyle.Unit> = short ? [.seconds] : [.hours, .minutes, .seconds]
        let style: Duration.UnitsFormatStyle = .units(allowed: units, width: .wide)
        return Duration.seconds(seconds).formatted(style.locale(locale))
    }

    public static func time(hour: Int, minute: Int) -> String {
        // Format a wall time without applying today's daylight-saving transitions.
        let format = DateFormatter()
        format.timeStyle = .short
        format.timeZone = TimeZone(secondsFromGMT: 0)
        return format.string(from: Date(timeIntervalSince1970: TimeInterval((hour * 60 + minute) * 60)))
    }
}
