'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('ARM64 beta preview builds a native installer and records host identity without creating a release', () => {
  const script = read('electron/native-cloud-arm64-preview.js');
  assert.match(script, /buildGuest\(\{output: GUEST_DIR, arch: 'arm64'\}\)/);
  assert.match(script, /arch: 'arm64', isolated: false/);
  const smoke = script.indexOf('test/native/native-arm64-guest-smoke.cjs');
  assert.ok(smoke > 0 && smoke < script.indexOf('electron/dist-native.js'));
  assert.ok(script.includes("path.join(bundle, manifest.qemu)"));
  assert.ok(script.includes("!smoke.markers?.includes('lite_offline_ready')"));
  assert.match(script, /AMDL_PUBLIC_RELEASE: '0'/);
  assert.match(script, /process\.arch !== 'arm64'/);
  assert.match(script, /windows\\\/arm64/);
  for (const evidence of ['nodeVersion', 'nodeArchitecture', 'goVersion', 'runnerArchitecture', 'processorArchitecture']) {
    assert.ok(script.includes(evidence), evidence);
  }
  assert.match(script, /require\('\.\/audit-native-installer'\)\.audit\(installer\)/);
  assert.match(script, /passed: true, preview: true, releaseCreated: false/);
  assert.match(script, /installerSHA256: built\.installerSHA256/);
  assert.doesNotMatch(script, /gh['",\s]+release|release['",\s]+create|ensureTagAvailable|AMDL_CREATE_DRAFT|git['",\s]+tag/);
});

test('ARM64 beta preview workflow is branch-scoped, least privilege and uploads only expiring installer artifacts', () => {
  const workflow = read('.github/workflows/preview-arm64.yml');
  const pins = {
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
  assert.deepEqual([...workflow.matchAll(/runs-on:\s+(\S+)/g)].map(match => match[1]), ['ubuntu-24.04', 'windows-11-arm']);
  for (const job of ['verify', 'verify-arm64', 'guest', 'installer']) assert.match(workflow, new RegExp('^  ' + job + ':', 'm'));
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
