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
        case "authenticating": "正在登录"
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
                Text(heading).font(.system(size: 23, weight: .bold))
                if state == "needs_login" {
                    Text("通过 AMDL 的本地服务登录，账号仅用于当前会话。")
                        .foregroundStyle(.secondary)
                }
                VStack(spacing: 10) { controls }
                    .controlSize(.large).disabled(online.signing)
                    .textFieldStyle(.roundedBorder).padding(.top, 6)
                if online.signing { ProgressView().controlSize(.small) }
                if !online.authError.isEmpty { Text(online.authError).foregroundStyle(.red) }
                if state == "needs_login" && online.session.code == "native_login_failed" {
                    Text("登录未完成，请检查账号信息后重试。").foregroundStyle(.red)
                }
                if pending {
                    Button("取消登录") { clear(); online.submit(.cancel) }
                        .disabled(online.signing)
                }
                Divider().padding(.vertical, 5)
                Label("退出本地服务会清除本次会话。无需登录即可使用本地播放器。", systemImage: "lock.shield")
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 368).padding(.vertical, 28)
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
            TextField("电子邮件或带国际区号的手机号", text: $account)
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
