import SwiftUI

struct AccountInput {
    static let regions: [(name: String, dial: String, length: Int)] = [
        ("中国大陆", "+86", 11), ("中国香港", "+852", 8), ("中国澳门", "+853", 8),
        ("中国台湾", "+886", 9), ("新加坡", "+65", 8), ("美国 / 加拿大", "+1", 10),
        ("英国", "+44", 10), ("澳大利亚", "+61", 9), ("日本", "+81", 10),
        ("韩国", "+82", 10), ("印度", "+91", 10), ("德国", "+49", 0), ("法国", "+33", 9)
    ]

    // A leading domestic zero can be significant. Only remove a known mobile trunk prefix.
    private static let domestic = [
        "+44": #"^07[1-57-9][0-9]{8}$"#,
        "+61": #"^04[0-9]{8}$"#,
        "+81": #"^0[789]0[0-9]{8}$"#,
        "+33": #"^0(?:6(?:[1246-8][0-9]|0[1-9]|3[0-8]|5[0-26-9]|9[589])|7[3-8][0-9])[0-9]{6}$"#
    ]

    let raw: String
    let dial: String
    init(_ value: String, dial: String = "+86") {
        raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        self.dial = dial.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var email: Bool { raw.contains("@") }
    private var compact: String { raw.filter { !$0.isWhitespace && !"().-".contains($0) } }
    var explicit: Bool { !email && (compact.hasPrefix("+") || compact.hasPrefix("00")) }
    var value: String? {
        if email || raw.isEmpty { return raw }
        let number = compact
        guard number.range(of: #"^[+0-9]+$"#, options: .regularExpression) != nil else {
            return explicit ? nil : raw
        }
        let full: String
        if number.hasPrefix("+") { full = number }
        else if number.hasPrefix("00") { full = "+" + number.dropFirst(2) }
        else {
            guard dial.range(of: #"^\+[1-9][0-9]{0,2}$"#, options: .regularExpression) != nil else { return nil }
            let prefix = dial.dropFirst()
            if let entry = Self.regions.first(where: { $0.dial == dial }), entry.length > 0,
               number.hasPrefix(prefix), number.count == prefix.count + entry.length {
                full = "+" + number
            } else if number.hasPrefix("0") {
                guard let pattern = Self.domestic[dial], number.range(of: pattern, options: .regularExpression) != nil
                else { return nil }
                full = dial + number.dropFirst()
            } else { full = dial + number }
        }
        return full.range(of: #"^\+[1-9][0-9]{5,14}$"#, options: .regularExpression) == nil ? nil : full
    }

    static func validCode(_ text: String) -> Bool {
        text.utf8.count == 6 && text.utf8.allSatisfy { (48...57).contains($0) }
    }
}

struct AccountField: View {
    let label: String
    @Binding var text: String
    @Binding var region: String
    @Binding var custom: String

    var body: some View {
        let input = AccountInput(text, dial: region == "other" ? custom : region)
        VStack(spacing: 10) {
            TextField(label, text: $text).autocorrectionDisabled().textContentType(.username)
            if !input.email {
                HStack {
                    Picker("国家或地区", selection: $region) {
                        ForEach(AccountInput.regions, id: \.dial) { entry in
                            Text(entry.name + "  " + entry.dial).tag(entry.dial)
                        }
                        Divider()
                        Text("其他区号").tag("other")
                    }.disabled(input.explicit)
                    if region == "other" {
                        TextField("+区号", text: $custom).frame(width: 84).disabled(input.explicit)
                    }
                }
                if let value = input.value {
                    if value.hasPrefix("+") {
                        Label(value, systemImage: "phone").monospacedDigit()
                            .foregroundStyle(.secondary).accessibilityLabel("登录号码 " + value)
                    }
                } else {
                    Text("请填写完整号码，或使用 + 开头的国际号码").foregroundStyle(.orange)
                }
            }
        }
    }
}

enum AccountPreview { case phone, custom, email, verification }

enum AccountIndicator: Equatable {
    case offline, connected, checking, limited, ready

    init(state: String?, available: Bool) {
        switch state {
        case nil: self = .offline
        case "authenticated": self = available ? .ready : .limited
        case "needs_login": self = .connected
        default: self = .checking
        }
    }

    var color: Color {
        switch self {
        case .offline: .gray
        case .connected: .blue
        case .checking: .yellow
        case .limited: .orange
        case .ready: .green
        }
    }

    var label: String {
        switch self {
        case .offline: "服务未连接"
        case .connected: "已连接 · 未登录"
        case .checking: "已连接 · 等待验证"
        case .limited: "已登录 · 当前音质暂不可提交"
        case .ready: "已登录 · 当前音质可提交"
        }
    }
}

struct AccountButton: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    @EnvironmentObject private var settings: PreferencesStore
    var compact = false

    var body: some View {
        let quality = settings.saved.quality
        let indicator = AccountIndicator(state: online.accountState, available: online.creationIssue(for: quality) == nil)
        Button { library.page = .account } label: {
            HStack(spacing: 10) {
                Image(systemName: "person.crop.circle").font(.system(size: compact ? 21 : 28, weight: .light))
                    .overlay(alignment: .bottomTrailing) {
                        Circle().fill(indicator.color).frame(width: 9, height: 9)
                    }
                if !compact {
                    Text(online.accountState == "authenticated" ? "我的账号" : "账号与服务").fontWeight(.medium)
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(7).contentShape(Rectangle())
            .foregroundStyle(compact && library.page == .account ? Color.rose : Color.primary)
        }.buttonStyle(.plain).help(indicator.label)
            .accessibilityLabel("账号与服务").accessibilityValue(Text(indicator.label))
            .task(id: quality) {
                if online.session.state == "authenticated" { await online.loadCapabilities() }
            }
    }
}

struct VerificationRoute: View {
    @ObservedObject var online: Online
    @ObservedObject var library: Library
    var body: some View {
        Color.clear.onChange(of: online.accountState, initial: true) { _, state in
            guard state == "needs_2fa" || state == "needs_interaction" else { return }
            library.expanded = false
            library.transportPanel = nil
            library.compactSearch = false
            library.page = .account
        }
    }
}
