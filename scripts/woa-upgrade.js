'use strict';

// Build a lower-version NSIS package from the preview commit, never in the checkout.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {parseArgs, isDeepStrictEqual} = require('node:util');
const semver = require('semver');
const {ROOT, hash, copyTree, walk, verifyBundleSources} = require('../electron/native-package');
const {VERSION} = require('../electron/native-version');
const {isolatedRuntime, verifiedSmoke} = require('../electron/native-cloud-arm64-preview');
const {packages} = require('../test/native/woa-device.cjs');
const evidenceName = 'native-arm64-preview-evidence.json';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const filename = version => 'AppleMusicDownloader-' + version + '-Setup-arm64.exe';
function check(condition, reason) {
  if (!condition) throw new Error('woa_upgrade_' + reason);
}

function lowerVersion(version) {
  const v = semver.parse(version);
  check(v && /^1\.[01]\.\d+(?:-beta\.[1-9]\d*)?$/.test(version), 'version_invalid');
  const base = v.major + '.' + v.minor + '.' + v.patch;
  if (!v.prerelease.length) return base + '-beta.1';
  if (v.prerelease[1] > 1) return base + '-beta.' + (v.prerelease[1] - 1);
  if (v.patch > 0) return v.major + '.' + v.minor + '.' + (v.patch - 1);
  check(v.minor > 0, 'no_lower_version');
  return '1.0.0';
}

function previewInput(dir, commit) {
  const version = VERSION;
  const proof = read(path.join(dir, evidenceName));
  const name = filename(version);
  const relative = proof.installerPath;
  check(/^[a-f0-9]{40}$/.test(commit) && proof.commit === commit && proof.version === version &&
    proof.passed === true && proof.preview === true && proof.releaseCreated === false &&
    proof.architecture === 'arm64' && proof.host?.nodeArchitecture === 'arm64' &&
    proof.installerAudit?.architecture === 'arm64' && proof.installerAudit.filesCompared > 0 &&
    /^[a-f0-9]{64}$/.test(proof.installerAudit.archiveSHA256) &&
    Array.isArray(proof.offlineSmoke?.markers) && proof.offlineSmoke.markers.includes('lite_offline_ready') &&
    /^[a-f0-9]{64}$/.test(proof.runtimeManifestSHA256), 'preview_invalid');
  proof.packagedSmoke = verifiedSmoke(proof.packagedSmoke);
  const prefix = '.artifacts/installers/' + version + '-';
  check(proof.installer === name && typeof relative === 'string' && relative.startsWith(prefix) &&
    relative.endsWith('/' + name) && /^[a-f0-9-]{36}$/.test(relative.slice(prefix.length, -name.length - 1)),
    'installer_path_invalid');
  const installer = path.join(dir, relative.slice('.artifacts/'.length));
  const [current] = packages({installer});
  check(current.sha256 === proof.installerSHA256 && fs.statSync(installer).size === proof.installerBytes, 'preview_hash_invalid');
  return {proof, installer};
}

function stageVersion(stage, version, lower, commit) {
  const pkg = path.join(stage, 'package.json');
  const lock = path.join(stage, 'package-lock.json');
  const manifest = read(pkg), pinned = read(lock);
  check(manifest.version === version && pinned.version === version && pinned.packages[''].version === version &&
    semver.lt(lower, version), 'stage_version_invalid');
  manifest.version = pinned.version = pinned.packages[''].version = lower;
  write(pkg, manifest);
  write(lock, pinned);
  const notice = path.join(stage, 'NATIVE-LOCAL-NOTICE.md');
  fs.writeFileSync(notice, '# WoA OFFLINE UPGRADE TEST ONLY\n\n仅供 WoA 离线升级验收。基于 ' +
    commit.slice(0, 7) + ' 重新构建，非历史发行版。请勿登录、分发或用于日常下载。\n\n' + fs.readFileSync(notice, 'utf8'));
}

function run(tool, args, cwd = ROOT, env = process.env) {
  return execFileSync(tool, args, {cwd, env, windowsHide: true, encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit']}).trim();
}

function unpackTarget(seven, work, installer, proof) {
  const outer = path.join(work, 'outer');
  const payload = path.join(work, 'target');
  run(seven, ['x', '-y', '-o' + outer, installer]);
  const {archive} = require('../electron/audit-native-installer').selectPayload(outer);
  check(archive && path.basename(archive) === 'app-arm64.7z', 'payload_invalid');
  run(seven, ['x', '-y', '-o' + payload, archive]);
  const verified = require('../electron/verify-native-package').verifyPackage(payload);
  check(verified.architecture === 'arm64' && verified.archiveSHA256 === proof.installerAudit.archiveSHA256 &&
    verified.runtimeManifestSHA256 === proof.runtimeManifestSHA256, 'target_invalid');
  return payload;
}

function checkPayload(payload, installer, version, digest, work) {
  const app = path.join(payload, require('../electron-builder.native.cjs').productName + '.exe');
  for (const file of [installer, app]) {
    const actual = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:WOA_VERSION_FILE).FileVersion'],
    ROOT, {...process.env, WOA_VERSION_FILE: file});
    check(actual === version, 'file_version_invalid');
  }
  const resources = path.join(payload, 'resources');
  for (const binary of ['amdl-desktop.exe', 'amdl-service.exe']) {
    check(fs.readFileSync(path.join(resources, 'bin', binary)).includes(version + '\0'), 'binary_version_invalid');
  }
  const runtime = path.join(resources, 'native-runtime');
  check(verifyBundleSources(runtime).architecture === 'arm64', 'bundle_invalid');
  isolatedRuntime(runtime, path.join(work, 'offline-' + version), digest);
  return runtime;
}

function buildBaseline(work, seven, proof, lower, payload, bundle) {
  const stage = path.join(work, 'src');
  const source = path.join(work, 'source.zip');
  run('git', ['archive', '--format=zip', '--output=' + source, proof.commit, '--',
    'apple-music-downloader', 'appliance', 'electron', 'native-runtime', 'scripts', 'src', 'third-party-licenses',
    'web', 'package.json', 'package-lock.json', 'electron-builder.native.cjs', 'LICENSE', 'NOTICE', 'NATIVE-LOCAL-NOTICE.md']);
  run(seven, ['x', '-y', '-o' + stage, source]);
  stageVersion(stage, proof.version, lower, proof.commit);
  const env = {...process.env, AMDL_NATIVE_ARCH: 'arm64', AMDL_NATIVE_BUNDLE: bundle, AMDL_PUBLIC_RELEASE: '0',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false', ELECTRON_SKIP_BINARY_DOWNLOAD: '1', GOTOOLCHAIN: 'local', GOWORK: 'off'};
  for (const key of Object.keys(env)) if (/^(WIN_)?CSC_(LINK|KEY_PASSWORD)$/i.test(key)) delete env[key];
  check(env.npm_execpath, 'use_npm_run');
  const npmCache = env.npm_config_cache || path.join(ROOT, '.tmp-v2-native/development/npm-cache');
  run(process.execPath, [env.npm_execpath, 'ci', '--offline', '--cache', npmCache, '--no-audit', '--no-fund'], stage, env);
  const config = require(path.join(stage, 'electron-builder.native.cjs'));
  const current = require('../electron-builder.native.cjs');
  check(config.appId === current.appId && config.nsis.guid === current.nsis.guid &&
    config.electronVersion === current.electronVersion && config.nsis.perMachine === false &&
    config.publish === null, 'identity_mismatch');
  copyTree(path.join(payload, 'resources/bin/audio-tools'), path.join(stage, 'electron/bin/audio-tools'));
  // The staged tool loaders recheck their own pins. Keep all writable caches separate.
  const cache = path.join(stage, '.tmp-v2-native');
  copyTree(path.dirname(seven), path.join(cache, 'build-tools', path.basename(path.dirname(seven))));
  for (const subdir of ['builder-cache/nsis', 'builder-cache/winCodeSign', 'development/electron-cache']) {
    const dir = path.join(ROOT, '.tmp-v2-native', subdir);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir, {recursive: true})) {
      if (!file.endsWith('.7z') && !file.endsWith('-win32-arm64.zip')) continue;
      const dest = path.join(cache, subdir, file);
      fs.mkdirSync(path.dirname(dest), {recursive: true});
      fs.copyFileSync(path.join(dir, file), dest);
    }
  }
  console.log('Packaging the staged ARM64 application and auditing its NSIS payload');
  const log = run(process.execPath, ['electron/dist-native.js'], stage, env);
  const built = JSON.parse(log.split(/\r?\n/).at(-1));
  check(built.privateDistributionOnly && built.architecture === 'arm64' && built.version === lower &&
    path.basename(built.installer) === filename(lower), 'build_invalid');
  const audit = require(path.join(stage, 'electron/audit-native-installer.js')).audit(built.installer);
  check(audit.passed && audit.version === lower && audit.architecture === 'arm64' && audit.filesCompared > 0 &&
    audit.installerSHA256 === built.installerSHA256 && audit.runtimeManifestSHA256 === proof.runtimeManifestSHA256,
    'baseline_audit_invalid');
  checkPayload(audit.payload, built.installer, lower, proof.runtimeManifestSHA256, work);
  return {installer: built.installer, audit, guid: config.nsis.guid};
}

function assemble(dir, preview, baseline) {
  const {proof, installer} = preview;
  const {audit, guid} = baseline;
  const files = [];
  for (const [name, file] of [['baseline', baseline.installer], ['current', installer]]) {
    const output = path.join(dir, name, path.basename(file));
    fs.mkdirSync(path.dirname(output), {recursive: true});
    for (const suffix of ['', '.sha256']) fs.copyFileSync(file + suffix, output + suffix, fs.constants.COPYFILE_EXCL);
    files.push(output);
  }
  const [old, current] = packages({baseline: files[0], installer: files[1]});
  check(old.sha256 === audit.installerSHA256 && current.sha256 === proof.installerSHA256, 'pair_invalid');
  write(path.join(dir, evidenceName), proof);
  write(path.join(dir, 'woa-upgrade-baseline.json'), {
    schemaVersion: 1, offlineUpgradeTestOnly: true, historicalRelease: false, deviceTestRun: false,
    sourceCommit: proof.commit, sourceVersion: proof.version, architecture: 'arm64', nsisGuid: guid,
    electronVersion: audit.electronVersion, runtimeManifestSHA256: proof.runtimeManifestSHA256,
    baseline: {version: old.version, installer: path.basename(files[0]), installerSHA256: old.sha256,
      installerBytes: fs.statSync(files[0]).size, filesCompared: audit.filesCompared, archiveSHA256: audit.archiveSHA256,
      applicationSHA256: audit.applicationSHA256, backendSHA256: audit.backendSHA256},
    target: {version: current.version, installer: proof.installer, installerSHA256: current.sha256, installerBytes: proof.installerBytes},
  });
  fs.writeFileSync(path.join(dir, 'README.md'), [
    '# WoA 离线升级验收专用', '',
    old.version + ' → ' + current.version + '，源码提交 ' + proof.commit + '。',
    '基线为同一提交的低版本重建包，仅用于检查升级机制与测试数据保留，不能证明历史数据迁移兼容性。请勿分发或登录。',
    '静态校验已通过，尚未执行实机安装。两包共用安装 GUID，勿在日常用户下运行。', '',
    '按该提交的 docs/testing/woa-device.md 准备 Windows 11 ARM64 独立标准用户、源码与离线依赖。',
    '将 device-input 整个目录放入仓库的 .artifacts 下，断开外网后在仓库根目录用 PowerShell 预检。', '',
    '~~~powershell',
    'npm.cmd run test:woa-device -- --installer ".artifacts/device-input/current/' + path.basename(files[1]) +
      '" --baseline ".artifacts/device-input/baseline/' + path.basename(files[0]) + '"',
    '~~~', '', '确认 preflight_ok 后，在命令末尾追加 --run 才会实际安装、升级、检查 WHPX 和 TCG 并卸载。', '',
  ].join('\n'));
}

function pack(seven, work, name) {
  const zip = path.join(work, name);
  run(seven, ['a', '-tzip', '-mx=0', zip, 'device-input'], work);
  const extracted = path.join(work, 'recheck');
  run(seven, ['x', '-y', '-o' + extracted, zip]);
  const expected = walk(path.join(work, 'device-input'));
  const actual = walk(extracted);
  check(Object.keys(actual).length === 7 && Object.keys(expected).length === 7 &&
    Object.entries(expected).every(([file, info]) => isDeepStrictEqual(info, actual['device-input/' + file])), 'zip_invalid');
  const sha256 = hash(zip);
  const output = path.join(ROOT, '.artifacts/woa-upgrade');
  fs.mkdirSync(output, {recursive: true});
  const dest = path.join(fs.mkdtempSync(path.join(output, 'pair-')), name);
  fs.writeFileSync(dest + '.sha256', sha256 + '  ' + name + '\n', {flag: 'wx'});
  fs.renameSync(zip, dest);
  return {zip: path.relative(ROOT, dest).split(path.sep).join('/'), sha256};
}

function main(args) {
  const {values} = parseArgs({args, options: {preview: {type: 'string'}}});
  check(process.platform === 'win32' && process.env.AMDL_PUBLIC_RELEASE !== '1', 'private_windows_build_required');
  const commit = run('git', ['rev-parse', 'HEAD']);
  check(!process.env.GITHUB_SHA || process.env.GITHUB_SHA === commit, 'commit_mismatch');
  const preview = previewInput(path.resolve(ROOT, values.preview || '.artifacts'), commit);
  const lower = lowerVersion(VERSION);
  const temp = path.join(ROOT, '.tmp-v2-native');
  fs.mkdirSync(temp, {recursive: true});
  const work = fs.mkdtempSync(path.join(temp, 'up-'));
  try {
    const seven = require('../electron/native-archive-tools').prepare();
    const payload = unpackTarget(seven, work, preview.installer, preview.proof);
    const bundle = checkPayload(payload, preview.installer, VERSION, preview.proof.runtimeManifestSHA256, work);
    console.log('Building WoA offline upgrade baseline ' + lower + ' for ' + VERSION);
    const baseline = buildBaseline(work, seven, preview.proof, lower, payload, bundle);
    assemble(path.join(work, 'device-input'), preview, baseline);
    console.log('Rechecking the contents of the offline upgrade ZIP');
    const result = pack(seven, work, 'WoA-offline-TEST-ONLY-' + lower + '-to-' + VERSION + '-' + commit.slice(0, 7) + '.zip');
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'zip=' + result.zip + '\nsha256=' + result.sha256 + '\n');
    console.log(JSON.stringify(result));
  } finally {
    fs.rmSync(work, {recursive: true, force: true, maxRetries: 5, retryDelay: 300});
  }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {lowerVersion, previewInput, stageVersion, assemble};
