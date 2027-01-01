import SwiftUI

struct AccountView: View {
    @ObservedObject var online: Online
    @State private var account = ""
    @State private var password = ""
    @State private var code = ""
    @State private var answers = [String: String]()
    @State private var confirming = false

    @State private var region = "+86"
    @State private var custom = "+"
    @FocusState private var verifying: Bool

    private var state: String { online.accountState }
    private var dial: String { region == "other" ? custom : region }
    private var username: String? { AccountInput(account, dial: dial).value }
    private var canLogin: Bool { username?.isEmpty == false && !password.isEmpty && !online.signing }
    private var pending: Bool { ["needs_interaction", "needs_2fa", "authenticating"].contains(state) }
    private var heading: String {
        switch state {
        case "authenticated": "已登录"
        case "needs_2fa": "双重认证"
        case "needs_interaction": "确认登录请求"
        case "authenticating": LoginFeedback.step(online.session.stage) ?? "正在登录"
        case "checking": "正在检查会话"
        case "unverified": "会话需要验证"
        default: "登录 Apple Music"
        }
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 14) {
                    Image(systemName: state == "authenticated" ? "person.crop.circle.badge.checkmark" : "person.crop.circle")
                        .font(.system(size: 44, weight: .light)).foregroundStyle(Color.rose)
                        .frame(width: 78, height: 78).background(Color.rose.opacity(0.09), in: Circle())
                    Text(heading).font(.system(size: 27, weight: .bold)).id("account-heading")
                    VStack(spacing: 14) { controls }
                        .controlSize(.large).disabled(online.signing)
                        .textFieldStyle(.roundedBorder).padding(.top, 6)
                    if online.signing { ProgressView().controlSize(.small) }
                    if !online.authError.isEmpty { Text(online.authError).foregroundStyle(.red) }
                    if let reason = LoginFeedback.problem(online.session) {
                        Text(reason.title).foregroundStyle(.red)
                    }
                    if state == "needs_2fa" || state == "unverified" || !online.authError.isEmpty ||
                        LoginFeedback.problem(online.session) != nil {
                        DisclosureGroup("验证遇到问题？") {
                            Text("在受信任设备上批准本次登录并使用新验证码。网络中断时，先恢复连接并重新验证。仍有问题可在设置中导出诊断。")
                                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    ActivityList(journal: online.journal, loginOnly: true)
                    if pending {
                        Button("取消登录") { clear(); online.submit(.cancel) }
                            .disabled(online.signing)
                    }
                    Label("停止本地服务后会退出登录", systemImage: "lock.shield")
                        .foregroundStyle(.secondary)
                }
                .font(.system(size: 15)).frame(width: 368).padding(.vertical, 40)
                .frame(maxWidth: .infinity)
            }
            .task(id: online.signing ? nil : state) {
                guard pending, !online.signing else { return }
                await Task.yield()
                guard !Task.isCancelled else { return }
                proxy.scrollTo("account-heading", anchor: .center)
                verifying = state == "needs_2fa"
            }
        }
        .onChange(of: state) { _, _ in clear() }
        .onChange(of: online.accountPreview, initial: true) { _, preview in
            guard PreferencesStore.smoke else { return }
            clear()
            region = "+86"
            switch preview {
            case .phone: account = "138 0000 0000"
            case .custom: region = "other"; custom = "+44"; account = "07700 900123"
            case .email: account = "listener@example.com"
            default: break
            }
        }
        .onChange(of: online.prompt?.identity) { _, _ in answers.removeAll() }
        .onDisappear { clear() }
        .confirmationDialog("退出当前账号？", isPresented: $confirming) {
            Button("退出登录", role: .destructive) { online.submit(.signOut) }
        }
    }

    private func clear() { account = ""; password = ""; code = ""; answers.removeAll() }

    @ViewBuilder private var controls: some View {
        switch state {
        case "needs_login":
            AccountField(label: "邮箱或手机号", text: $account, region: $region, custom: $custom)
            SecureField("密码", text: $password).textContentType(.password)
                .onSubmit { login() }
            Button { login() } label: { Text("登录").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).disabled(!canLogin)
        case "needs_2fa":
            Text("请输入受信任设备上显示的六位验证码。")
            SecureField("验证码", text: $code).textContentType(.oneTimeCode)
                .focused($verifying).onSubmit { verify() }
            Button { verify() } label: { Text("验证").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).disabled(!AccountInput.validCode(code))
        case "needs_interaction":
            if let prompt = online.prompt {
                Text(verbatim: prompt.title).font(.headline)
                Text(verbatim: prompt.message).fixedSize(horizontal: false, vertical: true)
                if prompt.supported {
                    ForEach(prompt.fields ?? []) { field in
                        let answer = Binding(get: { answers[field.id] ?? "" }, set: { answers[field.id] = $0 })
                        if [3, 7].contains(field.type) {
                            AccountField(label: field.label, text: answer, region: $region, custom: $custom)
                        } else if field.type != 6 {
                            SecureField(field.label, text: answer)
                        }
                    }
                    ForEach(prompt.buttons ?? []) { button in
                        Button {
                            do {
                                var values = answers
                                if button.role != 3 {
                                    for field in prompt.fields ?? [] where [3, 7].contains(field.type) {
                                        guard let value = AccountInput(answers[field.id] ?? "", dial: dial).value
                                        else { throw ProbeError("手机号格式无效") }
                                        values[field.id] = value
                                    }
                                }
                                let data = try prompt.answer(button, input: values)
                                online.submit(.answer(data))
                                answers.removeAll()
                            } catch { online.authError = "请检查输入格式再试" }
                        } label: { Text(verbatim: button.label) }
                        .disabled(!button.enabled || button.unsupported != 0)
                    }
                } else { Text("此验证方式暂不支持，请取消登录。") }
            } else { ProgressView().controlSize(.small) }
        case "authenticated", "unverified":
            if let region = online.session.region { Text("账号地区 · " + region.uppercased()) }
            Button("重新检查会话") { online.submit(.recheck) }
            Button("退出登录", role: .destructive) { confirming = true }
        case "authenticating", "checking": ProgressView()
        default: Button("重新检查会话") { online.submit(.recheck) }
        }
    }

    private func verify() {
        guard state == "needs_2fa", !online.signing, AccountInput.validCode(code) else { return }
        online.submit(.verify(code))
        code = ""
    }

    private func login() {
        guard canLogin, let username else { return }
        online.submit(.login(username, password))
        clear()
    }
}
