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

module.exports = { normalizeNativeArch, toNodeArch, qemuExecutable, artifactSuffix };
