'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const {makeManifest} = require('../../electron/build-native-runtime');
const {hash} = require('../../electron/native-package');
const {smokePackagedApp, packagedEvidence} = require('../../electron/native-cloud-arm64-preview');

const {offlineStartupState} = require('../native/native-electron-live.cjs');

test('offline startup checks the real service state and keeps only non-personal runtime fields', () => {
  const runtime = {phase: 'ready', guestMachine: 'aarch64', accelerator: 'tcg', sessionVerified: false};
  const state = {native: true, runtime, session: {state: 'needs_login'}, downloadDirectory: 'private'};
  assert.deepEqual(offlineStartupState(state, 'arm64'), {
    guestMachine: 'aarch64', accelerator: 'tcg', runtimePhase: 'ready', sessionState: 'needs_login',
  });
  for (const change of [{phase: 'starting'}, {sessionVerified: true}, {guestMachine: 'x86_64'}, {accelerator: ''}]) {
    assert.throws(() => offlineStartupState({...state, runtime: {...runtime, ...change}}, 'arm64'), assert.AssertionError);
  }
  assert.throws(() => offlineStartupState({...state, native: false}, 'arm64'), assert.AssertionError);
  assert.throws(() => offlineStartupState({...state, session: {state: 'authenticated'}}, 'arm64'), assert.AssertionError);
});

const startup = {
  scope: 'real-electron-native-entry-isolated', startupOnly: true,
  passed: true, localVersion: require('../../package.json').version, electronArchitecture: 'arm64',
  packagedIdentityVerified: true, isolatedProfileVerified: true, visibleMainAndStartupTraceVerified: true,
  automaticUnifiedLogin: true, runtimePhase: 'ready', guestMachine: 'aarch64', accelerator: 'tcg',
  sessionState: 'needs_login', realAccountsUsed: 0, mediaRequestsAttempted: 0,
};

test('packaged startup accepts only a native, account-free, ready desktop and exports bounded evidence', () => {
  for (const accelerator of ['whpx', 'tcg']) {
    const evidence = packagedEvidence({...startup, accelerator, evidence: 'private-path', diagnostics: ['private-data']});
    assert.equal(evidence.accelerator, accelerator);
    assert.doesNotMatch(JSON.stringify(evidence), /private-/);
  }
  for (const change of [
    {scope: 'other'}, {startupOnly: false},
    {passed: false}, {localVersion: '0.0.1'}, {electronArchitecture: 'x64'}, {packagedIdentityVerified: false},
    {isolatedProfileVerified: false}, {visibleMainAndStartupTraceVerified: false}, {automaticUnifiedLogin: false},
    {runtimePhase: 'starting'}, {guestMachine: 'x86_64'}, {accelerator: 'unknown'}, {sessionState: 'authenticated'},
    {realAccountsUsed: 1}, {mediaRequestsAttempted: 1},
  ]) assert.throws(() => packagedEvidence({...startup, ...change}), /packaged_smoke_failed/);
});

test('preview launches the audited EXE with an independently verified, disposable offline runtime', t => {
  const payload = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'woa-payload-'));
  t.after(() => fs.rmSync(payload, {recursive: true, force: true}));
  const runtime = path.join(payload, 'resources/native-runtime');
  for (const name of ['guest/vmlinuz', 'guest/initramfs.cpio.zst', 'guest/system.qcow2', 'guest/data.img',
    'qemu/qemu-system-aarch64.exe', 'qemu/support.dll', 'qemu/share/keymaps/en-us', 'notices/wrapper-LICENSE']) {
    const file = path.join(runtime, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, name);
  }
  const manifest = makeManifest(runtime, {isolated: false, arch: 'arm64'});
  const original = path.join(runtime, 'bundle.json');
  fs.writeFileSync(original, JSON.stringify(manifest));
  const audit = {payload, runtimeManifestSHA256: hash(original)};
  let work;
  const result = smokePackagedApp(audit, (node, args, options) => {
    assert.equal(node, process.execPath);
    work = options.env.TEMP;
    const isolated = path.join(work, 'runtime/bundle.json');
    assert.deepEqual(args, ['test/native/native-electron-live.cjs', path.join(payload, 'Apple Music Downloader Native.exe'),
      isolated, '--packaged', '--startup-only']);
    assert.equal(options.env.AMDL_STREAM_OUTPUT, undefined);
    assert.ok(options.timeout > 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(isolated)), {...manifest, isolated: true});
    fs.writeFileSync(path.join(work, 'runtime/guest/data.img'), 'private changes');
    return JSON.stringify(startup);
  });
  assert.equal(result.passed, true);
  assert.equal(fs.existsSync(work), false);
  assert.equal(hash(original), audit.runtimeManifestSHA256);
  assert.equal(fs.readFileSync(path.join(runtime, 'guest/data.img'), 'utf8'), 'guest/data.img');
  assert.throws(() => smokePackagedApp(audit, (_node, _args, options) => {
    work = options.env.TEMP;
    throw Error('launch failed');
  }), /launch failed/);
  assert.equal(fs.existsSync(work), false);
  const never = () => assert.fail('must reject the payload before launch');
  assert.throws(() => smokePackagedApp({...audit, runtimeManifestSHA256: '0'.repeat(64)}, never), /manifest_changed/);
  fs.appendFileSync(path.join(runtime, 'qemu/support.dll'), 'changed');
  assert.throws(() => smokePackagedApp(audit, never), /payload_changed/);
  for (const change of [{architecture: 'amd64'}, {isolated: true}, {controlProtocol: 0}]) {
    fs.writeFileSync(original, JSON.stringify({...manifest, ...change}));
    assert.throws(() => smokePackagedApp({payload, runtimeManifestSHA256: hash(original)}, never), /bundle_invalid/);
  }
});

test('ARM64 beta preview builds a native installer and records host identity without creating a release', () => {
  const script = read('electron/native-cloud-arm64-preview.js');
  assert.match(script, /buildGuest\(\{output: guest, arch\}\)/);
  assert.match(script, /receiptSHA256: receipt, arch, isolated: false/);
  const smoke = script.indexOf('test/native/native-arm64-guest-smoke.cjs');
  assert.ok(smoke > 0 && smoke < script.indexOf('electron/dist-native.js'));
  assert.ok(script.includes("path.join(bundle, manifest.qemu)"));
  assert.ok(script.includes("!smoke.markers?.includes('lite_offline_ready')"));
  assert.ok(script.includes("AMDL_PUBLIC_RELEASE: distribution ? '1' : '0'"));
  assert.match(script,/built.privateDistributionOnly !== !distribution/);
  assert.match(script, /process\.arch !== 'arm64'/);
  assert.match(script, /windows\\\/arm64/);
  for (const evidence of ['nodeVersion', 'nodeArchitecture', 'goVersion', 'runnerArchitecture', 'processorArchitecture']) {
    assert.ok(script.includes(evidence), evidence);
  }
  assert.match(script, /require\('\.\/audit-native-installer'\)\.audit\(installer\)/);
  const packaged = script.indexOf('const packagedSmoke = arm ? smokePackagedApp(audited) : undefined');
  assert.ok(packaged > script.indexOf('.audit(installer)') && packaged < script.indexOf('writeEvidence(evidence)'));
  assert.match(script, /passed: true, preview: true, releaseCreated: false/);
  assert.match(script, /installerSHA256: built\.installerSHA256/);
  assert.doesNotMatch(script, /gh['",\s]+release|release['",\s]+create|ensureTagAvailable|AMDL_CREATE_DRAFT|git['",\s]+tag/);
});

test('ARM64 beta preview workflow is branch-scoped, least privilege and uploads only expiring installer artifacts', () => {
  const workflow = read('.github/workflows/preview-arm64.yml');
  const pins = {
    cache: 'cdf6c1fa76f9f475f3d7449005a359c84ca0f306',
    checkout: '3d3c42e5aac5ba805825da76410c181273ba90b1',
    'setup-go': 'b7ad1dad31e06c5925ef5d2fc7ad053ef454303e',
    'setup-node': '949feb2413d6458794dcd2491c4babbbce0c15c1',
    'upload-artifact': 'cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    'download-artifact': '9000827ccba6bdab643e8b6fd33ac0654aef8333',
  };
  assert.match(workflow, /^on:\r?\n  workflow_dispatch:\r?\n  push:\r?\n    branches: \[codex\/windows-arm64-native\]/m);
  assert.match(workflow, /cancel-in-progress: true/);
  assert.doesNotMatch(workflow, /pull_request:|pull_request_target:|workflow_run:|branches: \[(?:main|master)\]/);
  assert.match(workflow, /permissions:\r?\n  contents: read/);
  assert.deepEqual(Object.values(require('js-yaml').load(workflow).jobs).map(job=>job['runs-on']).filter(Boolean), ['ubuntu-24.04', 'ubuntu-24.04', '${{ matrix.runner }}', 'windows-2025', 'windows-11-arm', 'windows-2025', 'windows-11-arm', 'windows-2025', 'windows-11-arm', 'windows-11-arm', 'windows-11-arm', 'windows-11-arm', 'windows-11-arm', 'ubuntu-24.04']);
  for (const job of ['verify', 'verify-arm64', 'guest', 'guest-x64', 'woa-stable', 'installer', 'installer-x64', 'woa-x64-guest', 'woa-x64-upgrade', 'woa-history', 'woa-switch', 'woa-tcg']) assert.match(workflow, new RegExp('^  ' + job + ':', 'm'));
  assert.match(workflow, /uses: \.\/\.github\/workflows\/verify\.yml/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/verify-arm64\.yml/);
  assert.match(workflow, /needs: \[verify, verify-arm64, guest\]/);
  assert.match(workflow, /run: node electron\/native-cloud-arm64-preview\.js linux/);
  assert.match(workflow, /run: node electron\/native-cloud-arm64-preview\.js windows/);
  assert.match(workflow, /AMDL_GUEST_RECEIPT_SHA256: \$\{\{ needs\.guest\.outputs\.guest_receipt_sha256 \}\}/);
  assert.match(workflow, /artifact-ids: \$\{\{ needs\.guest\.outputs\.artifact_id \}\}/);
  assert.match(workflow, /merge-multiple: true/);
  assert.match(workflow, /AMDL_PUBLIC_RELEASE: '0'/);
  assert.equal((workflow.match(/workflow_dispatch:/g) || []).length, 1);
  const actions = [...workflow.matchAll(/uses:\s+actions\/([\w-]+)@(\S+)/g)];
  for (const [, name, sha] of actions) assert.equal(sha, pins[name], name);
  for (const forbidden of [/contents: write/, /GH_TOKEN:/, /secrets:/, /release:native/, /gh release/, /create_draft/, /public_release/,
    /native-cloud-release\.js windows/, /docker push|docker login/, /run:.*\$\{\{.*inputs/]) {
    assert.doesNotMatch(workflow, forbidden);
  }
  const upload = workflow.slice(workflow.indexOf('      - name: Deliver only the expiring ARM64 beta preview installer and evidence'));
  assert.match(upload, /name: native-arm64-beta-preview/);
  assert.match(upload, /\.artifacts\/installers\/\*\*\/AppleMusicDownloader-\*-Setup-arm64\.exe\s/);
  assert.match(upload, /\.artifacts\/installers\/\*\*\/AppleMusicDownloader-\*-Setup-arm64\.exe\.sha256/);
  assert.match(upload, /\.artifacts\/native-arm64-preview-evidence\.json/);
  assert.match(upload, /retention-days: 7/);
  assert.match(upload, /if-no-files-found: error/);
  assert.doesNotMatch(upload, /cloud-guest|\.tmp-v2-native|win-arm64-unpacked|\.log|native-build-evidence/);
});

test('ARM64 beta preview is exposed only through its branch-scoped artifact workflow', () => {
  const verifyArm64 = read('.github/workflows/verify-arm64.yml');
  assert.match(verifyArm64, /^on:\r?\n  workflow_call:/m);
  for (const file of ['release-native.yml', 'release-cloud.yml']) {
    const release = read('.github/workflows/' + file);
    assert.doesNotMatch(release, /preview-arm64|native-cloud-arm64-preview|Setup-arm64\.exe/);
  }
  const cloud = read('.github/workflows/release-cloud.yml');
  assert.deepEqual([...cloud.matchAll(/runs-on:\s+(\S+)/g)].map(match => match[1]), ['ubuntu-24.04', 'windows-2025']);
  assert.match(cloud, /windows-2025/);
});

test('a fresh ARM64 job verifies the same-run kit and runs both full installers before exporting one report', () => {
  const workflow = read('.github/workflows/preview-arm64.yml');
  const [build, job] = workflow.split('\n  woa-whpx-probe:')[0].split('\n  woa-tcg:');
  assert.ok(build.includes('upgrade_id: ${{ steps.upload-upgrade.outputs.artifact-id }}'));
  assert.ok(build.includes('upgrade_sha256: ${{ steps.upgrade.outputs.sha256 }}'));
  assert.ok(read('scripts/woa-upgrade.js').includes("sha256=' + result.sha256"));
  assert.match(job, /needs: installer\s+runs-on: windows-11-arm/);
  assert.ok(job.includes('artifact-ids: ${{ needs.installer.outputs.upgrade_id }}'));
  assert.ok(job.includes('WOA_KIT_SHA256: ${{ needs.installer.outputs.upgrade_sha256 }}'));
  const sequence = ['Get-FileHash', '$sha -cne $env:WOA_KIT_SHA256', 'Expand-Archive',
    'node test/native/woa-device.cjs --ci-tcg --run', 'actions/upload-artifact@'];
  let index = -1;
  for (const item of sequence) {
    const next = job.indexOf(item);
    assert.ok(next > index,item);
    index = next;
  }
  assert.match(job, /name: native-arm64-installer-tcg-evidence\s+path: \.artifacts\/woa-ci-tcg\.json\s+retention-days: 7/);
  assert.doesNotMatch(job, /continue-on-error|AMDL_WHPX_TEST_BUNDLE|synthetic-electron|--prepare|\.log/);
});
