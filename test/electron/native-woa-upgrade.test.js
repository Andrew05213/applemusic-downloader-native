'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ROOT, hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {lowerVersion, previewInput, stageVersion, assemble} = require('../../scripts/woa-upgrade');

const commit = 'a'.repeat(40);
const proofName = 'native-arm64-preview-evidence.json';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woa-upgrade-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function fixture(dir, version) {
  const name = 'AppleMusicDownloader-' + version + '-Setup-arm64.exe';
  const relative = 'installers/' + version + '-11111111-2222-3333-4444-555555555555/' + name;
  const installer = path.join(dir, relative);
  fs.mkdirSync(path.dirname(installer), {recursive: true});
  fs.writeFileSync(installer, version);
  fs.writeFileSync(installer + '.sha256', hash(installer) + '  ' + name + '\n');
  const proof = {
    version, commit, preview: true, passed: true, releaseCreated: false, architecture: 'arm64',
    host: {nodeArchitecture: 'arm64'}, installer: name, installerPath: '.artifacts/' + relative,
    installerSHA256: hash(installer), installerBytes: fs.statSync(installer).size,
    runtimeManifestSHA256: 'b'.repeat(64), offlineSmoke: {markers: ['lite_offline_ready']},
    installerAudit: {architecture: 'arm64', filesCompared: 1, archiveSHA256: 'c'.repeat(64)},
    packagedSmoke: {passed: true, startupOnly: true, electronArchitecture: 'arm64', guestMachine: 'aarch64',
      packagedIdentityVerified: true, isolatedProfileVerified: true, visibleMainAndStartupTraceVerified: true,
      automaticUnifiedLogin: true, accelerator: 'tcg', runtimePhase: 'ready', sessionState: 'needs_login',
      realAccountsUsed: 0, mediaRequestsAttempted: 0},
  };
  return {installer, proof};
}

test('WoA chooses a valid strictly lower package version, including the first beta and stable builds', () => {
  assert.equal(lowerVersion('1.1.0-beta.2'), '1.1.0-beta.1');
  assert.equal(lowerVersion('1.1.0-beta.11'), '1.1.0-beta.10');
  assert.equal(lowerVersion('1.1.0-beta.1'), '1.0.0');
  assert.equal(lowerVersion('1.1.2-beta.1'), '1.1.1');
  assert.equal(lowerVersion('1.1.0'), '1.1.0-beta.1');
  for (const v of ['1.0.0-beta.1', '1.1.0-beta.0', 'not-version']) assert.throws(() => lowerVersion(v), /woa_upgrade/);
});

test('staging updates only package identities and marks the installer notice', t => {
  const stage = temporary(t);
  const pkg = path.join(stage, 'package.json'), lock = path.join(stage, 'package-lock.json');
  const notice = path.join(stage, 'NATIVE-LOCAL-NOTICE.md');
  fs.writeFileSync(pkg, JSON.stringify({version: VERSION}));
  fs.writeFileSync(lock, JSON.stringify({version: VERSION, packages: {'': {version: VERSION}, dep: {version: VERSION}}}));
  fs.writeFileSync(notice, 'Original notice');
  assert.throws(() => stageVersion(stage, VERSION, VERSION, commit), /stage_version_invalid/);
  const lower = lowerVersion(VERSION);
  stageVersion(stage, VERSION, lower, commit);
  assert.equal(read(pkg).version, lower);
  assert.equal(read(lock).version, lower);
  assert.equal(read(lock).packages[''].version, lower);
  assert.equal(read(lock).packages.dep.version, VERSION);
  assert.match(fs.readFileSync(notice, 'utf8'), /OFFLINE UPGRADE TEST ONLY[\s\S]+Original notice/);
});

test('WoA input binds the current commit, relative installer name, smoke and both checksums', t => {
  const dir = temporary(t);
  const {installer, proof} = fixture(dir, VERSION);
  function verify(change) {
    fs.writeFileSync(path.join(dir, proofName), JSON.stringify({...proof, ...change}));
    return previewInput(dir, commit);
  }
  assert.equal(verify({}).installer, installer);
  for (const change of [{commit: 'f'.repeat(40)}, {version: '0.9.0'}, {architecture: 'amd64'},
    {host: {nodeArchitecture: 'x64'}}, {preview: false}, {releaseCreated: true}, {passed: false},
    {installerAudit: null}, {offlineSmoke: {}}, {installerPath: '.artifacts/../' + proof.installer},
    {installerPath: proof.installerPath.replace('arm64', 'x64')}, {installerSHA256: 'f'.repeat(64)}, {installerBytes: 0}]) {
    assert.throws(() => verify(change), /woa_upgrade/);
  }
  for (const change of [{realAccountsUsed: 1}, {mediaRequestsAttempted: 1}, {sessionState: 'authenticated'}]) {
    assert.throws(() => verify({packagedSmoke: {...proof.packagedSmoke, ...change}}), /packaged_smoke_failed/);
  }
  fs.appendFileSync(installer + '.sha256', 'broken');
  assert.throws(() => verify({}), /checksum_invalid/);
});

test('upgrade kit has two exact pairs and bounded evidence, no raw logs or device success claim', t => {
  const dir = temporary(t);
  const current = fixture(dir, VERSION);
  const old = fixture(dir, lowerVersion(VERSION));
  const audit = {installerSHA256: hash(old.installer), filesCompared: 315, payload: 'PRIVATE', auditDirectory: 'PRIVATE'};
  const output = path.join(dir, 'device-input');
  fs.writeFileSync(path.join(dir, 'build.log'), 'PRIVATE');
  assemble(output, current, {installer: old.installer, audit, guid: 'test-guid'});
  assert.deepEqual(fs.readdirSync(output).sort(), ['README.md', 'baseline', 'current', proofName, 'woa-upgrade-baseline.json']);
  for (const [name, f] of [['baseline', old], ['current', current]]) {
    const folder = path.join(output, name);
    assert.deepEqual(fs.readdirSync(folder).sort(), [f.proof.installer, f.proof.installer + '.sha256']);
    assert.equal(hash(path.join(folder, f.proof.installer)), f.proof.installerSHA256);
  }
  const report = read(path.join(output, 'woa-upgrade-baseline.json'));
  assert.equal(report.historicalRelease, false);
  assert.equal(report.deviceTestRun, false);
  assert.equal(report.offlineUpgradeTestOnly, true);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  assert.throws(() => assemble(path.join(dir, 'bad'), current, {installer: old.installer,
    audit: {...audit, installerSHA256: 'x'}}), /pair_invalid/);
});

test('only the ARM64 preview uploads the selected upgrade ZIP and sidecar with short retention', () => {
  const workflow = name => fs.readFileSync(path.join(ROOT, '.github/workflows', name + '.yml'), 'utf8');
  const preview = workflow('preview-arm64');
  const start = preview.indexOf('run: npm run package:woa-upgrade');
  assert.ok(start > preview.indexOf('name: native-arm64-beta-preview') && start > preview.indexOf('preview.js windows'));
  const upload = preview.slice(start);
  assert.match(upload, /name: native-arm64-offline-upgrade/);
  assert.match(upload, /retention-days: 7/);
  assert.match(upload, /if-no-files-found: error/);
  assert.deepEqual(upload.split('path: |')[1].split('compression-level:')[0].trim().split(/\s*\r?\n\s*/),
    ['${{ steps.upgrade.outputs.zip }}', '${{ steps.upgrade.outputs.zip }}.sha256']);
  for (const name of ['release-native', 'release-cloud', 'verify-arm64']) {
    assert.doesNotMatch(workflow(name), /package:woa-upgrade|native-arm64-offline-upgrade/);
  }
});

test('hosted acceptance binds both installers to the preview commit, package evidence and sidecars', t => {
  const dir = temporary(t);
  const current = fixture(dir, VERSION), old = fixture(dir, lowerVersion(VERSION));
  const audit = {installerSHA256: hash(old.installer), filesCompared: 315, electronVersion: '45.0.0',
    archiveSHA256: 'd'.repeat(64)};
  const output = path.join(dir, 'device-input');
  const guid = require('../../electron-builder.native.cjs').nsis.guid;
  assemble(output, current, {installer: old.installer, audit, guid});
  const {ciPackages} = require('../native/woa-device.cjs');
  const pair = ciPackages(output, commit);
  assert.deepEqual(pair.map(p => p.version), [old.proof.version, VERSION]);
  assert.deepEqual(pair.map(p => p.expected.archiveSHA256), [audit.archiveSHA256, current.proof.installerAudit.archiveSHA256]);
  assert.throws(() => ciPackages(output, 'f'.repeat(40)), /kit_evidence_invalid/);
  const file = path.join(output, 'woa-upgrade-baseline.json');
  const report = read(file);
  for (const change of [{architecture:'amd64'}, {nsisGuid:'other'}, {runtimeManifestSHA256:'0'.repeat(64)},
    {baseline:{...report.baseline,installer:'../other.exe'}}, {target:{...report.target,installerBytes:0}},
    {baseline:{...report.baseline,installerSHA256:'0'.repeat(64)}}]) {
    fs.writeFileSync(file, JSON.stringify({...report,...change}));
    assert.throws(() => ciPackages(output,commit), /woa_kit_/);
  }
  fs.writeFileSync(file, JSON.stringify(report));
  fs.appendFileSync(pair[0].absolute,'changed');
  assert.throws(() => ciPackages(output,commit), /checksum_invalid/);
});
