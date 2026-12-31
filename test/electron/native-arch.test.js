'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeNativeArch, toNodeArch, qemuExecutable, artifactSuffix, isX64OnArm64, migrationHint } = require('../../electron/native-arch');
const { peMachine, verifyPeMachine } = require('../../electron/native-pe');
const { pe, PE_MACHINE } = require('./pe-fixture');
const syntheticLifecycle = require('../native/synthetic-electron-installer-lifecycle.cjs');

test('native architecture names map consistently to Go, Electron and QEMU', () => {
  assert.equal(normalizeNativeArch('x64'), 'amd64');
  assert.equal(normalizeNativeArch('aarch64'), 'arm64');
  assert.equal(toNodeArch('amd64'), 'x64');
  assert.equal(toNodeArch('arm64'), 'arm64');
  assert.equal(qemuExecutable('amd64'), 'qemu-system-x86_64.exe');
  assert.equal(qemuExecutable('arm64'), 'qemu-system-aarch64.exe');
  assert.equal(artifactSuffix('amd64'), '');
  assert.equal(artifactSuffix('arm64'), '-arm64');
  assert.throws(() => normalizeNativeArch('ia32'), /native_arch_unsupported/);
});

test('only a Windows x64 process positively identified by Electron as translated opts into migration', () => {
  const translated = {runningUnderARM64Translation:true};
  assert.equal(isX64OnArm64(translated,'win32','x64'),true);
  for (const [platform, arch] of [['win32','arm64'],['win32','ia32'],['linux','x64'],['darwin','x64']]) {
    assert.equal(isX64OnArm64(translated,platform,arch),false);
  }
  for (const app of [{},{runningUnderARM64Translation:false},{runningUnderARM64Translation:'true'},
    {get runningUnderARM64Translation(){throw Error('unavailable');}}]) {
    assert.equal(isX64OnArm64(app,'win32','x64'),false);
  }
  assert.equal(artifactSuffix('x64'),'');
  assert.equal(qemuExecutable('x64'),'qemu-system-x86_64.exe');
});

test('guest failures are distinguished from account, service and disk errors on WoA', () => {
  const failure = {state:'runtime_unavailable',stage:'runtime_boot',code:'native_guest_exited'};
  for (const code of ['native_guest_exited','native_guest_not_ready','native_process_start_failed']) {
    assert.deepEqual(migrationHint(true,{...failure,code}),{arm64Migration:'guest_failed'});
    assert.deepEqual(migrationHint(false,{...failure,code}),{});
  }
  for (const change of [{state:'unverified'},{stage:'runtime_state'},{stage:'desktop_service'},
    {code:'native_state_invalid'},{code:'native_service_version_mismatch'},{code:undefined}]) {
    assert.deepEqual(migrationHint(true,{...failure,...change}),{arm64Migration:'recommended'});
  }
});

test('PE machine checks reject malformed and cross-architecture executables', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-pe-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const arm64 = path.join(directory, 'arm64.exe');
  const amd64 = path.join(directory, 'amd64.exe');
  const invalid = path.join(directory, 'invalid.exe');
  fs.writeFileSync(arm64, pe(PE_MACHINE.arm64));
  fs.writeFileSync(amd64, pe(PE_MACHINE.amd64));
  fs.writeFileSync(invalid, Buffer.from('not a portable executable'));
  assert.equal(peMachine(arm64), 0xaa64);
  assert.equal(verifyPeMachine(arm64, 'arm64'), true);
  assert.throws(() => verifyPeMachine(arm64, 'amd64'), /native_pe_arch_mismatch/);
  assert.throws(() => verifyPeMachine(amd64, 'arm64'), /native_pe_arch_mismatch/);
  assert.throws(() => peMachine(invalid), /native_pe_invalid/);
});

test('synthetic installer lifecycle has explicit prepare, offline, arch and host arguments', () => {
  assert.deepEqual(syntheticLifecycle.argumentsFor(['--prepare', '--arch', 'arm64', '--require-host', 'aarch64', '--evidence', 'evidence.json']),
    {mode: 'prepare', arch: 'arm64', requireHost: 'arm64', offline: false, evidence: 'evidence.json', keep: false});
  assert.deepEqual(syntheticLifecycle.argumentsFor(['--run', '--offline', '--arch', 'x64', '--require-host', 'x64', '--keep']),
    {mode: 'run', arch: 'amd64', requireHost: 'amd64', offline: true, evidence: null, keep: true});
  assert.throws(() => syntheticLifecycle.argumentsFor(['--arch', 'ia32']), /native_arch_unsupported/);
  assert.throws(() => syntheticLifecycle.argumentsFor(['--unknown']), /synthetic_lifecycle_arguments_invalid/);
  assert.doesNotThrow(() => new Function(syntheticLifecycle.fixtureMain()));
});
