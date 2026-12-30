'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {productName} = require('../../electron-builder.native.cjs');
const {packages, hostedContext, preflight, ownsInstall, acceleratorResults, lifecycle, outcome, offlineEnvironment} =
  require('../native/woa-device.cjs');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woa-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('WoA requires matching ARM64 package names and digests, with a strictly older baseline', t => {
  const dir = temporary(t);
  const write = (version, bytes = version) => {
    const name = 'AppleMusicDownloader-' + version + '-Setup-arm64.exe';
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(file + '.sha256', hash(file) + '  ' + name + '\r\n');
    return file;
  };
  const installer = write(VERSION);
  const baseline = write('1.0.0-beta.1');
  assert.deepEqual(packages({installer, baseline}).map(p => p.version), ['1.0.0-beta.1', VERSION]);
  assert.equal(packages({installer}).length, 1);
  assert.throws(() => packages({installer, baseline: installer}), /older_baseline_required/);
  assert.throws(() => packages({installer, baseline: write('9.0.0')}), /older_baseline_required/);
  assert.throws(() => packages({installer, baseline: write('1.0.0-beta.2', VERSION)}), /older_baseline_required/);
  assert.throws(() => packages({installer: baseline}), /target_version_mismatch/);
  assert.throws(() => packages({installer: installer.replace('-arm64', '')}), /installer_invalid/);
  fs.appendFileSync(baseline, 'changed');
  assert.throws(() => packages({installer, baseline}), /checksum_invalid/);
  fs.unlinkSync(installer + '.sha256');
  assert.throws(() => packages({installer}), /checksum_missing/);
});

test('WoA preflight refuses occupied accounts, existing NSIS registrations, other architectures and servers', () => {
  const clean = {arm64: true, windowsClient: true, build: 26100, install: [], uninstall: [],
    shortcuts: false, existing: false, running: false};
  assert.doesNotThrow(() => preflight(clean));
  for (const change of [{arm64:false}, {windowsClient:false}, {build:19045}, {existing:true}, {shortcuts:true},
    {running:true}, {install:[{}]}, {uninstall:[{}]}]) assert.throws(() => preflight({...clean, ...change}), /woa_/);
  const env = offlineEnvironment('scratch');
  assert.equal(env.GOPROXY, 'off');
  assert.equal(env.GOTOOLCHAIN, 'local');
  assert.equal(env.GOWORK, 'off');
});

test('NSIS ownership requires the correct user, directory, version and exact uninstaller without extra arguments', () => {
  const directory = 'D:\\中文 WoA\\installed';
  const hive = 'CurrentUser';
  const install = {location: directory, hive};
  const entry = {hive, version: VERSION, command: '"' + directory + '\\Uninstall ' + productName + '.exe" /currentuser'};
  const state = {install:[install], uninstall:[entry], running:false};
  assert.ok(ownsInstall(state, directory, VERSION));
  for (const change of [{install:[]}, {uninstall:[]}, {running:true}, {install:[install, {...install, hive:'LocalMachine'}]},
    {install:[{...install,location:directory + '2'}]}, {uninstall:[{...entry,version:'9.0.0'}]},
    {uninstall:[{...entry,command:entry.command + ' /delete-app-data'}]},
    {uninstall:[{...entry,command:entry.command.replace('installed', 'unrelated')}]}]) {
    assert.equal(ownsInstall({...state, ...change}, directory, VERSION), false);
  }
});

const fixture = 'TestQEMUAcceleratorFallbackFixture';
const testResult = (events, status = 0) => ({status, stdout: events.map(e => JSON.stringify(e)).join('\n')});
const trace = [
  {Test:fixture + '/whpx', Action:'output', Output:'    accelerator_test.go:248: woa_boot guest=aarch64 session=needs_login accelerator=whpx fallback="" boot_ms=920\n'},
  {Test:fixture + '/whpx', Action:'pass'},
  {Test:fixture + '/fallback', Action:'output', Output:'    accelerator_test.go:248: woa_boot guest=aarch64 session=needs_login accelerator=tcg fallback="native_guest_not_ready" boot_ms=9231\n'},
  {Test:fixture + '/fallback', Action:'pass'},
  {Test:fixture, Action:'pass'},
];

test('WoA requires both measured boots, the expected timeout and explicit Go passes', () => {
  const result = acceleratorResults(testResult(trace));
  assert.deepEqual(result.boots.map(b => [b.accelerator,b.fallback,b.bootMs]), [['whpx',null,920],['tcg','native_guest_not_ready',9231]]);
  for (const missing of trace) assert.throws(() => acceleratorResults(testResult(trace.filter(e => e !== missing))));
  for (const cause of ['native_guest_exited','']) {
    assert.throws(() => acceleratorResults(testResult(trace.map(e =>
      e.Output ? {...e, Output:e.Output.replace('native_guest_not_ready', cause)} : e))), /evidence_invalid/);
  }
  assert.throws(() => acceleratorResults(testResult([...trace,{Action:'skip'}])));
  assert.throws(() => acceleratorResults(testResult(trace,1)));
  assert.throws(() => acceleratorResults({status:null,error:Error('timeout')}));
  const unavailable = {Test:fixture, Action:'output', Output:'WHPX is not available on the requested fixture host'};
  assert.deepEqual(acceleratorResults(testResult([unavailable,{Test:fixture,Action:'fail'}],1)),
    {whpx:'unavailable', fallback:'not_run'});
});

function simulated(t, options = {}) {
  const work = temporary(t);
  const scratch = path.join(work, 'scratch');
  fs.mkdirSync(scratch);
  const data = path.join(scratch, 'profile/native-v2');
  const disk = path.join(data, 'runtime', options.legacyDisk ? 'data.img' : 'data-arm64.img');
  const jobs = path.join(data, 'jobs.db');
  const report = {launches: [], upgrade: options.one ? 'missing_baseline' : 'pending'};
  const calls = [];
  const inputs = (options.one ? ['new'] : ['old','new']).map(version => ({version}));
  if (options.ci) Object.assign(report,{mode:'ci-tcg',packages:inputs,
    acceleration:{tcg:'not_run',whpx:'not_run',fallback:'not_run'}});
  const ops = {
    install(pkg) {
      calls.push('install ' + pkg.version);
      if (options.conflict) throw Error('woa_installation_ownership_unconfirmed');
      if (options.replaceDisk && pkg.version === 'new') fs.appendFileSync(disk, 'replaced');
      if (options.replaceJobs && pkg.version === 'new') {
        fs.renameSync(jobs, jobs + '.old');
        fs.writeFileSync(jobs, 'new database');
      }
    },
    assertOwned() { calls.push('recheck'); },
    installedRuntime(_dir,version) { return version + '/bundle.json'; },
    launch(_dir,version,manifest,env) {
      assert.equal(env.TEMP,scratch);
      assert.equal(manifest,version + '/bundle.json');
      calls.push('launch ' + version);
      if (options.fail) throw Error('private path not for evidence');
      fs.mkdirSync(path.dirname(disk), {recursive:true});
      if (!fs.existsSync(disk)) fs.writeFileSync(disk, 'blank');
      if (!fs.existsSync(jobs)) fs.writeFileSync(jobs, 'fixture jobs and settings');
      if (options.ci) return {accelerator:'tcg', acceleratorFallback:null, runtimePhase:'ready',
        guestMachine:'aarch64',sessionState:'needs_login',realAccountsUsed:0,mediaRequestsAttempted:0,
        ...options.override?.[version]};
      return {accelerator:options.tcg ? 'tcg' : 'whpx', sessionState:'needs_login'};
    },
    accelerators() {
      calls.push('accelerators');
      return options.unavailable ? {whpx:'unavailable',fallback:'not_run'} : {whpx:'passed',fallback:'passed'};
    },
    removeInstalled(_dir, version) {
      calls.push('uninstall ' + version);
      if (options.residual) throw Error('woa_uninstall_residual');
    },
  };
  lifecycle(inputs, work, report, ops);
  return {report, calls, status:outcome(report)};
}

test('WoA runs both installed versions with a shared disposable disk, checks hardware, then uninstalls', t => {
  const {report,calls,status} = simulated(t);
  assert.deepEqual(calls,['install old','launch old','recheck','install new','launch new','accelerators','uninstall new']);
  assert.equal(report.profilePreserved,true);
  assert.equal(status,'passed');
});

test('one package or no WHPX is incomplete, unexpected TCG and lost state fail acceptance', t => {
  assert.equal(simulated(t,{one:true}).status,'incomplete');
  assert.equal(simulated(t,{tcg:true,unavailable:true}).status,'incomplete');
  assert.equal(simulated(t,{tcg:true}).status,'failed');
  assert.equal(simulated(t,{legacyDisk:true}).status,'passed');
  assert.equal(simulated(t,{replaceDisk:true}).report.failure,'woa_profile_not_preserved');
  assert.equal(simulated(t,{replaceJobs:true}).report.failure,'woa_profile_not_preserved');
  assert.equal(simulated(t,{residual:true}).status,'failed');
});

test('failure cleanup targets only a confirmed installation and exports no raw exception text', t => {
  const failed = simulated(t,{fail:true});
  assert.equal(failed.status,'failed');
  assert.equal(failed.calls.at(-1),'uninstall old');
  assert.doesNotMatch(JSON.stringify(failed.report),/private path/);
  const conflict = simulated(t,{conflict:true});
  assert.equal(conflict.status,'failed');
  assert.deepEqual(conflict.calls,['install old']);
});

test('CI requires an explicit hosted ARM64 job and pinned input, independent of physical device mode', () => {
  const env = {GITHUB_ACTIONS:'true', RUNNER_ENVIRONMENT:'github-hosted', RUNNER_OS:'Windows',
    RUNNER_ARCH:'ARM64', GITHUB_JOB:'woa-tcg', GITHUB_SHA:'a'.repeat(40), WOA_KIT_SHA256:'b'.repeat(64)};
  assert.deepEqual(hostedContext(env), {commit:env.GITHUB_SHA,kitSHA256:env.WOA_KIT_SHA256});
  for (const key of Object.keys(env)) assert.throws(() => hostedContext({...env,[key]:undefined}), /hosted_arm64_required/);
  for (const change of [{RUNNER_ENVIRONMENT:'self-hosted'}, {RUNNER_ARCH:'X64'}, {GITHUB_JOB:'installer'}]) {
    assert.throws(() => hostedContext({...env,...change}), /hosted_arm64_required/);
  }
});

test('CI requires both installed versions to boot directly under TCG without a WHPX fixture', t => {
  const {status,report,calls} = simulated(t,{ci:true});
  assert.equal(status,'passed');
  assert.deepEqual(calls,['install old','launch old','recheck','install new','launch new','uninstall new']);
  assert.deepEqual(report.acceleration,{whpx:'not_run',fallback:'not_run',tcg:'passed'});
  assert.equal(report.profilePreserved,true);
  assert.equal(outcome({...report,mode:'offline'}),'failed');
  assert.equal(outcome({...report,packages:report.packages.slice().reverse()}),'failed');
  for (const problem of [{one:true},{residual:true},{conflict:true},{replaceDisk:true},{fail:true}]) {
    assert.equal(simulated(t,{ci:true,...problem}).status,'failed');
  }
});

test('CI never counts fallback, WHPX, an unready guest or account activity as a direct TCG boot', t => {
  for (const version of ['old','new']) {
    for (const change of [{accelerator:'whpx'},{acceleratorFallback:'native_guest_not_ready'},
      {runtimePhase:'starting'},{guestMachine:'x86_64'},{sessionState:'authenticated'},
      {realAccountsUsed:1},{mediaRequestsAttempted:1}]) {
      const {status,report,calls} = simulated(t,{ci:true,override:{[version]:change}});
      assert.equal(status,'failed');
      assert.equal(report.failure,'woa_direct_tcg_required');
      assert.equal(calls.at(-1),'uninstall ' + version);
      assert.ok(!calls.includes('accelerators'));
    }
  }
});
