'use strict';
// Artifact-only cloud preview for the ARM64 build. This module never creates
// tags or GitHub Releases; release:native and release-cloud remain x64-only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const {VERSION} = require('./native-version');
const {hash, verifyGuestSources} = require('./native-package');
const {buildGuest, buildNativeRuntime} = require('./build-native-runtime');
const {sealGuestExport, verifyGuestExport} = require('./native-cloud-guest');

const GUEST_DIR = path.join(ROOT, '.artifacts/cloud-guest-arm64');
const EVIDENCE_FILE = path.join(ROOT, '.artifacts/native-arm64-preview-evidence.json');

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: ROOT, env: options.env || process.env, shell: false, windowsHide: true,
    encoding: options.encoding === undefined ? 'utf8' : options.encoding,
    stdio: options.stdio || (options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'),
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error('native_arm64_preview_command_failed');
  return result.stdout || '';
}

function sourceIdentity() {
  const head = run('git', ['rev-parse', 'HEAD'], {capture: true}).trim();
  if (!/^[a-f0-9]{40}$/.test(head) || (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== head)) throw new Error('native_arm64_preview_source_invalid');
  if (run('git', ['status', '--porcelain', '--untracked-files=normal'], {capture: true}).trim()) throw new Error('native_arm64_preview_source_dirty');
  return head;
}

function appendOutput(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  const content = Object.entries(values).map(([key, value]) => key + '=' + value + '\n').join('');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, content);
}

function arm64HostIdentity() {
  if (process.arch !== 'arm64') throw new Error('native_arm64_preview_host_arch_invalid');
  const goVersion = run('go', ['version'], {capture: true}).trim();
  if (!/ windows\/arm64$/.test(goVersion)) throw new Error('native_arm64_preview_go_arch_invalid');
  return {
    nodeVersion: process.version,
    nodeArchitecture: process.arch,
    goVersion,
    runnerName: process.env.RUNNER_NAME || null,
    runnerOs: process.env.RUNNER_OS || null,
    runnerArchitecture: process.env.RUNNER_ARCH || null,
    processorArchitecture: process.env.PROCESSOR_ARCHITECTURE || null,
  };
}

function writeEvidence(value) {
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), {recursive: true});
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(value, null, 2) + '\n');
}

function linux() {
  if (process.platform !== 'linux') throw new Error('native_arm64_preview_linux_required');
  if (fs.existsSync(GUEST_DIR)) throw new Error('native_arm64_preview_guest_output_exists');
  const commit = sourceIdentity();
  const output = buildGuest({output: GUEST_DIR, arch: 'arm64'});
  const receipt = sealGuestExport(output, commit, ROOT);
  appendOutput({guest_receipt_sha256: receipt});
  const result = {passed: true, phase: 'guest', architecture: 'arm64', commit, guestReceiptSHA256: receipt};
  process.stdout.write(JSON.stringify(result) + '\n');
}

function windows() {
  if (process.platform !== 'win32') throw new Error('native_arm64_preview_windows_required');
  const host = arm64HostIdentity();
  const commit = sourceIdentity();
  const receipt = process.env.AMDL_GUEST_RECEIPT_SHA256 || '';
  if (!/^[a-f0-9]{64}$/.test(receipt)) throw new Error('native_arm64_preview_guest_receipt_missing');
  if (!fs.existsSync(GUEST_DIR)) throw new Error('native_arm64_preview_guest_missing');
  const source = verifyGuestSources(GUEST_DIR, ROOT);
  if (source.architecture !== 'arm64') throw new Error('native_arm64_preview_guest_arch_invalid');
  verifyGuestExport(GUEST_DIR, commit, receipt, ROOT);

  const bundle = buildNativeRuntime({guestInput: GUEST_DIR, commit, receiptSHA256: receipt, arch: 'arm64', isolated: false});
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'bundle.json'), 'utf8'));
  if (manifest.architecture !== 'arm64' || manifest.isolated !== false) throw new Error('native_arm64_preview_bundle_invalid');

  // Boot a disposable copy with restricted networking before packaging.
  const smoke = JSON.parse(run(process.execPath, ['test/native/native-arm64-guest-smoke.cjs',
    bundle, '--qemu', path.join(bundle, manifest.qemu)], {capture: true}));
  if (smoke.passed !== true || !smoke.markers?.includes('lite_offline_ready')) throw new Error('native_arm64_preview_smoke_failed');

  const logDirectory = path.join(ROOT, '.artifacts/cloud-arm64-preview-' + crypto.randomUUID());
  fs.mkdirSync(logDirectory, {recursive: true});
  const logFile = path.join(logDirectory, 'installer.log');
  const descriptor = fs.openSync(logFile, 'wx');
  let built;
  try {
    const result = spawnSync(process.execPath, ['electron/dist-native.js'], {
      cwd: ROOT, shell: false, windowsHide: true,
      env: {...process.env, AMDL_NATIVE_BUNDLE: bundle, AMDL_PUBLIC_RELEASE: '0'},
      stdio: ['ignore', descriptor, descriptor],
    });
    if (result.error || result.status !== 0) throw new Error('native_arm64_preview_installer_build_failed');
  } catch (error) {
    process.stderr.write(fs.readFileSync(logFile, 'utf8').slice(-12000) + '\n');
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
  try { built = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).at(-1)); }
  catch { throw new Error('native_arm64_preview_installer_result_invalid'); }

  const installer = path.resolve(built.installer || '');
  const relative = path.relative(path.join(ROOT, '.artifacts/installers'), installer);
  const filename = 'AppleMusicDownloader-' + VERSION + '-Setup-arm64.exe';
  if (relative.startsWith('..') || path.isAbsolute(relative) || path.basename(installer) !== filename ||
      built.architecture !== 'arm64' || hash(installer) !== built.installerSHA256 ||
      fs.readFileSync(installer + '.sha256', 'utf8') !== built.installerSHA256 + '  ' + filename + '\n') throw new Error('native_arm64_preview_installer_invalid');
  const audited = require('./audit-native-installer').audit(installer);
  if (audited.architecture !== 'arm64' || audited.installerSHA256 !== built.installerSHA256) throw new Error('native_arm64_preview_audit_invalid');

  const evidence = {
    passed: true, preview: true, releaseCreated: false, version: VERSION, architecture: 'arm64', commit,
    host, offlineSmoke: {accelerator: 'tcg', seconds: smoke.seconds, markers: smoke.markers},
    guestReceiptSHA256: receipt, runtimeBundle: path.relative(ROOT, bundle).split(path.sep).join('/'),
    runtimeManifestSHA256: hash(path.join(bundle, 'bundle.json')), installer: filename,
    installerSHA256: built.installerSHA256, installerBytes: fs.statSync(installer).size,
    installerPath: path.relative(ROOT, installer).split(path.sep).join('/'),
    installerAudit: {architecture: audited.architecture, filesCompared: audited.filesCompared, resourceFiles: audited.resourceFiles, archiveSHA256: audited.archiveSHA256},
  };
  writeEvidence(evidence);
  process.stdout.write(JSON.stringify(evidence) + '\n');
}

const step = process.argv[2];
if (require.main === module) {
  try {
    if (process.argv.length !== 3 || !['linux', 'windows'].includes(step)) throw new Error('native_arm64_preview_arguments_invalid');
    if (step === 'linux') linux(); else windows();
  } catch (error) {
    process.stderr.write((/^native_[a-z0-9_-]+$/.test(error.message) ? error.message : 'native_arm64_preview_failed') + '\n');
    process.exitCode = 1;
  }
}
module.exports = {sourceIdentity};
