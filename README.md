<h1 align="center">Apple Music Downloader Native</h1>

<p align="center">用于浏览 Apple Music、播放音乐和管理下载的 Windows 桌面工具。提供原生登录界面、ALAC 下载与分片流式播放，无需安装 WSL、Docker 或使用内置官方网页。</p>

<p align="center">
  <a href="https://github.com/Andrew05213/applemusic-downloader-native/actions/workflows/verify.yml"><img alt="Native Verify" src="https://img.shields.io/github/actions/workflow/status/Andrew05213/applemusic-downloader-native/verify.yml?branch=main&style=flat-square&label=Native%20Verify&labelColor=2B3245"></a>
  <a href="https://github.com/Andrew05213/applemusic-downloader-native/releases/latest"><img alt="Windows x64 / ARM64 preview" src="https://img.shields.io/badge/Windows-x64%20%7C%20ARM64%20preview-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="LICENSE"><img alt="许可证 Apache-2.0" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-Apache--2.0-4B67B4?style=flat-square&labelColor=2B3245"></a>
  <a href="https://github.com/Andrew05213/applemusic-downloader-native/issues"><img alt="问题反馈" src="https://img.shields.io/badge/%E9%97%AE%E9%A2%98%E5%8F%8D%E9%A6%88-GitHub%20Issues-4B67B4?style=flat-square&logo=github&logoColor=white&labelColor=2B3245"></a>
  <a href="https://qun.qq.com/universal-share/share?ac=1&amp;authKey=aRFZEm8UHKTmbnDbXMIS9Pb71v0OtSxD%2FEnrQXar%2Bg3%2FkZfYZQKMVCRleIwcV13Q&amp;busi_data=eyJncm91cENvZGUiOiIxMTMxMjc3MDM2IiwidG9rZW4iOiJubVVESUNBODJRSkQ3Q2xMK2VpZWtudjFaNEFlNkloc3ZNVGlaT2hvVWZCVzkwYWJ6MU9ocWJwRExFcFFPQWZzIiwidWluIjoiMzEyOTk0NjcwMSJ9&amp;data=CPyNCmgNvrBf-z0RY3PcYqswhr2yYWEGmBocySkcnBszLAjpuZckyrAk9wups58lj6uLA26mDcYhj1Q9TjhHNw&amp;svctype=4&amp;tempid=h5_group_info"><img alt="QQ 群 1131277036" src="https://img.shields.io/badge/QQ%20%E7%BE%A4-1131277036-4B67B4?style=flat-square&logo=qq&logoColor=white&labelColor=2B3245"></a>
</p>

<p align="center">
  <a href="https://github.com/Andrew05213/applemusic-downloader-native/releases/latest">正式版 1.0.5（推荐）</a> · <a href="https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.1.0-beta.2">预发布版 1.1.0-beta.2</a> · <a href="#界面与快速上手">界面与快速上手</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="docs/USER-GUIDE.md">使用指南</a> · <a href="docs/development/README.md">开发文档</a> · <a href="https://github.com/Andrew05213/applemusic-downloader-native/issues">问题反馈</a>
</p>

## 下载与安装

| 版本 | 适用场景 | Windows x64 下载 |
| --- | --- | --- |
| **正式版 [1.0.5](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.0.5)（推荐）** | 日常播放与下载 | [安装包](https://github.com/Andrew05213/applemusic-downloader-native/releases/download/v1.0.5/AppleMusicDownloader-1.0.5-Setup.exe) · [SHA-256](https://github.com/Andrew05213/applemusic-downloader-native/releases/download/v1.0.5/AppleMusicDownloader-1.0.5-Setup.exe.sha256) |
| **预发布版 [1.1.0-beta.2](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.1.0-beta.2)** | 体验浅色模式、新播放页和逐字歌词 | [安装包](https://github.com/Andrew05213/applemusic-downloader-native/releases/download/v1.1.0-beta.2/AppleMusicDownloader-1.1.0-beta.2-Setup.exe) · [SHA-256](https://github.com/Andrew05213/applemusic-downloader-native/releases/download/v1.1.0-beta.2/AppleMusicDownloader-1.1.0-beta.2-Setup.exe.sha256) |

安装包未签名，Windows 可能显示未知发布者提示。请核对下载来源和对应版本的 SHA-256，不要为安装而关闭系统安全防护。

运行安装器并选择安装位置。首次启动时，按提示登录 Apple 账号。如需双重认证，请在受信任设备上批准登录，再回到下载器输入六位验证码。详见[使用指南](docs/USER-GUIDE.md) · [历史版本](https://github.com/Andrew05213/applemusic-downloader-native/releases)。

### Windows 11 ARM64（测试预览）

x64 和 ARM64 共用安装标识。本分支新构建的安装器会阻止跨架构覆盖，也会在无法识别已注册主程序时停止。请优先使用同架构安装包。若要切换架构，请先备份数据并卸载原版。旧安装器可能没有这项保护。

本分支的 x64 应用在 Windows ARM64 上以仿真方式运行时，启动页和主窗口会提示迁移。若 x64 运行组件启动失败，请先确认已有可信的 `-Setup-arm64.exe` 安装包并核对 SHA-256。完全退出后备份整个 `%APPDATA%\AppleMusicDownloader-v2-test`，在 Windows 设置中卸载 x64 版，然后用同一 Windows 用户安装 ARM64 版。没有合适的安装包时请保留原版。迁移提示不会自动下载安装包或更改更新架构。

切换架构后，任务记录、下载目录和下载设置仍由同一份用户资料管理。新架构首次使用独立的空白运行时数据盘，可能需要重新登录。切回时会重新使用对应的原盘。旧版 `data.img` 保留在原位置，只有识别出的架构一致时才会使用。若提示运行数据异常，请保留整个用户资料目录并导出诊断，勿删除或改名数据盘。早期版本没有分盘保护，请避免用旧版跨架构回装。

本分支提供原生 Windows 11 ARM64 的**测试预览构建**：Electron、后端、服务、FFmpeg/FFprobe、QEMU 和 guest 均为 ARM64。可在 Windows x64 或 ARM64 开发机上用 `npm run package:native:arm64` 本地生成 `AppleMusicDownloader-<版本>-Setup-arm64.exe` 及 SHA-256 文件；也可由 GitHub Actions 的 **Native ARM64 Beta Preview**（`.github/workflows/preview-arm64.yml`，向 `codex/windows-arm64-native` 分支推送或注册后手动触发）在 `ubuntu-24.04` 编译 AArch64 guest，再由 `windows-11-arm` 原生组装并审计完整安装器，分别提供 `native-arm64-beta-preview`（安装包、SHA-256 和构建证据）及 `native-arm64-offline-upgrade`（[跨版本离线升级验收包](docs/testing/woa-device.md)），均保留 7 天。该预览不创建标签、草稿或 Release。

它不是当前发行渠道：仓库没有已上传的 ARM64 发布附件，`release:native`、Native Release 与 Native Cloud Release 仍只接受 Windows x64，不构建、不选择也不发布 ARM64 包，见[发行架构范围](docs/RELEASE.md#发行架构范围当前)。

ARM64 运行时基于 [Andrew05213/wrapper 的 `windows-arm64` 分支](https://github.com/Andrew05213/wrapper/tree/windows-arm64)，使用 AArch64 Wrapper Lite/AArch64 Android 运行时。在 Windows 11 ARM64 上优先尝试 WHPX（需要 24H2 及后续更新并启用 Windows Hypervisor Platform），不可用或启动失败时自动回退到 TCG。x64 构建机可用 x64 QEMU 的 `aarch64` 系统模拟完成 guest 启动冒烟，但真实 ARM64 Windows 的 WHPX、账号登录与下载仍需在 ARM64 实机验收。

`.github/workflows/verify-arm64.yml` 在 `windows-11-arm` 上验证架构、PE、安装器审计逻辑、原生后端、随包 FFmpeg 实际转码和合成 Electron 应用的安装、启动、升级及卸载。Beta Preview 还会解包审计完整安装器，用隔离环境启动实际应用，检查 AArch64 guest 就绪和未登录界面。随后在独立 ARM64 运行器上验证[完整安装、跨版本升级、双版本 TCG 启动及卸载](docs/testing/README.md#完整安装器与-tcg-验收)。同次运行还会构建 x64 测试包，在两台独立的 ARM64 运行器上验收[双向卸载重装及资料保留](docs/testing/README.md#x64-与-arm64-双向卸载重装)。独立任务 `woa-history` 使用 [x64 正式版 v1.0.5 向 ARM64 迁移](docs/testing/README.md#历史-x64-正式版迁移到-arm64)的流程，检查旧版 `data.img`、用户资料、任务和下载设置保留。详见[ARM64 离线验收](docs/testing/README.md#windows-arm64-原生离线-ci)。WHPX、真实登录、播放、下载与发行仍需另行验收。

## 界面与快速上手

以下截图来自 **1.1.0-beta.2**，使用示例专辑《夏至》。点击图片可查看大图。浅色模式和新版歌词播放页需要 1.1 预发布版。

### 搜索、播放与同步歌词

<p>
  <a href="docs/screenshots/album.png"><img src="docs/screenshots/album.png" width="49%" alt="深色专辑页：左侧搜索框、专辑播放与下载全部按钮、曲目列表和底栏播放器"></a>
  <a href="docs/screenshots/lyrics.png"><img src="docs/screenshots/lyrics.png" width="49%" alt="展开的播放页：左侧为封面和进度条，右侧歌词随播放进度逐字高亮"></a>
</p>

1. 按 `Ctrl+K` 定位到搜索框，输入歌曲、专辑或艺人名称后按回车。点击专辑封面进入详情，再点曲目右侧的播放按钮。
2. 点击底栏封面或歌词图标展开播放页。点击带时间的歌词可跳到对应位置，按 `Esc` 收起，音乐会继续播放。

### 下载与文件管理

<p>
  <a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" width="49%" alt="浅色设置页：外观切换、下载位置、默认音质和并行下载数"></a>
  <a href="docs/screenshots/downloads.png"><img src="docs/screenshots/downloads.png" width="49%" alt="下载任务页：粘贴链接、查看专辑进度和曲目明细，任务右上角有文件夹图标"></a>
</p>

1. 打开「设置与状态 → 下载」，点「选择文件夹」指定保存位置。默认音质为 ALAC，修改音质后点「保存设置」。
2. 点击曲目右侧的下载图标，或在专辑、歌单页点「下载全部」。也可以把 Apple Music 分享链接粘贴到「下载任务」顶部，点「加入任务」。
3. 在「下载任务」中展开「曲目明细」查看每首歌的状态。下载完成后，点击任务右上角的文件夹图标打开所在目录。

## 1.1.0-beta.2 新功能

- **浅色与深色模式**：在「设置与状态 → 外观」切换主题。启动页、登录窗口和主界面都会记住你的选择。
- **检查更新**：点击「检查更新」查询 GitHub Releases。应用按当前安装的架构筛选同版本安装包和 `.exe.sha256`，并提示要下载的文件名。x64 版在 ARM64 设备上运行时仍查询 x64 更新。点击「查看发布页」后需自行下载、核对校验值并安装。
- **同步歌词**：当前行更醒目，长音高亮和快速换行更平滑。有逐字时间时按字高亮，只有逐行时间时按行同步。
- **播放页窗口按钮**：右上角的最小化、最大化和关闭按钮使用透明背景，收起播放页后恢复当前主题的配色。

1.1 系列还支持悬停预览动态封面，启动时可先打开主窗口，在后台恢复登录会话。下载遇到 HTTP/2 流中断时会自动重连，重启应用后不保留断点。更多改进见[更新日志](CHANGELOG.md)。

## 功能

- **浏览与搜索**：首页推荐、新发现、歌单、专辑和音乐人详情，支持页面缓存与预加载。
- **播放**：AAC 分片流式播放，支持进度拖动；完整播放不可用时回退到试听。
- **下载**：默认 ALAC，支持并行队列、实时速度与进度、失败重试和动态封面。任务暂停后可点击「继续」，只处理未完成的曲目。
- **格式转换**：在「设置与状态 → 默认音质」中可选 FLAC 或 320 kbps MP3。两者均由 ALAC 转换，缺少无损音源时不会自动降级。FLAC 保留原采样率、位深和声道，MP3 为有损格式。安装包已包含 FFmpeg。
- **文件管理**：选择保存位置、点击生成文件名模板、定位文件夹，分别支持仅删除任务或同时删除文件。
- **登录**：原生界面展示 Apple 验证提示、按钮和必要输入，支持受信任设备验证码、重试与取消；手机号可选择国家区号，默认中国大陆 `+86`，已有国际区号不会重复添加，邮箱保持原样。
- **界面**：窗口宽度为 900px 及以下时自动收为图标导航栏，拉宽后按原有展开偏好恢复；窄窗口搜索使用独立内容行，不遮挡正文。
- **启动**：优先使用 WHPX 加速，不支持或启动失败时自动回退到 TCG。首次打开目录会等待本机服务就绪并自动重试。验证账号地区时，如果内置服务的 DNS 解析失败，应用会尝试通过 Windows 解析，不会修改系统 DNS 设置。

播放、下载和目录可用性取决于账号授权、订阅与地区；部分资源可能不可用。

## 参与开发

开发验证使用 Node.js 22 和 Go 1.25.0。在仓库根目录执行：

```powershell
git clone --depth 1 https://github.com/Andrew05213/applemusic-downloader-native.git
cd applemusic-downloader-native
npm ci
npm test
npm run doctor:native
npm run dev:native
# 构建本地 x64 安装包，不上传
npm run package:native
# 本地测试预览：在 Windows x64 上交叉构建 ARM64 包，或在 ARM64 实机构建（不进入发行流程）
npm run package:native:arm64
```

运行与打包需 Windows x64 或 Windows 11 ARM64，以及已就绪的 Linux 容器 Docker 引擎；所需工具链会从公开锁定输入构建，不依赖维护者本机镜像。首次完整准备及环境检查见[从 clone 到运行与打包](docs/development/README.md)，跨平台验证见[测试指南](docs/testing/README.md)。

新贡献者可先看[维护与贡献入口](CONTRIBUTING.md)。旧版预编译运行文件已迁至独立 Release 附件，日常 Native 开发无需下载；完整 Git 历史仍包含旧文件，浅克隆可避免下载这些历史二进制。

欢迎通过 Issue 反馈问题、加入交流 QQ 群（1131277036）讨论，或提交 Pull Request。反馈请附版本、复现步骤和已脱敏的诊断；提交改动前运行相关测试，不上传账号、验证码、Token、会话或下载的音乐。

## 项目文档

- [更新日志](CHANGELOG.md)
- [仓库结构](docs/REPOSITORY.md)与[后端接口边界](docs/development/job-api-file-boundaries.md)
- [构建与发布流程](docs/RELEASE.md)
- [依赖与上游来源](docs/UPSTREAMS.md)
- [完整文档导航](docs/README.md)

## 直接上游

- [zhaarey/apple-music-downloader](https://github.com/zhaarey/apple-music-downloader)：本项目下载器的直接上游，原始脚本署名 Sorrow。
- [Andrew05213/wrapper（Wrapper Lite 维护分支）](https://github.com/Andrew05213/wrapper)：提供 Lite 服务。x64 构建锁定 `work` 分支的 [ce4f10c](https://github.com/Andrew05213/wrapper/commit/ce4f10cbd1f9c926b8dd9b8a1719be1c8e182a88)；Windows ARM64 构建锁定 [`windows-arm64` 分支](https://github.com/Andrew05213/wrapper/tree/windows-arm64)的 [a557c75](https://github.com/Andrew05213/wrapper/commit/a557c75126289fa43360167b889e58bb79c3eb8d)，并复用其锁定的 AArch64 运行时。当前源码使用的版本见[运行组件锁定清单](native-runtime/inputs.lock.json)。项目源自 [WorldObservationLog/wrapper](https://github.com/WorldObservationLog/wrapper)，保留上游 [MIT License](https://github.com/WorldObservationLog/wrapper/blob/2fd7e0eaef081f93cf687428b965674937832ba4/LICENSE) 声明。

感谢上述项目的作者与贡献者。各上游代码保留其原有版权和适用许可；版本及许可记录见[上游来源](docs/UPSTREAMS.md)。

## 许可证

本项目由维护者拥有版权或有权授权的原创代码及修改采用 [Apache License 2.0](LICENSE)。Copyright 2026 Andrew05213。

第三方导入代码、历史归档、依赖及运行组件不因根目录许可证而改变授权；原有版权和许可证声明继续保留。来源或授权尚未确认的材料也不因此获得再分发许可，范围和说明见 [NOTICE](NOTICE)。

## 第三方说明

本项目与 Apple 无隶属关系。请只访问和保存你有权使用的内容。

第三方组件的版权、许可证和来源见 [NOTICE](NOTICE)；对应源码与授权核查尚未全部完成，具体事项见[第三方材料状态](docs/compliance/native-status.md)。
