# AMDL · SwiftUI · Mac 界面预览

这是独立实验分支上的 macOS 客户端。主窗口使用 SwiftUI，播放使用 AVPlayer，保留原版 1.0.5 Go 服务和 ARM64 guest。界面沿用主线专辑页和歌词页的布局。使用 Xcode 26 在 macOS 26 上构建时，悬浮播放栏及导航控件使用 SwiftUI 原生玻璃材质。旧系统或 Xcode 16 使用标准材质。

## 运行

需要 Apple Silicon、macOS 15 或更高版本、Xcode 16 或更高版本、Python 3.9+ 和 Go 1.25。请使用可信的 AppleMusicDownloader-1.0.5-macOS-arm64-guest-4.4.dmg，核对 SHA-256 后挂载。进入本目录，在已登录的桌面运行以下命令。

```bash
APP="/Volumes/AMDL Mac Trial/Apple Music Downloader Native.app"
bash run.sh "$APP"
```

脚本验证原应用的签名，使用其中的 FFmpeg 和仓库已有 Go 测试生成音频分片，运行 XCTest，复制二进制文件、原生运行时和许可文件到单独的临时签名应用。原应用和 Electron 用户资料保持原样。生成的 AMDL Prototype.app 仅供本机试验，未公证。

- “夏至 · Solstice”沿用主线演示专辑和曲名，六段音频均为程序合成。选择第三首，点击底部封面或歌词按钮，可查看随进度高亮的示例歌词。点击歌词定位，按 Esc 收起。其余曲目不生成歌词。点击歌曲播放，空格暂停或继续，可以前后切歌、定位、单曲循环、调整音量和切换外观。
- 用 ⌘O 添加本地音频。AVPlayer 直接打开本地文件，文件不复制、不上传。文件列表、最近播放和收藏仅保留在本次会话。
- “设置与状态”可独立启停后端。启动参数通过私有管道传入，后续请求仅发给此次启动的本地 Go 服务。服务正常退出后清除临时资料，下次启动使用全新会话。
- “账号”可登录、填写六位验证码、响应支持的验证提示、重新检查会话及退出登录。手机号要带国际区号。SwiftUI 不保存密码或验证码，提交后清空输入。只在信任原版运行包时使用。需要网页或其他不支持的验证方式时请取消登录。
- 侧栏搜索框（⌘K）按地区搜索歌曲，支持分页。部分歌曲可以在 AVPlayer 播放公开试听片段，点右侧箭头打开 Apple Music 官方链接。预览不可用时试听按钮禁用。试听链接不写入本地收藏或历史。
- “下载任务”展示本次 Go 服务队列最近 50 条任务，支持状态筛选、自动刷新与确认取消。新会话通常为空，不会读 Electron 的队列。此版不发起或重试下载，不接入受保护的整曲音频。

## 自动验收

```bash
bash run.sh --smoke "$APP"
```

每次生成独立的 .build/probe.*/ 目录。自动测试静音，所有检查都通过才返回 0。smoke.json 中的 playback 来自独立的 18 秒 440 Hz 测试音。它需要完成起播、暂停、跳至 11 秒、后退到 5 秒和播放结束，并读取初始化数据和至少三个独立分片。Go 生成的合成样本经 Swift 本机 HTTP 服务交给 AVPlayer，不使用完整音轨文件，仅支持零时间偏移。

两轮启动各用新临时目录，等待 ready、aarch64 和 needs_login，随后通过关闭标准输入请求退出。TCG 回退允许通过，不能据此推断物理 Mac 的 HVF 表现。工作流另查有无 Go 和 QEMU 子进程残留。

第一轮服务就绪时，在实际窗口验证搜索、收藏、精选曲目播放、切歌和最近播放。使用 ScreenCaptureKit 限制到当前进程的主窗口。系统拒绝时改用 AppKit 读取该窗口的视图。截图为 library-light.png、library-dark.png 和 service.png。仅在自动测试模式下执行。另有 account.png、downloads.png、discover.png、search.png、lyrics.png、playlists.png、favorites.png、history.png 和 queue.png。账号提交、取消任务在自动截图时禁用。XCTest 使用 URLProtocol 模拟身份验证、曲库和任务状态。自动测试读取真实的未登录状态和空任务队列，再通过本机 Go 接口尝试匿名搜索和公开试听，结果单列在 smoke.json 的 online 中。网络波动、无试听或目录不可用会单独报告，不能根据整体通过判断联网成功。不使用真实账号，不验证真实登录、任务取消、扬声器或文件选择面板。

GitHub Actions 仅在实验分支匹配路径有变动时运行。运行依赖原版 4.4 构建产物可用，校验归档和磁盘映像哈希，只上传本轮报告和指定截图。
