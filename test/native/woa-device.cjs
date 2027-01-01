'use strict';
// Opt-in test of the actual per-user NSIS packages. No build, download, login,
// feature toggle, registry edit or direct removal of an installation directory.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {parseArgs} = require('node:util');
const semver = require('semver');
const {ROOT, hash, verifyArchitectureBinaries} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {verifyPeMachine} = require('../../electron/native-pe');
const {isolatedRuntime, packagedEvidence, verifiedSmoke} = require('../../electron/native-cloud-arm64-preview');
const {productName, nsis} = require('../../electron-builder.native.cjs');
const fixture = 'TestQEMUAcceleratorFallbackFixture';
const usage = 'npm run test:woa-device -- --installer <Setup-arm64.exe> [--baseline <older-Setup-arm64.exe>] [--run]';
const fail = code => { throw new Error('woa_' + code); };
const reason = error => /^(?:woa|native)_[a-z0-9_]+$/.test(error?.message) ? error.message : 'woa_operation_failed';
const uninstaller = dir => path.join(dir, 'Uninstall ' + productName + '.exe');
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function installer(file) {
  const absolute = path.resolve(file);
  const filename = path.basename(absolute);
  const version = /^AppleMusicDownloader-(\d+\.\d+\.\d+(?:-beta\.\d+)?)-Setup-arm64\.exe$/.exec(filename)?.[1];
  if (!version || semver.valid(version) !== version || !fs.existsSync(absolute) || !fs.lstatSync(absolute).isFile()) fail('installer_invalid');
  if (!fs.existsSync(absolute + '.sha256')) fail('checksum_missing');
  const sha256 = hash(absolute);
  if (fs.readFileSync(absolute + '.sha256', 'utf8').trim() !== sha256 + '  ' + filename) fail('checksum_invalid');
  return {absolute, version, sha256};
}

function packages(options) {
  const current = installer(options.installer);
  if (current.version !== VERSION) fail('target_version_mismatch');
  if (!options.baseline) return [current];
  const old = installer(options.baseline);
  if (!semver.lt(old.version, current.version) || old.sha256 === current.sha256) fail('older_baseline_required');
  return [old, current];
}

// Only the dedicated, disposable Actions job consumes the same-run upgrade artifact.
function hostedContext(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'ARM64' || env.GITHUB_JOB !== 'woa-tcg' ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || !/^[a-f0-9]{64}$/.test(env.WOA_KIT_SHA256)) {
    fail('hosted_arm64_required');
  }
  return {commit: env.GITHUB_SHA, kitSHA256: env.WOA_KIT_SHA256};
}

function ciPackages(directory, commit) {
  const read = name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
  const kit = read('woa-upgrade-baseline.json');
  const preview = read('native-arm64-preview-evidence.json');
  if (kit.schemaVersion !== 1 || kit.offlineUpgradeTestOnly !== true || kit.historicalRelease !== false ||
      kit.sourceCommit !== commit || kit.sourceVersion !== VERSION || kit.architecture !== 'arm64' ||
      kit.nsisGuid !== nsis.guid || kit.electronVersion !== '45.0.0' || !(kit.baseline?.filesCompared > 0) ||
      preview.commit !== commit || preview.version !== VERSION || preview.architecture !== 'arm64' ||
      preview.passed !== true || preview.preview !== true || preview.releaseCreated !== false ||
      !/^[a-f0-9]{64}$/.test(kit.runtimeManifestSHA256) || kit.runtimeManifestSHA256 !== preview.runtimeManifestSHA256 ||
      preview.installerSHA256 !== kit.target?.installerSHA256 ||
      preview.installerAudit?.architecture !== 'arm64') fail('kit_evidence_invalid');
  verifiedSmoke(preview.packagedSmoke);
  function file(folder, item) {
    if (!item || semver.valid(item.version) !== item.version ||
        item.installer !== 'AppleMusicDownloader-' + item.version + '-Setup-arm64.exe') fail('kit_filename_invalid');
    return path.join(directory, folder, item.installer);
  }
  const inputs = packages({baseline: file('baseline', kit.baseline), installer: file('current', kit.target)});
  for (const [i, item] of [kit.baseline, kit.target].entries()) {
    const archiveSHA256 = i === 0 ? item.archiveSHA256 : preview.installerAudit.archiveSHA256;
    if (!/^[a-f0-9]{64}$/.test(archiveSHA256) || inputs[i].sha256 !== item.installerSHA256 ||
        fs.statSync(inputs[i].absolute).size !== item.installerBytes) {
      fail('kit_installer_mismatch');
    }
    inputs[i].expected = {archiveSHA256, runtimeManifestSHA256: kit.runtimeManifestSHA256};
  }
  return inputs;
}

function directTCG(launch) {
  return launch?.accelerator === 'tcg' && launch.acceleratorFallback === null &&
    launch.runtimePhase === 'ready' && launch.guestMachine === 'aarch64' && launch.sessionState === 'needs_login' &&
    launch.realAccountsUsed === 0 && launch.mediaRequestsAttempted === 0;
}

function command(exe, args, options = {}) {
  return spawnSync(exe, args, {cwd: ROOT, shell: false, windowsHide: true, encoding: 'utf8',
    timeout: 30000, maxBuffer: 4 * 1024 * 1024, ...options});
}
function checked(result, label) {
  if (result.error || result.status !== 0) fail(label + (result.error?.code === 'ETIMEDOUT' ? '_timeout' : '_failed'));
  return result.stdout;
}
function inventory() {
  const exe = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const output = checked(command(exe, ['-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'woa-install-state.ps1'), '-Guid', nsis.guid, '-Product', productName]), 'inventory');
  return JSON.parse(output);
}
function isRemoved(state) {
  return state.running === false && state.install.length === 0 && state.uninstall.length === 0 && state.shortcuts === false;
}
function preflight(state, arch = 'arm64') {
  if (arch === 'amd64') {
    if (state.x64 !== true || state.arm64 || !(state.build >= 26100)) fail('native_x64_required');
  } else if (arch !== 'arm64' || !state.arm64 || !state.windowsClient || !(state.build >= 22000)) fail('windows_11_arm64_required');
  if (state.existing !== false || !isRemoved(state)) fail('clean_windows_user_required');
  if (nsis.perMachine !== false || nsis.allowElevation !== false || nsis.runAfterFinish !== false ||
      !nsis.allowToChangeInstallationDirectory || nsis.deleteAppDataOnUninstall !== false) fail('nsis_config_changed');
}
function ownsInstall(state, directory, version) {
  const same = (a, b) => path.win32.isAbsolute(a) && path.win32.relative(a, b) === '';
  return state.running === false && state.install.length > 0 && state.uninstall.length > 0 &&
    state.install.every(r => r.hive === 'CurrentUser' && same(r.location, directory)) &&
    state.uninstall.every(r => {
      const file = /^"([^"]+)"\s+\/currentuser$/i.exec(r.command)?.[1];
      return r.hive === 'CurrentUser' && r.version === version && !!file && same(file, uninstaller(directory));
    });
}
function assertOwned(directory, version) {
  if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(uninstaller(directory)).isFile() ||
      !ownsInstall(inventory(), directory, version)) fail('installation_ownership_unconfirmed');
}
function install(pkg, directory) {
  if (hash(pkg.absolute) !== pkg.sha256) fail('installer_changed');
  // NSIS consumes everything after /D=, including spaces. Do not quote this last argument.
  checked(command(pkg.absolute, ['/S', '/currentuser', '/D=' + directory], {
    windowsVerbatimArguments: true, argv0: '"' + pkg.absolute + '"', timeout: 300000,
  }), 'install');
  assertOwned(directory, pkg.version);
}
function removeInstalled(directory, version) {
  assertOwned(directory, version);
  checked(command(uninstaller(directory), ['/S', '/currentuser'], {timeout: 180000}), 'uninstall');
  // The NSIS uninstaller can hand off to a copy in TEMP and exit first.
  const until = Date.now() + 60000;
  do {
    if (!fs.existsSync(directory) && isRemoved(inventory())) return;
    Atomics.wait(sleeper, 0, 0, 500);
  } while (Date.now() < until);
  fail('uninstall_residual');
}

function offlineEnvironment(scratch) {
  return {...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    GOWORK: 'off', GOTOOLCHAIN: 'local', GOFLAGS: '', GOPROXY: 'off', GONOPROXY: 'none',
    CGO_ENABLED: '0', GOTELEMETRY: 'off', GOVCS: '*:off'};
}
function go(args, env, timeout) {
  return command('go.exe', ['-C', path.join(ROOT, 'apple-music-downloader'), ...args], {env, timeout});
}
function checkTools(env) {
  require.resolve('playwright');
  require.resolve('@playwright/test');
  require.resolve('@electron/asar');
  const host = JSON.parse(checked(go(['env', '-json', 'GOHOSTARCH', 'GOHOSTOS', 'GOOS', 'GOARCH', 'GOVERSION'], env, 15000), 'go'));
  if (host.GOHOSTARCH !== 'arm64' || host.GOARCH !== 'arm64' || host.GOOS !== 'windows' || host.GOHOSTOS !== 'windows') fail('native_go_required');
  checked(go(['list', '-mod=readonly', '-deps', '-test', './internal/nativeruntime'], env, 90000), 'offline_dependencies');
  return host.GOVERSION;
}
function acceleratorResults(result) {
  if (result.error || result.status == null) fail('accelerator_process_failed');
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const passed = name => events.some(e => e.Test === name && e.Action === 'pass');
  const unavailable = events.some(e => e.Test === fixture && e.Action === 'output' &&
    e.Output.includes('WHPX is not available on the requested fixture host'));
  if (result.status !== 0 && unavailable && !events.some(e => e.Test?.startsWith(fixture + '/'))) {
    return {whpx: 'unavailable', fallback: 'not_run'};
  }
  // The fixture starts real WHPX, then pauses only the next WHPX VM with -S.
  // The production controller must retry TCG with the same disk and a new capability.
  const whpx = passed(fixture + '/whpx');
  const fallback = passed(fixture + '/fallback');
  if (result.status !== 0 || !passed(fixture) || !whpx || !fallback || events.some(e => ['skip','fail'].includes(e.Action))) {
    fail(!whpx ? 'whpx_boot_failed' : !fallback ? 'tcg_fallback_failed' : 'accelerator_test_failed');
  }
  function boot(name, mode, cause) {
    const records = events.filter(e => e.Test === fixture + '/' + name && e.Action === 'output')
      .map(e => /woa_boot guest=aarch64 session=needs_login accelerator=(whpx|tcg) fallback="([a-z_]*)" boot_ms=(\d+)\s*$/.exec(e.Output))
      .filter(Boolean);
    if (records.length !== 1 || records[0][1] !== mode || records[0][2] !== cause) fail('accelerator_evidence_invalid');
    return {guestMachine: 'aarch64', session: 'needs_login', accelerator: records[0][1],
      fallback: records[0][2] || null, bootMs: Number(records[0][3])};
  }
  return {whpx: 'passed', fallback: 'passed', boots: [
    boot('whpx', 'whpx', ''), boot('fallback', 'tcg', 'native_guest_not_ready'),
  ]};
}
function accelerators(manifest, env) {
  const bundle = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (bundle.isolated !== true || bundle.architecture !== 'arm64' || bundle.controlProtocol !== 1) fail('offline_bundle_required');
  const result = go(['test', '-mod=readonly', '-json', '-count=1', '-timeout=5m', '-run', '^' + fixture + '$', './internal/nativeruntime'],
    {...env, AMDL_WHPX_TEST_BUNDLE: manifest}, 420000);
  return acceleratorResults(result);
}

function installedRuntime(directory, version, scratch, expected, arch = 'arm64') {
  const {verifyPackage, readArchiveFile} = require('../../electron/verify-native-package');
  const resources = path.join(directory, 'resources');
  const receipt = JSON.parse(fs.readFileSync(path.join(resources, 'native-package.json'), 'utf8'));
  if (receipt.version !== version || receipt.architecture !== arch || receipt.schemaVersion !== 1) fail('receipt_invalid');
  if (expected && (receipt.runtimeManifestSHA256 !== expected.runtimeManifestSHA256 ||
      hash(path.join(resources, 'app.asar')) !== expected.archiveSHA256)) fail('installed_kit_mismatch');
  if (version === VERSION) {
    verifyPackage(directory);
  } else if (arch !== 'arm64') {
    fail('target_version_mismatch');
  } else {
    // The full current verifier pins today's version, UI inventory and notices.
    // Check the baseline against its own ASAR and receipt instead.
    const pkg = JSON.parse(readArchiveFile(path.join(resources, 'app.asar'), 'package.json'));
    if (pkg.version !== version || pkg.main !== 'src/main/native-main.js') fail('baseline_invalid');
    verifyPeMachine(path.join(directory, productName + '.exe'), 'arm64');
    verifyArchitectureBinaries(resources, 'arm64');
  }
  return isolatedRuntime(path.join(resources, 'native-runtime'), path.join(scratch, 'runtime-' + version), receipt.runtimeManifestSHA256, arch);
}
// A failed child may emit raw error text, screenshots and user paths. Retain
// only the fixed checkpoints and the desktop's allowlisted runtime fields.
function switchDiagnostics(stdout) {
  try {
    const raw = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    const allowed = ['identity','control','login_window','startup_trace','profile','appearance','migration','updates'];
    return {checkpoint: allowed.includes(raw.checkpoint) ? raw.checkpoint : 'unknown',
      runtime: require('../../electron/native-diagnostics').safeRuntime(raw.switchRuntime)};
  } catch { return {checkpoint: 'no_result'}; }
}
function x64ProfileEvidence(raw, version, test) {
  const rt = raw?.switchRuntime;
  const ready = rt?.phase === 'ready' && raw.sessionState === 'needs_login';
  const exited = rt?.phase === 'failed' && rt.stage === 'runtime_boot' &&
    rt.code === 'native_guest_exited' && raw.sessionState === 'unverified';
  const legacy = test.legacy === true;
  const history = legacy && require('./woa-history.cjs');
  if (legacy && (version !== test.sourceVersion || !history.pin(version) || test.check !== 'seeded' ||
      (exited && ![0xc00000ff, 0xc0000028].includes(rt.processExitCode)))) fail('x64_profile_failed');
  if (test.arch !== 'amd64' || raw?.scope !== (legacy ? history.scope : 'installed-x64-profile-on-woa') ||
      raw.localVersion !== version || raw.passed !== true || raw.profileCheck !== test.check ||
      raw.packagedIdentityVerified !== true || raw.isolatedProfileVerified !== true ||
      raw.electronArchitecture !== 'x64' || raw.realAccountsUsed !== 0 || raw.mediaRequestsAttempted !== 0 ||
      raw.arm64Migration !== (legacy ? undefined : ready ? 'recommended' : 'guest_failed') ||
      !(ready || exited) || rt.accelerator !== 'tcg' || rt.acceleratorFallback) fail('x64_profile_failed');
  return {scope:raw.scope, arm64Migration:raw.arm64Migration, profileVerified:true, electronArchitecture:'x64', runtimePhase:rt.phase,
    sessionState:raw.sessionState, guestRequired:false, guestReady:ready, realAccountsUsed:0, mediaRequestsAttempted:0};
}
function launch(directory, version, manifest, env, switchTest, arch = switchTest?.arch || 'arm64') {
  const mode = switchTest?.upgrade ? ['--woa-x64-upgrade'] : switchTest ? ['--woa-switch'] : arch === 'amd64' ? [] : ['--woa-device'];
  const child = command(process.execPath, [path.join(__dirname, 'native-electron-live.cjs'),
    path.join(directory, productName + '.exe'), manifest, '--packaged', '--startup-only', ...mode],
    {env, timeout: env.GITHUB_JOB==='woa-stability' && env.WOA_CYCLE==='10' ? 2200000 : 240000});
  if (switchTest) switchTest.step.diagnostics = switchDiagnostics(child.stdout);
  const output = checked(child, 'packaged_startup');
  const raw = JSON.parse(output.trim().split(/\r?\n/).at(-1));
  const extra = {};
  if (env.GITHUB_JOB==='woa-stable' || env.GITHUB_JOB==='woa-x64-guest' || (env.GITHUB_JOB==='woa-stability' && env.WOA_CYCLE==='1') ||
      (env.GITHUB_JOB==='woa-switch' && switchTest?.check==='seeded')) {
    const update=raw.updates;
    const expected=require('./woa-updates.cjs').expectedUpdates(arch==='arm64'?'arm64':'x64',version);
    if(!require('node:util').isDeepStrictEqual(update,expected)) fail('update_checks_missing');
    extra.updates=update;
  }
  if (env.GITHUB_JOB==='woa-stability' && env.WOA_CYCLE==='10') extra.soak=raw.soak;
  if (switchTest?.upgrade) {
    if (arch !== 'amd64' || raw.appearanceCheck !== switchTest.check) fail('x64_appearance_missing');
    extra.appearanceCheck = raw.appearanceCheck;
    if (!switchTest.legacy && env.WOA_HISTORY_VERSION === '1.0.5') extra.newAppearanceDefaults = raw.newAppearanceDefaults;
    extra.profileCheck = raw.profileCheck;
  } else if (switchTest?.arch === 'amd64') return {...x64ProfileEvidence(raw, version, switchTest),...extra};
  const summary = packagedEvidence(raw, version, arch);
  if (switchTest && raw.profileCheck !== switchTest.check) fail('profile_check_missing');
  return {...summary, ...extra, acceleratorFallback: checkedFallback(raw)};
}
function checkedFallback({accelerator, acceleratorFallback: cause}) {
  if (cause !== null && (accelerator !== 'tcg' ||
      !['native_process_start_failed','native_guest_exited','native_guest_not_ready'].includes(cause))) fail('unexpected_fallback');
  return cause;
}
function profileGuard(scratch) {
  const profile = path.join(scratch, 'profile');
  fs.mkdirSync(profile);
  const marker = path.join(profile, 'upgrade-marker');
  const value = crypto.randomUUID();
  fs.writeFileSync(path.join(profile, '.native-fixture'), 'synthetic-only\n', {flag: 'wx'});
  fs.writeFileSync(marker, value, {flag: 'wx'});
  let identity;
  return () => {
    const data = path.join(profile, 'native-v2');
    // A historical baseline may have created data.img. A current install
    // must keep that same file, or use its ARM64 slot on a fresh profile.
    const runtime = path.join(data, 'runtime');
    const disks = ['data.img', 'data-arm64.img'].filter(name => fs.existsSync(path.join(runtime, name)));
    if (disks.length !== 1) fail('profile_not_preserved');
    const disk = fs.lstatSync(path.join(runtime, disks[0]), {bigint: true});
    const jobs = fs.lstatSync(path.join(data, 'jobs.db'), {bigint: true});
    const key = [disks[0], disk.dev, disk.ino, disk.size, jobs.dev, jobs.ino].join(':');
    if (!disk.isFile() || !disk.ino || !disk.size || !jobs.isFile() || !jobs.ino || !jobs.size || (identity && key !== identity) ||
        fs.readFileSync(marker, 'utf8') !== value) fail('profile_not_preserved');
    identity = key;
  };
}
function lifecycle(inputs, work, report, ops = {install, assertOwned, installedRuntime, launch, accelerators, removeInstalled}) {
  const directory = path.join(work, 'installed');
  const scratch = path.join(work, 'scratch');
  const env = offlineEnvironment(scratch);
  const checkProfile = profileGuard(scratch);
  let installed;
  const stage = name => {
    report.stage = name;
    console.log('[WoA] ' + name);
  };
  try {
    for (const pkg of inputs) {
      const upgrade = !!installed;
      if (upgrade) ops.assertOwned(directory, installed.version);
      stage(upgrade ? 'upgrade' : 'install');
      report.uninstall = 'ownership_unconfirmed';
      ops.install(pkg, directory);
      installed = pkg;
      report.uninstall = 'pending';
      if (upgrade) checkProfile();
      stage('verify_' + pkg.version);
      const manifest = ops.installedRuntime(directory, pkg.version, scratch, pkg.expected);
      stage('launch_' + pkg.version);
      const current = ops.launch(directory, pkg.version, manifest, env);
      checkProfile();
      report.launches.push({version: pkg.version, ...current});
      if (upgrade) report.upgrade = 'passed';
      if (report.mode === 'ci-tcg') {
        if (!directTCG(current)) fail('direct_tcg_required');
        if (upgrade) report.acceleration.tcg = 'passed';
      } else if (pkg === inputs.at(-1)) {
        stage('whpx_and_tcg');
        report.acceleration = ops.accelerators(manifest, env);
        if (report.acceleration.whpx === 'passed' && (current.accelerator !== 'whpx' || current.acceleratorFallback)) {
          fail('packaged_whpx_required');
        }
        if (report.acceleration.whpx === 'unavailable' && (current.accelerator !== 'tcg' || current.acceleratorFallback)) {
          fail('inconsistent_accelerator');
        }
      }
    }
  } catch (error) {
    report.failure = reason(error);
    report.failedStage = report.stage;
  } finally {
    if (installed) {
      stage('uninstall');
      try {
        // Re-check registration and the exact path even after a partial upgrade.
        ops.removeInstalled(directory, installed.version);
        report.uninstall = 'removed';
        if (report.launches.length) {
          checkProfile();
          report.profilePreserved = true;
        }
      } catch (error) {
        report.cleanupFailure = reason(error);
      }
    }
  }
}
function outcome(report) {
  if (report.failure || report.cleanupFailure || report.uninstall !== 'removed' || !report.profilePreserved) return 'failed';
  if (report.mode === 'ci-tcg') {
    const {tcg, whpx, fallback} = report.acceleration;
    return tcg === 'passed' && whpx === 'not_run' && fallback === 'not_run' &&
      report.upgrade === 'passed' && report.launches.length === 2 && report.launches.every(directTCG) &&
      report.packages?.length === 2 && report.launches.every((entry, i) => entry.version === report.packages[i].version)
      ? 'passed' : 'failed';
  }
  if (report.acceleration.whpx === 'unavailable') return 'incomplete';
  if (report.acceleration.whpx !== 'passed' || report.acceleration.fallback !== 'passed') return 'failed';
  if (report.upgrade === 'missing_baseline') return 'incomplete';
  return report.upgrade === 'passed' && report.launches.length === 2 ? 'passed' : 'failed';
}

function main(argv) {
  const {values} = parseArgs({args: argv, options: {
    'ci-tcg': {type: 'boolean'},
    installer: {type: 'string'}, baseline: {type: 'string'}, run: {type: 'boolean'}, help: {type: 'boolean'},
  }});
  const hosted = values['ci-tcg'];
  if (hosted && (!values.run || values.installer || values.baseline)) fail('ci_arguments_invalid');
  if (values.help || (!hosted && !values.installer)) {
    console.log(usage + '\nDefault: preflight only. --run installs and uninstalls in a clean Windows test user.');
    return values.help ? 0 : 1;
  }
  const report = {schemaVersion: 1, id: crypto.randomUUID(), at: new Date().toISOString(), stage: 'preflight',
    mode: hosted ? 'ci-tcg' : values.run ? 'offline' : 'preflight', nodeArchitecture: process.arch, node: process.version,
    upgrade: hosted || values.baseline ? 'pending' : 'missing_baseline', uninstall: 'not_run', launches: [],
    acceleration: {whpx: 'not_run', fallback: 'not_run'}};
  const base = path.join(ROOT, '.tmp-v2-native');
  const output = hosted ? path.join(ROOT, '.artifacts', 'woa-ci-tcg.json')
    : path.join(ROOT, '.artifacts', 'woa-device', report.id + '.json');
  if (hosted) {
    Object.assign(report, hostedContext(process.env));
    report.acceleration.tcg = 'not_run';
    if (fs.existsSync(output)) fail('ci_report_exists');
  }
  const lock = path.join(base, 'woa-device.lock');
  let work, locked;
  if (values.run) {
    fs.mkdirSync(path.dirname(output), {recursive: true});
    console.log('Evidence: ' + path.relative(ROOT, output));
  }
  try {
    if (process.platform !== 'win32' || process.arch !== 'arm64') fail('windows_arm64_node_required');
    const host = inventory();
    preflight(host);
    report.windowsBuild = host.build;
    const inputs = hosted ? ciPackages(path.join(ROOT, '.artifacts/woa-ci-input/device-input'), report.commit)
      : packages(values);
    report.packages = inputs.map(({version, sha256}) => ({version, sha256}));
    // Only the physical device's WHPX failure fixture invokes Go.
    if (!hosted) report.go = checkTools(offlineEnvironment(process.env.TEMP));
    if (values.run) {
      fs.mkdirSync(base, {recursive: true});
      if (fs.existsSync(lock)) fail('device_busy');
      fs.writeFileSync(lock, report.id, {flag: 'wx'});
      locked = true;
      work = fs.mkdtempSync(path.join(base, 'woa-device-'));
      if (!hosted) {
        report.work = path.basename(work);
        console.log('Workspace: ' + path.relative(ROOT, work));
      }
      // A power loss must not leave a green result or an unidentified install.
      fs.writeFileSync(output, JSON.stringify({...report, status: 'running', passed: false}, null, 2) + '\n', {flag: 'wx'});
      fs.mkdirSync(path.join(work, 'scratch'));
      preflight(inventory());
      lifecycle(inputs, work, report);
    }
  } catch (error) {
    report.failure = reason(error);
    report.failedStage = report.stage;
  } finally {
    if (locked) {
      try {
        if (work) {
          // Only delete scratch data. Never recursively remove the NSIS target.
          fs.rmSync(path.join(work, 'scratch'), {recursive: true, force: true, maxRetries: 4, retryDelay: 500});
          fs.rmdirSync(work);
        }
      } catch { report.cleanupFailure ||= 'woa_work_not_empty'; }
      try { fs.unlinkSync(lock); } catch { report.cleanupFailure ||= 'woa_lock_cleanup_failed'; }
    }
  }
  report.status = report.failure || report.cleanupFailure ? 'failed' : values.run ? outcome(report) : 'preflight_ok';
  report.passed = report.status === 'passed';
  delete report.stage;
  if (values.run) {
    fs.writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    fs.renameSync(output + '.tmp', output);
  }
  console.log(JSON.stringify(report));
  return report.status === 'failed' ? 1 : report.status === 'incomplete' ? 2 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(reason(error) + '\n' + usage); process.exitCode = 1; }
}
module.exports = {packages, hostedContext, ciPackages, preflight, ownsInstall, acceleratorResults, lifecycle, outcome, offlineEnvironment,
  inventory, install, assertOwned, installedRuntime, launch, removeInstalled, reason, checkTools, accelerators, profileGuard, switchDiagnostics, x64ProfileEvidence, checkedFallback};
