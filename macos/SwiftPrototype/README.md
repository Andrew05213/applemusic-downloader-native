# AMDL · SwiftUI 第一阶段原型

适用于 Apple Silicon、macOS 15 及以上、Xcode 16 及以上。这个独立 Swift 包用于验证两个问题。

- Swift 能否启动现有 `amdl-service`，等到 ARM64 guest 报告就绪，再通过关闭标准输入让服务退出。
- AVPlayer 能否直接消费从 Go 合成测试样本生成的本地 fMP4 分片列表，完成播放、暂停和双向定位。

## 在 Mac 上运行

1. 使用可信的 `AppleMusicDownloader-1.0.5-macOS-arm64-guest-4.4.dmg`，核对配套 SHA-256，挂载后从磁盘映像读取应用即可。无需启动或覆盖已安装的 Electron 应用。旧的 `trial-2.1` 没有 ARM64 guest。
2. 在终端进入本文件所在的目录。如果使用原型源码 ZIP，目录内已有 `AudioFixture/`。直接从仓库运行时还需要 Python 3、Go 1.25 和项目 Go 依赖，脚本调用原包的 FFmpeg 和仓库既有的 Go 测试生成样本。
3. 在已登录桌面的 Mac 上执行下列命令。如果磁盘映像挂载点不同，请传入实际应用的绝对路径。

```bash
APP="/Volumes/AMDL Mac Trial/Apple Music Downloader Native.app"
bash run.sh --smoke "$APP"
```

脚本先验证原应用的签名，再运行 Swift 单元测试，生成独立的临时签名应用。它从原包复制 Go 工具、运行时与声明文件，不包含 Electron、网页或用户资料。不会修改源应用。每次操作都会生成独立的 `.build/probe.*/` 目录，内有原型应用和自动测试的 `smoke.json`。控制台会输出绝对路径。自动测试静音，只有全部通过才返回 0。原型仅供本机试验，未公证。

要交互使用，可以打开刚才生成的 `AMDL Prototype.app`，或者运行以下命令重新生成并打开。

```bash
bash run.sh "$APP"
```

手动检查时先将播放音量调低。窗口上半部控制 Go 服务，显示 guest 架构、实际加速器、回退原因、启动用时和退出码。下半部可独立播放 440 Hz 测试音，彩条表示已提供过的分片，和当前播放进度分别显示。可进行前后拖动、暂停、恢复和重载。

## 查看验收结果

- `passed` 应为 true，`errors` 应为空。若编译、签名或 XCTest 失败，脚本在生成报告前终止。
- `playback` 需要完成静音起播、暂停、定位到 11 秒再回到 5 秒、播放到结束。要求实际读取初始化数据和至少三个不同分片。播放器可以按需预读或跳段。自动测试只检查播放器时间轴，不测扬声器声音。
- `serviceCycles` 应有两条。每轮使用全新临时目录和随机本机端口。握手成功后还要等到 `ready`、`aarch64`、`needs_login`，退出码应为 0。记录 `readyMS`、`accelerator` 和存在时的 `acceleratorFallback`。TCG 回退允许通过，不等于通过 HVF 硬件验证。启动超时或强制退出会让测试失败。
- 可在退出应用后用活动监视器核查本次原型启动的服务及 QEMU 是否退出。不要终止其他应用持有的进程。

## 范围

- 服务版本固定为 1.0.5。启动时仅在进程私有管道传递本机 API 凭据，只轮询状态。没有登录、下载、商业音频或个人资料迁移。原 guest 保持原有的网络配置。原型不触碰 Electron 的资料目录。
- `fixture.py` 将 FFmpeg 生成的测试音交给 `TestStreamGeneratedAACFixture`。原型仅携带 `receipt.json`、`init.mp4` 和 `segment-*.m4s`。AVPlayer 从绑定 127.0.0.1 随机端口的 Swift 服务读取临时 HLS 列表和独立片段。仅接受零时间偏移的本地合成样本，不接受任意文件路径。
- 两项测试各自独立。通过不代表已接通真实曲目接口、验证非零偏移、切歌并发或真实账号。FFmpeg 参考解码成功也不能替代 Mac 上的 AVPlayer 测试。
