# Windows 11 ARM64 实机离线验收

用两个完整的 ARM64 NSIS 安装包，在同一个 Windows 测试用户下验证安装、覆盖升级、卸载和加速器切换。只提供当前包也可以运行，升级会明确记为未覆盖。**默认只做预检，添加 `--run` 才执行安装和卸载。**

[Beta Preview 的完整安装器与 TCG 验收](README.md#完整安装器与-tcg-验收)使用独立的托管运行器。报告中的 `mode: ci-tcg` 只覆盖直接 TCG 启动和安装生命周期。实机仍须完成 WHPX 和受控回退测试，实机脚本只检测到 TCG 时仍返回 `incomplete`。

## 获取配套升级验收包

在同一次 **Native ARM64 Beta Preview** 运行中下载 `native-arm64-offline-upgrade`。它保留 7 天，内含以 `WoA-offline-TEST-ONLY-` 开头的 ZIP 和同名 `.zip.sha256`。原有 `native-arm64-beta-preview` 仍单独提供当前版本。请先核对工作流、源码提交和产物来源，再解开 Actions 外层压缩包。进入解出的目录，执行以下命令核对内层 ZIP。

```powershell
$zip = (Get-Item -Path '.\WoA-offline-TEST-ONLY-*.zip').FullName
$sha = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
if ((Get-Content -LiteralPath "$zip.sha256" -Raw).Trim() -ne ($sha + '  ' + [IO.Path]::GetFileName($zip))) { throw 'ZIP 校验失败' }
```

将内层 ZIP 的 `device-input` 目录解到匹配提交的仓库 `.artifacts` 下。已有同名目录时先单独保存，避免混用两轮的文件。核对 `woa-upgrade-baseline.json` 的 `sourceCommit`、两版哈希和 `native-arm64-preview-evidence.json` 的目标哈希，再使用下文的预检和实机命令。

基线与当前包来自同一提交。脚本仅在导出的临时源码副本中调整版本和安装说明，重新编译后端与服务，复用已核验的运行时及音频工具。例如 `1.1.0-beta.2` 会配套生成 `1.1.0-beta.1`。这是离线测试专用的完整 NSIS 包，能用于验证覆盖升级和测试数据保留，不能证明真实历史版本特有的数据迁移兼容性。两版共用安装 GUID，请勿在日常账号下安装、登录或分发。

### 在 Windows 开发机上重新生成

准备与目标预览对应的 Git 提交、Node.js 22 和 Go 1.25.0。在仓库根目录完成 `npm.cmd ci`，将可信的原始 `native-arm64-beta-preview` 产物解到 `.artifacts\preview-input`，保留其证据文件和 `installers` 子目录。Windows x64 或 ARM64 均可构建。首次准备构建工具、Electron 和 Go 模块可能需要联网，实机验收阶段保持离线。

```powershell
npm.cmd run package:woa-upgrade -- --preview ".\.artifacts\preview-input"
```

同一次 CI 生成的预览证据直接位于 `.artifacts` 下，使用 `npm run package:woa-upgrade` 即可。输出位于 `.artifacts/woa-upgrade/pair-*/`，以命令末尾打印的路径和 SHA-256 为准。每轮使用独立目录，不改工作树版本和已有的 `device-input`。脚本核对当前提交、无账号启动证据、两版 EXE 和应用版本、ARM64 二进制、运行时清单及校验文件，解包比对基线和最终 ZIP。该步骤不会运行安装器，也不代表 WHPX、TCG 或安装生命周期已在实机通过。

## 先准备测试机

1. 使用物理 Windows 11 ARM64 设备、独立的本地标准用户和交互桌面。使用原生 ARM64 Node.js 22（22.12 以上）和 Go 1.25.0。不要在日常账号下运行，也不要以管理员身份运行。建议用本地短路径存放源码，预留足够空间给安装目录、两套运行时副本和 Go 缓存。
2. 要完整验证 WHPX，使用支持该功能的系统和硬件，事先确认“Windows 虚拟机监控程序平台”（Windows Hypervisor Platform）已启用并重启。同一轮测试不必切换系统功能。脚本不修改虚拟化、固件、防火墙或执行策略。
3. 准备与目标版本相符的 WoA 源码，包含本验收脚本。准备可信的 `AppleMusicDownloader-<版本>-Setup-arm64.exe` 和同目录的 `.exe.sha256`，保持原始文件名。可以用解压后的 Beta Preview 产物。先独立核对来源和构建证据里的 `installerSHA256`，同目录的校验文件只能检测内容是否一致。
4. 完整升级需要更低版本的 ARM64 全量安装包和对应校验文件。两版应使用相同的安装 GUID、Electron 45、兼容的 ARM64 运行时及隔离启动参数。目标包版本必须等于当前源码的 `package.json` 版本。相同版本重装、同一文件改名、降级和合成应用都不能证明升级成功。

在测试用户下打开 PowerShell，进入仓库根目录。首次准备可联网，后续验收不需要联网。请在同一个 Windows 用户和 Go 模块缓存下执行以下命令。

```powershell
node -p "process.platform + ' ' + process.arch"
go env GOHOSTOS GOHOSTARCH GOOS GOARCH
npm.cmd ci --no-audit --no-fund
go -C .\apple-music-downloader list -mod=readonly -deps -test ./internal/nativeruntime > $null
```

Node 应显示 `win32 arm64`，Go 宿主和目标均为 `windows/arm64`。依赖准备完成后断开外网，保留本机回环通信。脚本关闭 Go 模块下载和自动工具链切换。测试无需 Docker、WSL、系统 QEMU 或 Apple 账号。

## 一条命令运行

把每个版本的 EXE 和校验文件分别放入仓库下的 `.artifacts\device-input\current` 和 `.artifacts\device-input\baseline`。每个目录只放一对文件。也可以直接把下方变量改成各自的绝对路径。

```powershell
$current = (Get-Item -Path '.\.artifacts\device-input\current\AppleMusicDownloader-*-Setup-arm64.exe').FullName
$old = (Get-Item -Path '.\.artifacts\device-input\baseline\AppleMusicDownloader-*-Setup-arm64.exe').FullName
npm.cmd run test:woa-device -- --installer "$current" --baseline "$old" --run
$LASTEXITCODE
```

去掉 `--run` 可以先检查系统、安装冲突、文件校验和离线依赖。预检不会安装程序、启动虚拟机或确认 WHPX 可用。若手头只有当前包，设置上面的 `$current` 后可单独执行以下命令。

```powershell
npm.cmd run test:woa-device -- --installer "$current" --run
```

运行中会出现真实应用窗口。无需操作，看到登录框也不要填写任何内容。不要同时安装其他版本或手动打开应用。脚本会以当前用户在 `.tmp-v2-native\woa-device-…\installed` 静默安装，Windows 会临时出现应用注册和快捷方式。

## 看懂验收结果

每次 `--run` 在 `.artifacts/woa-device/<运行 ID>.json` 写入独立报告。安装前先记录工作目录和 `running`，结束后更新最终状态。若报告仍为 `running`，说明验收尚未结束或被中断。只分享该 JSON，避免分享临时资料、运行时磁盘、原始日志和截图。

| 退出码 | 报告状态 | 含义 |
| --- | --- | --- |
| 0 | `passed` | 两版安装启动、数据保留、WHPX、受控回退和卸载均通过 |
| 0 | `preflight_ok` | 仅预检成功，控制台显示 `passed=false` |
| 2 | `incomplete` | 省略了基线包，或宿主不提供 WHPX，只能验证直接使用 TCG |
| 1 | `failed` | 检查失败或清理异常。先查看 `failedStage`、`failure` 和 `cleanupFailure` |

- **安装与升级**。两次均从安装目录启动实际 EXE，核对当前用户的注册路径、版本、卸载程序、ARM64 二进制、ASAR 和运行时清单。目标版本还会执行完整的 `verifyPackage`。使用经重新计算哈希的隔离副本和同一份临时用户资料，确认主窗口可见、AArch64 Guest 就绪且处于 `needs_login`。升级前后及卸载后检查合成标记、数据盘文件标识与大小，以及 `jobs.db` 的文件标识。可接受历史 ARM64 基线的 `data.img` 或新安装的 `data-arm64.img`，同一轮不得换盘。

  同版本完整安装器的[双向卸载重装](README.md#x64-与-arm64-双向卸载重装)由 Beta Preview 的两组托管任务验收。旧版数据盘和异常盘另由 Go 离线回归覆盖。在 `apple-music-downloader` 目录执行 `go test -count=1 -run '^TestDataDisk' ./internal/nativeruntime`，使用合成磁盘头和临时 SQLite 数据库检查 x64、ARM64 互切及切回、异常盘拦截、任务与下载设置保留。该测试不运行安装器或真实来宾系统。
- **WHPX 与回退**。`launches` 记录安装版的实际加速器。目标应用应直接以 WHPX 启动。`acceleration.boots` 记录 Go 测试使用目标包 QEMU 和 Guest 的两次实测。第一次要求 WHPX 就绪，第二次仅暂停测试中的 WHPX 虚拟机，触发 `native_guest_not_ready`，由控制器重新使用同一数据盘、更换控制凭据并以 TCG 启动。两次都要报告 AArch64 和未登录状态。直接使用 TCG、测试跳过、缺少启动记录均不算回退通过。
- **卸载**。只调用本次安装目录中经过注册信息核对的卸载程序。确认安装目录、注册项和快捷方式消失，临时资料和数据盘仍保留，然后清理本轮临时资料。验收不读写已有账号资料，也不覆盖真实登录、下载或播放。

## 中断或失败

- `woa_clean_windows_user_required` 表示已有相关安装、资料、快捷方式或进程。请换干净的本地测试用户，不要删除原有数据。若是 `woa_inventory_failed`，检查 Windows PowerShell 能否按现有策略运行仓库里的 `test/native/woa-install-state.ps1`，以及本机 CIM 是否可用。
- `woa_offline_dependencies_failed` 表示测试依赖不齐，先回到准备步骤。`woa_whpx_boot_failed` 或 `woa_tcg_fallback_failed` 需要分别核查硬件加速或回退。不要关闭 WHPX 来代替超时回退测试。
- 如果异常发生在安装后，脚本会在可确认归属时尝试卸载。遇到 `ownership_unconfirmed`、`cleanupFailure` 或中途断电，先关闭测试应用，核对本次工作目录、当前用户的安装位置和版本。只有确认属于本轮时才通过 Windows“已安装的应用”卸载测试实例。不要直接删除安装目录或改注册表。若遗留 `.tmp-v2-native\woa-device.lock`，确认没有其他验收进程且本轮残留已处理后，再移除这一锁文件。
