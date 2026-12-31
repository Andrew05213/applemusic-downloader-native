'use strict';

// Normalize the two architectures supported by the native Windows package.
// Go uses amd64/arm64, while Electron, Node and electron-builder use x64/arm64.
function normalizeNativeArch(value = process.arch) {
  const raw = String(value || '').toLowerCase();
  if (raw === 'x64' || raw === 'amd64' || raw === 'x86_64') return 'amd64';
  if (raw === 'arm64' || raw === 'aarch64') return 'arm64';
  throw new Error('native_arch_unsupported');
}

function toNodeArch(arch = process.arch) {
  return normalizeNativeArch(arch) === 'amd64' ? 'x64' : 'arm64';
}

function qemuExecutable(arch = process.arch) {
  return normalizeNativeArch(arch) === 'arm64' ? 'qemu-system-aarch64.exe' : 'qemu-system-x86_64.exe';
}

function artifactSuffix(arch = process.arch) {
  return normalizeNativeArch(arch) === 'arm64' ? '-arm64' : '';
}

// The process architecture still selects updates and runtime assets. Only
// Electron's native translation check can opt a Windows x64 app into guidance.
function isX64OnArm64(app, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') return false;
  try { return app.runningUnderARM64Translation === true; }
  catch { return false; }
}

function migrationHint(x64OnArm64, session) {
  if (!x64OnArm64) return {};
  const failed = session?.state === 'runtime_unavailable' && session.stage === 'runtime_boot' &&
    ['native_guest_exited', 'native_guest_not_ready', 'native_process_start_failed'].includes(session.code);
  return {arm64Migration: failed ? 'guest_failed' : 'recommended'};
}

module.exports = { normalizeNativeArch, toNodeArch, qemuExecutable, artifactSuffix, isX64OnArm64, migrationHint };
