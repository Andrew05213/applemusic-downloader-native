# AMDL · SwiftUI 第二阶段

这是独立实验分支上的 macOS 客户端。主窗口使用 SwiftUI，播放使用 AVPlayer，保留原版 1.0.5 Go 服务和 ARM64 guest。应用界面包括音乐资料库、我的收藏、最近播放和本地服务。

## 运行

需要 Apple Silicon、macOS 15 或更高版本、Xcode 16 或更高版本、Python 3.9+ 和 Go 1.25。请使用可信的 AppleMusicDownloader-1.0.5-macOS-arm64-guest-4.4.dmg，核对 SHA-256 后挂载。进入本目录，在已登录的桌面运行以下命令。

```bash
APP="/Volumes/AMDL Mac Trial/Apple Music Downloader Native.app"
bash run.sh "$APP"
```

脚本验证原应用的签名，使用其中的 FFmpeg 和仓库已有 Go 测试生成音频分片，运行 XCTest，复制二进制文件、原生运行时和许可文件到单独的临时签名应用。原应用和 Electron 用户资料保持原样。生成的 AMDL Prototype.app 仅供本机试验，未公证。

- “日落慢调”包含五首程序合成的本地曲目。点击歌曲播放，空格暂停或继续，可以前后切歌、定位、单曲循环、调整音量和切换外观。
- 用 ⌘O 添加本地音频。AVPlayer 直接打开本地文件，文件不复制、不上传。文件列表、最近播放和收藏仅保留在本次会话。
- “本地服务”可独立启停后端。控制面只使用私有管道交换启动参数并访问本机状态接口，保留 guest 原有网络设置。没有接入账号、在线曲库和下载。

## 自动验收

```bash
bash run.sh --smoke "$APP"
```

每次生成独立的 .build/probe.*/ 目录。自动测试静音，所有检查都通过才返回 0。smoke.json 中的 playback 来自独立的 18 秒 440 Hz 测试音。它需要完成起播、暂停、跳至 11 秒、后退到 5 秒和播放结束，并读取初始化数据和至少三个独立分片。Go 生成的合成样本经 Swift 本机 HTTP 服务交给 AVPlayer，不使用完整音轨文件，仅支持零时间偏移。

两轮启动各用新临时目录，等待 ready、aarch64 和 needs_login，随后通过关闭标准输入请求退出。TCG 回退允许通过，不能据此推断物理 Mac 的 HVF 表现。工作流另查有无 Go 和 QEMU 子进程残留。

第一轮服务就绪时，在实际窗口验证搜索、收藏、精选曲目播放、切歌和最近播放。使用 ScreenCaptureKit 限制到当前进程的主窗口。系统拒绝时改用 AppKit 读取该窗口的视图。截图为 library-light.png、library-dark.png 和 service.png。仅在自动测试模式下执行。自动验收不覆盖人工点击、真实扬声器、文件选择面板或在线业务。

GitHub Actions 仅在实验分支匹配路径有变动时运行。运行依赖原版 4.4 构建产物可用，校验归档和磁盘映像哈希，只上传本轮报告和指定截图。
