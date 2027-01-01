import SwiftUI

struct AccountView: View {
    @ObservedObject var online: Online
    @State private var account = ""
    @State private var password = ""
    @State private var code = ""
    @State private var answers = [String: String]()
    @State private var confirming = false

    private var state: String { online.session.state }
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
        ScrollView {
            VStack(spacing: 14) {
                Image(systemName: state == "authenticated" ? "person.crop.circle.badge.checkmark" : "person.crop.circle")
                    .font(.system(size: 44, weight: .light)).foregroundStyle(Color.rose)
                    .frame(width: 78, height: 78).background(Color.rose.opacity(0.09), in: Circle())
                Text(heading).font(.system(size: 27, weight: .bold))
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
        .onChange(of: state) { _, _ in clear() }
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
            TextField("邮箱或手机号（含区号）", text: $account)
                .autocorrectionDisabled().textContentType(.username)
            SecureField("密码", text: $password).textContentType(.password)
                .onSubmit { login() }
            Button { login() } label: { Text("登录").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).disabled(account.isEmpty || password.isEmpty)
        case "needs_2fa":
            Text("请输入受信任设备上显示的六位验证码。")
            SecureField("验证码", text: $code).textContentType(.oneTimeCode)
            Button("验证") { online.submit(.verify(code)); code = "" }
                .buttonStyle(.borderedProminent).disabled(code.utf8.count != 6)
        case "needs_interaction":
            if let prompt = online.prompt {
                Text(verbatim: prompt.title).font(.headline)
                Text(verbatim: prompt.message).fixedSize(horizontal: false, vertical: true)
                if prompt.supported {
                    ForEach(prompt.fields ?? []) { field in
                        if field.type != 6 {
                            SecureField(field.label, text: Binding(get: { answers[field.id] ?? "" },
                                set: { answers[field.id] = $0 }))
                        }
                    }
                    ForEach(prompt.buttons ?? []) { button in
                        Button {
                            do {
                                let data = try prompt.answer(button, input: answers)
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

    private func login() {
        guard !account.isEmpty, !password.isEmpty, !online.signing else { return }
        online.submit(.login(account, password))
        clear()
    }
}
