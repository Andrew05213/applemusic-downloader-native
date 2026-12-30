# 上游源码与依赖来源

本仓库维护 Native Windows 桌面版。组件身份以锁定输入和实际二进制为准，不将上游默认分支的许可证推定为全部历史提交或随包材料的授权。

| 组件 | 来源与身份依据 |
| --- | --- |
| 原始下载器 | [zhaarey/apple-music-downloader](https://github.com/zhaarey/apple-music-downloader)；历史 Gitlink 为 `4bd24bf5374053fbab070f61ee7ae2addcf589bc`，当前作为普通源码维护；原脚本署名 Sorrow，完整来源和再分发授权仍待确认 |
| Wrapper Lite（x64） | [Andrew05213/wrapper](https://github.com/Andrew05213/wrapper) `work` 分支，commit `ce4f10cbd1f9c926b8dd9b8a1719be1c8e182a88`；归档哈希、补丁和工具链身份在 native-runtime |
| Wrapper Lite（ARM64） | [windows-arm64 分支](https://github.com/Andrew05213/wrapper/tree/windows-arm64)，commit `a557c75126289fa43360167b889e58bb79c3eb8d`；使用其锁定的 SyngUp AArch64 Android 运行时（来源 commit `c0a456f578212ef77d53aa2b5ad8cfdfe25a63c2`）重新编译带 AMDL 补丁的 AArch64 Lite。两者均源自 [WorldObservationLog/wrapper](https://github.com/WorldObservationLog/wrapper)，保留上游 MIT 声明 |
| QEMU Windows（x64 / ARM64） | x64 为 11.1.0（`qemu-w64-setup-20260811.exe`）；ARM64 为 11.2.0（`qemu-arm-setup-20261218.exe`）。发行者安装器及 SHA-512 在 native-runtime/inputs.lock.json；具体源码对应性、DLL/固件许可待核查 |
| Debian Linux / BusyBox（x64 / ARM64） | x64 使用 Debian 6.1.177 内核与 1.35.0 BusyBox；ARM64 使用 Debian 6.12.118+deb13-arm64 内核与 static 1.37.0 BusyBox，固定快照与二进制包版本在同一锁文件；部分源码资料包不等于完整对应源码提供 |
| FFmpeg / FFprobe | x64 使用 Gyan Windows Essentials 9.0.2；ARM64 使用 BtbN/FFmpeg-Builds winarm64 GPL 9.1（autobuild-2026-11-30-12-45）。归档和成员哈希在 electron/native-audio-tools.js，许可与再分发核查仍在进行 |
| cJSON / Dobby | commit 分别为 `c859b25da02955fef659d658b8f324b5cde87be3`、`9d271803881f467aabfc24593c7dcaeb710fe861`，许可证在 third-party-licenses |
| Electron | 标准 Electron 45.0.0，以 package.json/package-lock.json 为准，不是 Castlabs DRM 运行时 |
| 开发用 7-Zip | 官方 25.01 归档、EXE/DLL 与许可证哈希在 native-runtime/build-tools.lock.json；仅开发解包使用，不运行安装器或随成品分发 |
| Go / npm 依赖 | Go 模块以 go.mod、go.sum 和实际二进制 build info 为准；npm 依赖以根锁文件为准 |

当前界面和播放器不加载官方 Apple 网页，也不通过网页 Cookie 抓取登录。工具链镜像的取得与可复现性限制见[开发指南](development/README.md)。

## 项目来源与兼容资料

本仓库初始源码导入前身 `Andrew05213/applemusic_downloader` 的快照 `81e5c388347478b19e99137777abab33e769ca61`，建立独立 Git 历史。维护当前源码无需访问旧仓库。

`legacy/v1/` 保留旧桌面、WSL、Appliance 和 Wrapper 参考资料，部分锁文件仍用于兼容回归。归档不是当前 runtime 构建输入；原始声明和哈希不因整理文档改写，见[归档说明](legacy/README.md)。

Go 模块、安装身份和资料目录中的旧名称属于[兼容标识](development/compatibility.md)，不是当前版本号。

## 更新依赖

Wrapper Lite 的 x64 构建从维护者 `work` 分支选择提交，ARM64 构建从 `windows-arm64` 分支选择提交；构建只下载锁定的完整 SHA。升级时同步 `native-runtime/inputs.lock.json` 中对应架构的提交、归档 URL、缓存名与 SHA-256，对应 Dockerfile 的归档校验，以及 Go 运行时的提交校验；重新构建 runtime 并复验补丁，不复用旧 Release 的 runtime 输入。历史来源记录不改写。

AMDL 的私有路由直接调用上游流式接口，由上游负责上下文持有、释放和空闲回收，本地不再附加重复实现。AMDL 仍构建自己的 guest，保留登录、TLS 和 DNS 补丁；宿主 Go 启动器优先使用 WHPX，并保留缓存上限为 64 MiB 的 TCG 回退，不使用上游通用启动器。升级后应复验 Lite 编译、短路径 guest 启停与真实账号播放。

更新上游、版本或补丁时，同时核对不可变来源、许可文本、构建配置、二进制身份和对应源码；重新构建并验证受影响组件，不修改历史证据冒充旧产物已获验证。

第三方材料和未完成项见 [NOTICE](../NOTICE)及[核查状态](compliance/native-status.md)，发行操作见[发布指南](RELEASE.md)。
