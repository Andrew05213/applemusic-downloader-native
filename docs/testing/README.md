# 测试指南

所有命令从仓库根目录运行。环境准备见[开发指南](../development/README.md)。

## 单元与结构检查

```powershell
npm run verify:native
npm run verify:boundaries
npm test
node scripts/check-docs.js --all
git diff --check
```

`npm test` 使用 `electron/native-ci.js` 的原生/共享集合，包含文档回归。`npm run test:all` 扫描当前 `test/**/*.test.js`，`npm run test:electron` 扫描 Electron 单元测试。它们不包含 `legacy/v1/` 的旧专属测试。

双架构材料与锁定输入可独立离线回归。以下命令使用临时目录和模拟下载，不运行安装包或访问账号。

```powershell
node electron/native-build-environment.js --test test/electron/native-packaging.test.js test/electron/native-locked-inputs.test.js test/electron/native-cloud-arm64-preview.test.js
```

Beta Preview 只缓存锁文件指定的 ARM64 rootfs、x64 和 ARM64 QEMU 安装器。ARM64 构建还使用 x64 的 qemu-img 压缩系统盘。每次读取均校验摘要，损坏的普通缓存文件会重新下载。GitHub 附件 API 遇到 403 或临时网络错误时可切换到上游公开附件地址，两条路径共用同一个 SHA-256。QEMU 保持原始来源与 SHA-512。超时、限流和服务端临时失败按退避间隔重试，总计最多 5 次。摘要不符立即失败，不能用替换锁定值的方式重试。下载或材料汇总异常时核对同次运行的[双架构材料](../compliance/native-status.md)。

Go 模块位于 `apple-music-downloader/`。Linux CI 执行全量 race/vet 和 guest 交叉编译。Windows CI 编译 backend/service，运行协议 smoke 和 Go race；已知旧 Wrapper 会话 directory-Sync 用例在 Windows 跳过，由 Linux 全量覆盖。当前矩阵和跳过表达式以 `.github/workflows/verify.yml`、`electron/native-ci-windows.ps1` 为准。

Windows Go race 需使用 ASCII 临时路径。CI 适配仅设置测试进程的临时路径和默认所有者，并恢复状态，不放宽产品 ACL、目录身份或重解析点校验。

## UI 回归

```powershell
npx playwright install chromium
npm run test:web
```

普通 Chromium 回归不等于 AAC 解码验证。真实 AAC 测试需设置 `AMDL_STREAM_OUTPUT` 并使用支持 AAC 的浏览器；`AMDL_STREAM_BROWSER` 可指定已安装 channel。缺少夹具时会跳过相关用例，报告中必须注明。

## 合成 AAC 完整链路

需要开发者安装的 FFmpeg 和支持 AAC 的 Chrome/Edge。夹具只包含生成的正弦波，不使用账号、验证码或商业媒体。以下为 PowerShell 示例，输出到新的测试目录：

```powershell
New-Item -ItemType Directory .artifacts/aac-input, .artifacts/aac-output
ffmpeg -hide_banner -v error -nostdin -f lavfi -i sine=frequency=440:sample_rate=48000 -t 42 -c:a aac -b:a 128k -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 .artifacts/aac-input/index.m3u8
$env:AMDL_STREAM_FIXTURE = (Resolve-Path '.artifacts/aac-input').Path
$env:AMDL_STREAM_OUTPUT = (Resolve-Path '.artifacts/aac-output').Path
go -C apple-music-downloader test -count=1 -run '^TestStreamGeneratedAACFixture$' ./utils/runv2
ffmpeg -hide_banner -v error -xerror -nostdin -i .artifacts/aac-output/complete.m4a -map 0:a:0 -f null -
$env:AMDL_STREAM_BROWSER = 'chrome'
npm run test:web
node electron/native-build-environment.js test/native/native-stream-live.cjs
```

转换导出生产代码处理后的初始化数据、分片、收据与完整串接流。FFmpeg 完整解码与浏览器直接拖动、延迟尾片测试互相补充；Electron live 测试覆盖真实 sandbox preload、二进制 IPC、能力 HTTP 与 MSE。

CI 的 Linux 示例见 `.github/workflows/verify.yml`，不依赖旧 Docker/WSL 构建镜像。

## 原生动态封面

动态封面回归位于 `internal/motionartwork/` 与 `animated_artwork_test.go`，覆盖 HLS 清晰度选择、相对地址和重定向、显式及隐式字节范围、非零时间戳归零、B 帧时间戳、样本完整性、取消和损坏响应，以及临时文件、覆盖策略和文件回执。应用的下载路径使用 Go HTTP 和现有 MP4 库；测试会清空工具搜索路径，确认无需安装 FFmpeg。

```powershell
go -C apple-music-downloader test -count=1 -run 'TestAnimatedArtwork' .
go -C apple-music-downloader test -race ./internal/motionartwork
```

CI 还用开发工具生成 4 秒、120 帧的合成 H.264/fMP4 HLS 输入，经原生下载器导出后完整解码；这项测试不使用账号或商业视频。`TestDownloadGeneratedArtworkFixture` 通过 `AMDL_ARTWORK_FIXTURE` 指定输入目录（内含 `index.m3u8`），可通过 `AMDL_ARTWORK_OUTPUT` 指定导出文件。未提供夹具时该项跳过，常规回归不受影响。生成和验证命令见 `.github/workflows/verify.yml`。

## ARM64 guest 冒烟

`npm run package:native:arm64` 生成的 ARM64 runtime 包含 `vmlinuz`、`initramfs.cpio.zst`、`system.qcow2`、`data.img` 和 ARM64 清单。可在 Windows x64 开发机上用 x64 QEMU 的 `qemu-system-aarch64.exe` 以 TCG 启动同一个 ARM64 guest；在 Windows 11 ARM64 上则直接使用 runtime 中的 ARM64 QEMU：

```powershell
node test/native/native-arm64-guest-smoke.cjs .artifacts/runtime/<ARM64目录> --qemu <qemu-system-aarch64.exe>
```

脚本限制外网访问，使用数据盘副本与随机能力密钥。仅冒烟测试通过 fw_cfg 要求 guest 在临时目录启动 Lite 的 `--offline-status` 模式。检查本地 `/status` 成功且地区为空、Lite 正常退出后，串口才报告 `lite_offline_ready`。随后还需验证 guest agent 的认证 `/status` 返回 `controlProtocol: 1` 和 `needs_login`。两个检查必须在 TCG 的 60 秒启动预算内完成，单独收到 agent 响应不能通过。ARM64 云端预览打包前也运行该检查，结果记录在 `offlineSmoke`。这不代替物理 Windows ARM64 的 WHPX、账号登录、播放或下载验收。

## Windows ARM64 原生离线 CI

`.github/workflows/verify-arm64.yml` 在 `windows-11-arm` 托管 runner 上原生运行，并把实际 `OSArchitecture`、Node 版本/`process.arch`、Go 版本/`GOOS`/`GOARCH` 写入 `arm64-host.json` 证据 artifact。任何一项不是 ARM64 原生执行时，该步骤直接失败；它不使用交叉编译结果或 Wrapper 的 TCG guest 冒烟冒充桌面应用真机验收。

工作流先构建原生后端和服务，准备锁定的 ARM64 FFmpeg、FFprobe 及 Go 测试依赖。随后 `npm run test:native-backend` 在空 `PATH` 下检查后端 PE 架构、同架构资源、异架构拒绝和篡改检测。使用合成清单，不启动 guest。

`TestBundledAudioExportRoundTrip` 关闭 Go 模块下载，用随包工具生成 44.1 kHz/16 位和 96 kHz/24 位 ALAC 音频，实际转为 FLAC 和 MP3。测试会核对 FLAC 解码后的 PCM、MP3 码率、元数据及损坏文件检测。工作流要求 Go JSON 输出中主测试和两组子测试均通过，缺失或跳过任一项都会失败。通过记录写入 `arm64-audio.json`。

准备好锁定版本的 NSIS 后，`test/native/installer-arch-guard.cjs` 会分别编译 x64 和 ARM64 的安装保护逻辑。测试使用合成 PE 文件和模拟的注册信息，不写注册表。它检查空目录、同架构升级、双向跨架构覆盖、改选安装目录和无法识别的旧版。拦截时静默进程应返回 `1638`，后续安装步骤不会执行。

工作流还运行原生架构单测、通用 PE machine 校验、安装器审计逻辑测试，以及 `test/native/synthetic-electron-installer-lifecycle.cjs`。后者使用随机包名的合成 Electron 45 应用和 `data:` 本地页面（CSP/`webRequest` 禁止外部请求），静默安装 v1.0.0、启动并检查 Electron 进程架构与渲染标记，再覆盖安装 v1.1.0、再次启动并在卸载后确认安装目录被移除；同时用锁定 7-Zip 解开 NSIS 的 `app-arm64.7z` 核对应用 PE 架构。工具下载只发生在准备步骤，离线步骤缺少本地工具会直接失败。

```powershell
node test/native/synthetic-electron-installer-lifecycle.cjs --prepare --arch arm64 --require-host arm64
node test/native/installer-arch-guard.cjs
node test/native/synthetic-electron-installer-lifecycle.cjs --run --offline --arch arm64 --require-host arm64
```

安装、升级和卸载使用合成应用、临时用户资料和临时安装目录。完整下载器的离线启动检查在下方的 Beta Preview 中执行。

## ARM64 云端 Beta Preview 构建

`.github/workflows/preview-arm64.yml` 只接受 `codex/windows-arm64-native` 分支推送或注册后的手动调度，权限固定为 `contents: read`；同一 ref 上出现新提交时会取消被取代的预览运行。它先复用 `Native Verify` 与 `Native ARM64 Offline Verify`，然后在 `ubuntu-24.04` 从锁文件构建当前提交的 AArch64 guest，并以独立回执哈希和精确 artifact ID 传到同次运行的 `windows-11-arm` 任务。Windows 任务确认 Node `process.arch`、Go 宿主工具链和提交身份均为 ARM64/一致后才调用现有的 `dist-native`，最后检查架构、文件名、SHA-256 并解包审计完整安装器。

审计通过后，`test/native/native-electron-live.cjs --packaged --startup-only` 从安装器解包目录启动实际应用。测试使用临时用户资料和经过哈希复核的运行时副本，仅将副本清单的 `isolated` 改为 `true`。它核对 ARM64 Electron、应用版本、ASAR、主窗口、启动日志和本地服务，确认 AArch64 guest 已就绪、会话为 `needs_login` 且登录窗口可见后退出。测试不填写账号，不请求媒体。失败会阻止预览安装器上传。

构建证据 `native-arm64-preview-evidence.json` 记录实际 `nodeVersion`、`nodeArchitecture`、`goVersion`、runner/处理器架构、源码提交、guest 回执、runtime manifest 与安装包哈希，以及只含验收结果的 `packagedSmoke`。`native-arm64-beta-preview` 仅含安装器、`.sha256` 和该证据。另一个产物 `native-arm64-offline-upgrade` 提供[跨版本离线验收 ZIP](woa-device.md) 和 SHA-256。两者保留 7 天，均不包含原始日志或未打包目录。工作流不创建标签、草稿或 Release。

### 完整安装器与 TCG 验收

Beta Preview 上传升级包后，`woa-tcg` 在独立的 `windows-11-arm` 托管运行器上按同次运行的产物 ID 下载 ZIP，并将实际摘要与构建任务输出、校验文件逐一比对。依赖准备和产物传输需要网络。测试应用使用隔离的 Guest 和临时用户资料，停在未登录界面，不使用账号或请求媒体。工作流不会关闭运行器的网络或修改 Windows 虚拟化功能。

任务依次安装低版本完整 NSIS 包、从安装目录启动、原地升级到当前版、再次启动并卸载。两次启动均检查真实 ARM64 应用、ASAR 摘要、运行时清单和 AArch64 Guest。升级前后与卸载后会核对测试标记及数据盘的文件标识和大小。发现已有安装、错误的卸载路径、非预期加速器、数据丢失或卸载残留时，验收失败。

查看 `native-arm64-installer-tcg-evidence` 中的 `woa-ci-tcg.json`，保留 7 天。安装测试开始后即使失败也会尝试上传报告。验收包上传发生在测试之前，需单独核对本任务的结论。

| 字段 | 托管任务通过条件 |
| --- | --- |
| `mode`、`status` | 分别为 `ci-tcg`、`passed` |
| `launches` | 两个版本均为 `tcg`、无回退、`ready`、`needs_login`，账号和媒体请求计数为零 |
| `upgrade`、`profilePreserved`、`uninstall` | 分别为 `passed`、`true`、`removed` |
| `acceleration` | `tcg` 为 `passed`，`whpx` 和 `fallback` 均为 `not_run` |

物理 ARM64 设备仍需验证 WHPX 启动和 WHPX 失败后自动回退到 TCG。若托管运行器的加速能力发生变化，实际启动走 WHPX 或发生回退都会使直接 TCG 验收失败。

### x64 与 ARM64 双向卸载重装

Beta Preview 的 `guest-x64` 与 `installer-x64` 从同一提交构建完整 x64 测试包，分别使用 `ubuntu-24.04` 和 `windows-2025`。x64 中间产物仅保留 1 天，普通预览无发布权限。矩阵任务 `woa-switch` 按本次运行的产物 ID 下载两套完整 NSIS 安装器，检查构建证据摘要、提交、版本、架构、安装器哈希和校验文件。

两个独立的 `windows-11-arm` 运行器分别执行 **x64 → ARM64 → x64** 和 **ARM64 → x64 → ARM64**。每一步都在同一用户、同一安装路径下安装、启动并完整卸载。安装后核对注册、PE 架构、ASAR 和运行时清单。卸载后确认目录、注册和快捷方式均已移除。WoA 上的 ARM64 应用必须通过 TCG 启动 aarch64 Guest，进入 `ready` 和 `needs_login`。x64 步骤验证实际安装的 x64 Electron、本地服务、资料读写和数据盘。若 x64 QEMU 在仿真下启动退出，报告会保留 `diagnostics.runtime` 和 `guestReady: false`，不计作 Guest 启动成功。服务不可用、设置丢失、意外回退或数据盘异常仍会使验收失败。

在重装报告的 x64 步骤中核对 `launch.arm64Migration`。仿真下 Guest 退出时应为 `guest_failed`，脚本会等待主窗口中的迁移步骤自动展开。若 Guest 正常就绪，应为 `recommended`。原生 ARM64 和原生 x64 启动均检查迁移提示隐藏。启动阶段及主窗口显示后的错误、恢复和键盘操作另由离线界面测试覆盖。

独立必过任务 `woa-x64-guest` 在原生 `windows-2025` x64 运行器上安装同一份 x64 安装包。核对 `native-woa-x64-guest-evidence` 中的 `woa-x64-guest-report.json`，其提交和安装包 SHA-256 应与两份重装报告一致。要求 x86_64 Guest 以应用默认加速策略启动，核对报告中的 `launch.accelerator` 和 `launch.acceleratorFallback`。主窗口应可见，登录入口出现，运行时为 `ready`，会话为 `needs_login`，卸载结果为 `removed`。这项验证不能证明仿真环境下的 x64 Guest 可用。

脚本只在无已有安装和资料的托管运行器上执行。每轮使用该测试用户的默认 `%APPDATA%\AppleMusicDownloader-v2-test` 目录。首次启动保存语言、并发数、音质和同名文件处理策略。应用退出后，在服务创建的 SQLite 库内写入合成的已完成任务和自定义下载目录，不创建下载请求。后续两次启动均从应用读回资料。重装及卸载后还检查资料标记、`jobs.db` 文件标识、任务和设置内容，核对两个架构数据盘的文件标识、大小、ext4 UUID，并要求未使用的盘内容不变。

查看 `native-woa-switch-amd64-evidence` 与 `native-woa-switch-arm64-evidence` 中的 `woa-switch-report.json`，两份重装报告和原生 x64 报告均保留 7 天，均应为 `passed`。每份重装报告应有 3 次安装、资料检查和卸载，且 `profilePreserved` 和 `disksPreserved` 均为 `true`。失败时查看 `stage`、`failure`、`cleanupFailure` 和最后一个步骤。仅上传摘要，测试资料随虚拟机丢弃。该矩阵覆盖同版本两种架构的新盘。WHPX 和故障回退留给实机。

### x64 1.0.5 和 beta.3 直接覆盖升级到新版 x64

Beta Preview 的必过任务 `woa-x64-upgrade` 仅在干净的 GitHub 托管 `windows-2025` x64 运行器上执行。两个矩阵任务分别下载 [x64 1.0.5 正式版](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.0.5) 和 [公开 x64 beta.3](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.1.0-beta.3) 及其校验文件，复用历史迁移的固定摘要。新版来自同一次运行的 `installer-x64`，必须通过提交、版本、架构、安装器和审计证据校验，且版本高于 beta.3。

1. 离线安装旧版并启动隔离的 Guest。使用临时 Windows 用户的默认资料目录，保存语言、并发数、音质、同名文件策略和收起侧栏的偏好。beta.3 还保存浅色、冰蓝和关闭动态封面的选择。1.0.5 尚无这三项，升级后要求新增选项默认为深色、红色和开启动态封面，报告须有 `newAppearanceDefaults=true`。旧版退出后，在其 SQLite 数据库中写入一条合成的已完成任务和自定义下载目录。
2. 确认旧版仍注册在原目录，直接运行新版安装器，中间不单独卸载。新版首次启动前检查资料标记、数据库文件标识、任务与设置，并要求旧 `data.img` 的文件标识、大小、ext4 UUID 和完整摘要不变。
3. 新版启动后从服务和界面读回原值，检查原生 x64 不显示 ARM64 迁移提示。两个版本的 Guest 都必须达到 `ready` 和 `needs_login`。两种旧版均未提供 Guest 架构字段，架构依据已校验的 QEMU 清单，新版使用运行时报告。旧盘的 ext4 挂载计数必须增加，不能另建架构专用盘。
4. 最后卸载新版，再核对资料、数据库和旧盘。每组只上传 `woa-x64-upgrade-report.json`，保留 7 天。1.0.5 对应 `native-woa-x64-upgrade-105-evidence`，beta.3 沿用 `native-woa-x64-upgrade-evidence`。检查 `steps` 依次为 `install` 和 `upgrade`，`legacyDiskMounts` 递增，`profile` 和 `appearance` 从 `seeded` 变为 `restored`。成功时 `passed`、`legacyDiskPreserved`、`legacyDiskReused`、`profilePreserved`、`taskHistoryPreserved`、`downloadSettingsPreserved` 和 `appearancePreserved` 均为 `true`，`uninstall` 为 `removed`。失败时查看 `stage`、`failure` 和最后一步的 `diagnostics`。

### 历史 x64 正式版迁移到 ARM64

Beta Preview 的矩阵任务 `woa-history` 在全新的 `windows-11-arm` 上运行。准备阶段从 [v1.0.5 正式发布页](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.0.5) 获取 `AppleMusicDownloader-1.0.5-Setup.exe` 和同名 `.sha256`，并按本次构建的产物 ID 和证据摘要获取 ARM64 完整包。旧版安装器的 SHA-256 固定为 `25c5d9b2812bf5103328042246dc233eb00a58dc5304b67b1ab19f5891b921dd`。附件缺失或摘要不符会使任务失败，不能用现编的 x64 包替代。

另一路取自 [v1.1.0-beta.3 公开 x64 预发布版](https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v1.1.0-beta.3)，安装器 SHA-256 为 `2a3fcc902b5e2cb37bb4a9cb70a7810ce319ec3fcc087e244c774702618654c0`。报告位于 `native-woa-history-beta3-evidence`，`sourceVersion` 应为 `1.1.0-beta.3`。两个来源均要求目标版本更高，分别在干净的运行器上验收，不能用同提交重建的低版本 ARM64 包替代历史 x64 来源。

准备完成后，`node test/native/woa-switch.cjs --history` 在托管运行器的一次性用户下执行以下离线验收。不要在有个人资料的电脑上运行。

1. 静默安装旧版，检查安装归属、版本、x64 PE、ASAR、收据及运行时文件。旧版清单没有架构字段，只在已核验的运行时副本中开启 `isolated`。两版均使用同一默认资料目录，不登录、不请求媒体。
2. 由旧版应用和服务创建 `native-v2/runtime/data.img` 和 `jobs.db`。通过设置接口保存语言和并发数，在应用本地存储中写入音质和同名文件策略。退出后向旧数据库写入一条合成的已完成任务及自定义下载目录。
3. 卸载旧版，安装并启动 ARM64，再卸载 ARM64。各阶段核对原资料标记、数据库文件标识、任务和设置。原盘必须保留在原路径，校验 64 MiB 容量、ext4 标识、x64 UUID、文件标识和内容摘要。不得生成替代的 `data-amd64.img`。ARM64 必须新建独立的 `data-arm64.img`，从应用读回原任务、目录及设置，以直接 TCG 进入 `ready / needs_login`。不回装旧版。

旧版没有迁移提示。若旧版 x64 Guest 在 WoA 仿真下退出，只接受直接 TCG 的 `runtime_boot / native_guest_exited`、退出码 `0xc00000ff` 或 `0xc0000028` 且会话为 `unverified`。此时仍须通过桌面、服务、数据盘和资料检查，报告记为 `guestReady: false`。该任务不验证登录态迁移，也不替代当前版的双向重装、迁移提示和原生 x64 Guest 验收。

查看保留 7 天的 `native-woa-history-evidence/woa-history-report.json`。成功时 `sourceVersion` 为 `1.0.5`，两步依次为 `amd64 / seeded`、`arm64 / restored`，卸载结果均为 `removed`。确认 `passed`、`legacyDiskPreserved`、`separateArm64Disk`、`profilePreserved`、`taskHistoryPreserved` 和 `downloadSettingsPreserved` 均为 `true`。只上传摘要，不上传旧安装器、资料、数据库或数据盘。

### WoA 运行器扩展验收

以下任务仅在 GitHub 托管的全新 Windows ARM64 用户下运行，安装同一提交的完整 ARM64 包，使用隔离运行时副本，结束后卸载。每项上传一份以任务名命名的 JSON 摘要，保留 7 天。不会上传资料、数据库、内存转储或运行时磁盘。

- `woa-whpx-probe` 使用生产代码的 WHvGetCapability 探测。可用时先启动真实 WHPX Guest，再暂停测试虚拟机以触发受控超时，验证同盘回退到 TCG。不可用时 `probeStatus=unavailable`、`hardwareVerified=false`、`fallback=not_run`，仅代表探测完成。
- `woa-recovery` 通过实际控制器启动隔离的 TCG Guest。先暂停首次启动制造超时，重试就绪后只停止夹具持有的 QEMU，再次启动时要求原盘未替换、Guest 就绪且保持未登录。
- `woa-stability` 在同一资料目录连续启停安装版 10 次，检查残留进程、资料标记、数据库和数据盘标识。最后一次保持运行 30 分钟，约每分钟检查运行状态及 Electron、服务、QEMU 的私有内存。末 5 次采样的中位数相对第 3 至 7 次增长超过 256 MiB 时失败。该阈值用于发现显著增长，不能证明没有泄漏，也未覆盖睡眠唤醒、功耗和真实负载。

### 稳定版更新渠道

Beta Preview 的必过矩阵 `woa-stable` 在原生 x64 和 ARM64 运行器上分别核对同一提交的 Guest 回执，在本任务的临时检出目录中移除版本的 `-beta.N` 后缀（例如 `1.1.0-beta.4` 对应 `1.1.0`）。使用独立进程构建、解包审计并实际安装测试包，启动隔离应用并执行更新检查，最后卸载。两份版本文件在退出时恢复，测试包不会上传。查看 `native-woa-stable-amd64-evidence` 和 `native-woa-stable-arm64-evidence` 中的 `woa-stable.json`，要求 `passed=true`、`uninstall=removed`、`launch.updates.channel=stable`，报告保留 7 天。

原生 x64、WoA 仿真 x64 和原生 ARM64 的原有安装测试也会使用实际应用版本检查更新。Electron 主进程只替换 GitHub 响应和打开浏览器的动作，保留设置界面、预加载、IPC 和更新逻辑。稳定版先查 `/latest`，架构附件不完整时再查列表，Beta 直接查列表。每轮验证 10 个场景，涵盖双架构附件、缺少校验文件、混合渠道、Beta 转正式版、同版、降级、草稿、限流和断网。成功时稳定版有 2 次有效跳转，Beta 有 4 次。失败后不能再打开上次的链接。这些结果只证明离线行为，不证明线上发布状态。

## Windows ARM64 实机离线验收

见[实机准备、运行和报告判读](woa-device.md)。`npm run test:woa-device` 使用完整安装器验证安装、跨版本升级和卸载，并分别检查 WHPX 启动、受控超时后回退到 TCG。默认只预检，传入 `--run` 才安装。单包测试或仅能直接启动 TCG 的主机会报告未完成。

## 打包应用验收

构建后使用以下工具和参数：

| 工具 | 参数与用途 |
| --- | --- |
| `electron/audit-native-installer.js` | 安装包路径；解包并逐文件对照资源与来源回执 |
| `test/native/native-electron-live.cjs` | 应用 EXE、隔离 runtime manifest、`--packaged`；实际应用启动、登录入口、目录选择、诊断和合成播放 |
| `test/native/native-task-delete-live.cjs` | 隔离 manifest、实际服务 EXE；仅删记录、删除文件、空目录及失败重试 |

live 测试要求已构建的**隔离 runtime**，以及真实 AAC 输出夹具。测试会创建隔离资料，不使用安装后的个人会话。不要将联网发行 runtime 或用户资料直接作为测试夹具；Windows 测试目录应保持常规长度，见[兼容限制](../development/compatibility.md)。

安装器解包与隔离应用测试不等于实际覆盖安装测试。报告记录源码提交、输入与产物哈希、执行命令、跳过和未验证范围，不将测试总数写成永久保证。固定版本结果见[发布记录](../releases/1.0.0.md)。
