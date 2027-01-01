'use strict';
// Local presentation only. No update query, download, profile access or installer launch.
(() => {
  const guide = document.getElementById('arm64-migration');
  const instructions = [
    '先确认已取得官方 ARM64 安装包（文件名以 -Setup-arm64.exe 结尾）并核对 SHA-256。没有安装包时请先保留现有版本。',
    '完全退出应用，备份整个 %APPDATA%\\AppleMusicDownloader-v2-test 文件夹。请勿删除或改名数据盘。',
    '在 Windows 设置的“已安装的应用”中卸载 x64 版，再用同一 Windows 用户安装 ARM64 版。请勿直接覆盖安装。',
    '启动后检查任务记录、下载目录和设置。ARM64 版使用独立数据盘，可能需要重新登录。',
  ];
  function createGuide() {
    const summary = document.createElement('summary');
    summary.setAttribute('aria-live', 'polite');
    const steps = document.createElement('ol');
    for (const instruction of instructions) {
      const step = document.createElement('li');
      step.textContent = instruction;
      steps.append(step);
    }
    guide.append(summary, steps);
    return summary;
  }
  let summary;
  window.renderArm64Migration = hint => {
    const failed = hint === 'guest_failed';
    if (!failed && hint !== 'recommended') {
      if (!guide.hidden) {
        guide.hidden = true;
        delete guide.dataset.hint;
      }
      return;
    }
    // Polling the same state must not undo an explicit expand/collapse.
    if (guide.dataset.hint === hint) return;
    summary ??= createGuide();
    guide.dataset.hint = hint;
    summary.textContent = failed
      ? 'x64 运行组件启动失败。建议在这台 ARM64 电脑上改用原生 ARM64 版'
      : '这台 ARM64 电脑正在仿真运行 x64 版。建议改用原生 ARM64 版，查看迁移步骤';
    guide.open = failed;
    guide.hidden = false;
  };
})();
