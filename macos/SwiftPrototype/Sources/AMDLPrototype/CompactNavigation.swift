import SwiftUI

struct CompactRail: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @Namespace private var selection
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        VStack(spacing: 5) {
            if !library.narrow {
                Button { library.sidebar = true } label: { icon("sidebar.left") }
                    .help("展开侧边栏").accessibilityLabel("展开侧边栏")
            }
            Button {
                if library.compactSearch { library.compactSearch = false }
                else { library.focusSearch() }
            } label: {
                icon("magnifyingglass").foregroundStyle(library.compactSearch ? Color.rose : Color.primary)
            }.help("搜索音乐 ⌘K").accessibilityLabel("搜索音乐")
            separator
            ScrollView {
                VStack(spacing: 5) {
                    ForEach([SectionID.home, .discover, .playlists, .downloads, .service,
                             .music, .favorites, .history], id: \.self) { page in
                        if page == .downloads || page == .music { separator }
                        navigation(page)
                    }
                }.frame(maxWidth: .infinity).padding(.vertical, 3)
            }.scrollIndicators(.hidden)
            separator
            if let online = service.online {
                AccountButton(online: online, library: library, compact: true)
            } else { navigation(.account) }
        }
        .buttonStyle(.plain)
        .padding(.top, 43).padding(.bottom, 12).frame(width: 64)
        .background(.regularMaterial)
        .overlay(alignment: .trailing) { Divider() }
        .animation(reduced ? nil : .spring(duration: 0.34, bounce: 0.08), value: library.page)
    }

    private var separator: some View { Divider().frame(width: 26).padding(.vertical, 3) }

    private func icon(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 17, weight: .medium))
            .frame(width: 40, height: 38).contentShape(Rectangle())
    }

    private func navigation(_ page: SectionID) -> some View {
        let active = library.page == page
        return Button {
            library.compactSearch = false
            if page == .service { service.settings.page = nil }
            if page == .downloads { service.online?.closeJob() }
            library.page = page
        } label: {
            icon(page.icon)
                .foregroundStyle(active ? Color.rose : Color.primary)
                .modifier(NavigationHighlight(selected: active, namespace: selection))
        }.help(page.rawValue).accessibilityLabel(page.rawValue)
            .feedHint(page, library: library)
            .keyboardShortcutIfSettings(page)
    }
}

private extension View {
    @ViewBuilder func keyboardShortcutIfSettings(_ page: SectionID) -> some View {
        if page == .service { keyboardShortcut(",", modifiers: .command) }
        else { self }
    }
}

struct CompactSearch: View {
    @ObservedObject var library: Library
    @ObservedObject var service: Service
    @FocusState private var focused: Bool
    @State private var selection: TextSelection?

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("搜索 Apple Music", text: $library.searchTerm, selection: $selection)
                .textFieldStyle(.plain).focused($focused)
                .onChange(of: library.searchFocus, initial: true) { _, _ in
                    focused = true
                    let text = library.searchTerm
                    selection = TextSelection(range: text.startIndex..<text.endIndex)
                }
                .onSubmit {
                    library.page = library.searchTerm.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .discover : .search
                    service.online?.region = library.storefront
                    service.online?.term = library.searchTerm
                    service.online?.search()
                    library.compactSearch = false
                }
            if !library.searchTerm.isEmpty {
                Button { library.searchTerm = ""; focused = true } label: { Image(systemName: "xmark.circle.fill") }
                    .accessibilityLabel("清空搜索")
            }
            Button("取消") { library.compactSearch = false }.foregroundStyle(Color.rose)
                .keyboardShortcut(.cancelAction)
        }
        .buttonStyle(.plain).font(.system(size: 15))
        .padding(.horizontal, 15).frame(height: 37).nativeGlass()
        .padding(.horizontal, 24).padding(.bottom, 10)
        .onExitCommand { library.compactSearch = false }
    }
}
