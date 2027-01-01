'use strict';
// Artifact-only cloud preview for the ARM64 build. This module never creates
// tags or GitHub Releases; release:native and release-cloud remain x64-only.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const {VERSION} = require('./native-version');
const {hash, copyTree, verifyGuestSources} = require('./native-package');
const {buildGuest, buildNativeRuntime, makeManifest} = require('./build-native-runtime');
const {sealGuestExport, verifyGuestExport} = require('./native-cloud-guest');

const {artifactSuffix, toNodeArch} = require('./native-arch');
const guestDirectory = arch => path.join(ROOT, '.artifacts/cloud-guest-' + arch);

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: ROOT, env: options.env || process.env, shell: false, windowsHide: true,
    encoding: options.encoding === undefined ? 'utf8' : options.encoding,
    stdio: options.stdio || (options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'),
    maxBuffer: 16 * 1024 * 1024, timeout: options.timeout,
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
  const EVIDENCE_FILE = path.join(ROOT, '.artifacts/native-' + value.architecture + '-preview-evidence.json');
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), {recursive: true});
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
  appendOutput({proof_sha256: hash(EVIDENCE_FILE)});
}

function linux(arch) {
  const guest = guestDirectory(arch);
  if (process.platform !== 'linux') throw new Error('native_arm64_preview_linux_required');
  if (fs.existsSync(guest)) throw new Error('native_arm64_preview_guest_output_exists');
  const commit = sourceIdentity();
  const output = buildGuest({output: guest, arch});
  const receipt = sealGuestExport(output, commit, ROOT);
  appendOutput({guest_receipt_sha256: receipt});
  const result = {passed: true, phase: 'guest', architecture: arch, commit, guestReceiptSHA256: receipt};
  process.stdout.write(JSON.stringify(result) + '\n');
}

// Only the network mode may change. Rehash the copy against the installer
// manifest to verify every guest file, blank disk and QEMU DLL.
function isolatedRuntime(runtime, destination, expectedHash, arch = 'arm64') {
  const file = path.join(runtime, 'bundle.json');
  if (hash(file) !== expectedHash) throw new Error('native_arm64_preview_manifest_changed');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.architecture !== arch || manifest.controlProtocol !== 1 || manifest.isolated !== false) {
    throw new Error('native_arm64_preview_bundle_invalid');
  }
  fs.mkdirSync(destination);
  for (const name of ['guest', 'qemu', 'notices']) copyTree(path.join(runtime, name), path.join(destination, name));
  const offline = makeManifest(destination, {arch, isolated: true});
  if (JSON.stringify(offline) !== JSON.stringify({...manifest, isolated: true})) throw new Error('native_arm64_preview_payload_changed');
  const target = path.join(destination, 'bundle.json');
  fs.writeFileSync(target, JSON.stringify(offline, null, 2) + '\n', {flag: 'wx'});
  return target;
}

function packagedEvidence(result, expectedVersion = VERSION, arch = 'arm64') {
  if (result?.scope !== 'real-electron-native-entry-isolated' || result.localVersion !== expectedVersion) {
    throw new Error('native_arm64_preview_packaged_smoke_failed');
  }
  return verifiedSmoke(result, arch);
}

function verifiedSmoke(result, arch = 'arm64') {
  const guest = arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (result?.passed !== true || result.startupOnly !== true || result.electronArchitecture !== toNodeArch(arch) ||
      result.packagedIdentityVerified !== true || result.isolatedProfileVerified !== true ||
      result.visibleMainAndStartupTraceVerified !== true || result.automaticUnifiedLogin !== true ||
      result.runtimePhase !== 'ready' || result.guestMachine !== guest || !['tcg', 'whpx'].includes(result.accelerator) ||
      result.sessionState !== 'needs_login' || result.realAccountsUsed !== 0 || result.mediaRequestsAttempted !== 0) {
    throw new Error('native_arm64_preview_packaged_smoke_failed');
  }
  // Do not export fixture paths, screenshots, diagnostics or raw IPC responses.
  return {
    passed: true, startupOnly: true, packagedIdentityVerified: true, isolatedProfileVerified: true,
    visibleMainAndStartupTraceVerified: true, automaticUnifiedLogin: true,
    electronArchitecture: result.electronArchitecture, guestMachine: result.guestMachine, accelerator: result.accelerator,
    runtimePhase: result.runtimePhase, sessionState: result.sessionState, realAccountsUsed: 0, mediaRequestsAttempted: 0,
  };
}

function smokePackagedApp(audited, runner = run) {
  const base = path.join(ROOT, '.tmp-v2-native');
  fs.mkdirSync(base, {recursive: true});
  const work = fs.mkdtempSync(path.join(base, 'woa-'));
  try {
    const executable = path.join(audited.payload, require('../electron-builder.native.cjs').productName + '.exe');
    const manifest = isolatedRuntime(path.join(audited.payload, 'resources/native-runtime'),
      path.join(work, 'runtime'), audited.runtimeManifestSHA256);
    const env = {...process.env, TEMP: work, TMP: work, TMPDIR: work};
    delete env.AMDL_STREAM_OUTPUT;
    const output = runner(process.execPath, ['test/native/native-electron-live.cjs', executable, manifest,
      '--packaged', '--startup-only'], {env, capture: true, timeout: 240000});
    return packagedEvidence(JSON.parse(output.trim().split(/\r?\n/).at(-1)));
  } finally {
    fs.rmSync(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}

function prepareWindowsRuntime(arch) {
  const guest = guestDirectory(arch);
  const arm = arch === 'arm64';
  if (process.platform !== 'win32') throw new Error('native_arm64_preview_windows_required');
  if (process.arch !== toNodeArch(arch)) throw new Error('native_preview_arch_mismatch');
  const host = arm ? arm64HostIdentity() : {nodeArchitecture: process.arch};
  const commit = sourceIdentity();
  const receipt = process.env.AMDL_GUEST_RECEIPT_SHA256 || '';
  if (!/^[a-f0-9]{64}$/.test(receipt)) throw new Error('native_arm64_preview_guest_receipt_missing');
  if (!fs.existsSync(guest)) throw new Error('native_arm64_preview_guest_missing');
  const source = verifyGuestSources(guest, ROOT);
  if (source.architecture !== arch) throw new Error('native_arm64_preview_guest_arch_invalid');
  verifyGuestExport(guest, commit, receipt, ROOT);

  const bundle = buildNativeRuntime({guestInput: guest, commit, receiptSHA256: receipt, arch, isolated: false});
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'bundle.json'), 'utf8'));
  if (manifest.architecture !== arch || manifest.isolated !== false) throw new Error('native_arm64_preview_bundle_invalid');

  return {arm, host, commit, receipt, bundle, manifest};
}

function windows(arch) {
  const {arm, host, commit, receipt, bundle, manifest} = prepareWindowsRuntime(arch);
  // The x64 installer is exercised on native x64 and in both WoA round trips.
  let offlineSmoke;
  if (arm) {
    // Boot a disposable copy with restricted networking before packaging.
    const smoke = JSON.parse(run(process.execPath, ['test/native/native-arm64-guest-smoke.cjs',
      bundle, '--qemu', path.join(bundle, manifest.qemu)], {capture: true}));
    if (smoke.passed !== true || !smoke.markers?.includes('lite_offline_ready')) throw new Error('native_arm64_preview_smoke_failed');
    offlineSmoke = {accelerator: 'tcg', seconds: smoke.seconds, markers: smoke.markers};
  }

  const logDirectory = path.join(ROOT, '.artifacts/cloud-arm64-preview-' + crypto.randomUUID());
  fs.mkdirSync(logDirectory, {recursive: true});
  const logFile = path.join(logDirectory, 'installer.log');
  const distribution = process.env.AMDL_DUAL_BUILD === '1';
  if (distribution && (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      process.env.GITHUB_WORKFLOW !== 'Native Dual Windows Release' || process.env.GITHUB_REF !== 'refs/heads/main' ||
      require('../native-runtime/release-policy.json').publicReleaseAllowed !== true)) throw Error('native_dual_mode_invalid');
  const descriptor = fs.openSync(logFile, 'wx');
  let built;
  try {
    const result = spawnSync(process.execPath, ['electron/dist-native.js'], {
      cwd: ROOT, shell: false, windowsHide: true,
      env: {...process.env, AMDL_NATIVE_BUNDLE: bundle, AMDL_PUBLIC_RELEASE: distribution ? '1' : '0'},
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
  const filename = 'AppleMusicDownloader-' + VERSION + '-Setup' + artifactSuffix(arch) + '.exe';
  if (relative.startsWith('..') || path.isAbsolute(relative) || path.basename(installer) !== filename ||
      built.architecture !== arch || hash(installer) !== built.installerSHA256 ||
      fs.readFileSync(installer + '.sha256', 'utf8') !== built.installerSHA256 + '  ' + filename + '\n') throw new Error('native_arm64_preview_installer_invalid');
  const audited = require('./audit-native-installer').audit(installer);
  if (audited.architecture !== arch || audited.installerSHA256 !== built.installerSHA256) throw new Error('native_arm64_preview_audit_invalid');

  if (built.privateDistributionOnly !== !distribution) throw Error('native_dual_distribution_mismatch');
  const packagedSmoke = arm ? smokePackagedApp(audited) : undefined;
  const materialsSHA256 = require('../native-runtime/windows-materials').generate(audited, commit);
  const evidence = {
    materialsSHA256, passed: true, preview: true, releaseCreated: false, version: VERSION, architecture: arch, commit, packagedSmoke,
    host, offlineSmoke, distribution,
    guestReceiptSHA256: receipt, runtimeBundle: path.relative(ROOT, bundle).split(path.sep).join('/'),
    runtimeManifestSHA256: audited.runtimeManifestSHA256, installer: filename,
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
    if (process.argv.length !== 3 || !['linux', 'windows', 'linux-x64', 'windows-x64'].includes(step)) throw new Error('native_arm64_preview_arguments_invalid');
    const arch = step.endsWith('-x64') ? 'amd64' : 'arm64';
    if (step.startsWith('linux')) linux(arch); else windows(arch);
  } catch (error) {
    process.stderr.write((/^(?:native|go_license|qemu_inventory)_[a-z0-9_-]+$/.test(error.message) ? error.message : 'native_arm64_preview_failed') + '\n');
    process.exitCode = 1;
  }
}
module.exports = {prepareWindowsRuntime, sourceIdentity, smokePackagedApp, isolatedRuntime, packagedEvidence, verifiedSmoke};
