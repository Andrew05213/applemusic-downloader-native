'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {DatabaseSync} = require('node:sqlite');
const {ROOT, hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const history = require('../native/woa-history.cjs');
const {context, historyContext, readPackage, roundTrip, nativeContext, nativeGuest, nativeUpgrade} = require('../native/woa-switch.cjs');
const {isolatedRuntime} = require('../../electron/native-cloud-arm64-preview');
const {makeManifest} = require('../../electron/build-native-runtime');
const env = {GITHUB_ACTIONS:'true', RUNNER_ENVIRONMENT:'github-hosted', RUNNER_OS:'Windows',
  RUNNER_ARCH:'ARM64', GITHUB_JOB:'woa-switch', GITHUB_SHA:'a'.repeat(40), WOA_FIRST:'amd64',
  WOA_AMD64_PROOF:'b'.repeat(64), WOA_ARM64_PROOF:'c'.repeat(64)};

test('ARM64 preview gates both round trips on separately pinned, same-run full installers', () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(fs.readFileSync(path.join(ROOT,'.github/workflows/preview-arm64.yml'),'utf8'));
  const guest = workflow.jobs['woa-x64-guest'];
  assert.equal(guest.needs,'installer-x64');
  assert.equal(guest['runs-on'],'windows-2025');
  assert.doesNotMatch(JSON.stringify(guest),/continue-on-error|CloudRelease|WHPX/);
  const input = guest.steps.find(s=>s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(input.with['artifact-ids'],'${{ needs.installer-x64.outputs.preview_id }}');
  assert.equal(input.with.path,'.artifacts/woa-switch/amd64');
  const boot = guest.steps.find(s=>s.id==='x64-guest');
  assert.equal(boot.run,'./electron/native-ci-windows.ps1 -WoAX64Guest');
  assert.equal(boot.env.WOA_AMD64_PROOF,'${{ needs.installer-x64.outputs.proof_sha256 }}');
  const reports = guest.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact@'));
  assert.deepEqual(reports.map(s=>s.with.path),['.artifacts/woa-x64-guest-report.json']);
  assert.equal(reports[0].with.name,'native-woa-x64-guest-evidence');
  const job = workflow.jobs['woa-switch'];
  assert.deepEqual(job.needs,['installer','installer-x64']);
  assert.equal(job['runs-on'],'windows-11-arm');
  assert.deepEqual(job.strategy,{'fail-fast':false,matrix:{first:['amd64','arm64']}});
  assert.doesNotMatch(JSON.stringify(job),/continue-on-error|WHPX|synthetic-electron|--ci-tcg/);
  const downloads = job.steps.filter(s=>s.uses?.startsWith('actions/download-artifact@'));
  const run = job.steps.find(s=>s.id==='switch-test');
  assert.equal(run.run,'node test/native/woa-switch.cjs --run');
  assert.equal(run.env.WOA_FIRST,'${{ matrix.first }}');
  for (const [id,arch,suffix] of [['installer','arm64',''],['installer-x64','amd64','-x64']]) {
    const build = workflow.jobs[id];
    assert.equal(build.steps.find(s=>s.id==='build').run,'node electron/native-cloud-arm64-preview.js windows'+suffix);
    assert.equal(build.outputs.preview_id,'${{ steps.preview.outputs.artifact-id }}');
    assert.equal(build.outputs.proof_sha256,'${{ steps.build.outputs.proof_sha256 }}');
    const preview = build.steps.find(s=>s.id==='preview');
    assert.ok(preview.with.path.includes('native-'+arch+'-preview-evidence.json'));
    assert.equal(preview.with['retention-days'],arch==='arm64'?7:1);
    const download = downloads.find(s=>s.with.path==='.artifacts/woa-switch/'+arch);
    assert.equal(download.with['artifact-ids'],'${{ needs.'+id+'.outputs.preview_id }}');
    assert.equal(run.env['WOA_'+arch.toUpperCase()+'_PROOF'],'${{ needs.'+id+'.outputs.proof_sha256 }}');
    assert.ok(job.steps.indexOf(run)>job.steps.indexOf(download));
  }
  const uploads = job.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].with.path,'.artifacts/woa-switch-report.json');
  assert.equal(uploads[0].with.name,'native-woa-switch-${{ matrix.first }}-evidence');
});

test('installed UI must read back saved defaults, history and download settings without reseeding', async () => {
  const {switchProfile} = require('../native/native-electron-live.cjs');
  const defaults = new Map();
  const listRequests = [];
  const prefs = {settings:{language:'en'}};
  const parallel = {};
  const jobs = [];
  const directory = path.join(os.tmpdir(),'downloads');
  const api = async (target,options) => {
    if (target==='/api/native/state') return {downloadDirectory:directory};
    if (target.startsWith('/api/v1/jobs?')) {
      listRequests.push(target);
      return {jobs};
    }
    if (target==='/api/v1/settings/download') {
      if (options?.method==='PUT') Object.assign(prefs,{settings:options.body,overridden:true});
      return prefs;
    }
    assert.equal(target,'/api/v1/settings/download-concurrency');
    if (options?.method==='PUT') Object.assign(parallel,options.body,{overridden:true});
    return parallel;
  };
  const owner = {async evaluate(fn,seed) {
    const localStorage = {getItem:key=>defaults.get(key),setItem:(key,value)=>defaults.set(key,value)};
    const evaluate = require('node:vm').runInNewContext('('+fn.toString()+')',{window:{nativeDesktop:{api}},localStorage});
    return structuredClone(await evaluate(seed));
  }};
  assert.equal(await switchProfile(owner,true,true),'seeded');
  assert.deepEqual(listRequests,['/api/v1/jobs?limit=30']);
  await assert.rejects(switchProfile(owner,false),assert.AssertionError);
  jobs.push({id:'woa-history',status:'succeeded'});
  assert.equal(await switchProfile(owner,false),'restored');
  assert.equal(listRequests.at(-1),'/api/v1/jobs?limit=30&summary=true');
  parallel.downloadConcurrency=3;
  await assert.rejects(switchProfile(owner,false),assert.AssertionError);
  parallel.downloadConcurrency=2;
  defaults.clear();
  await assert.rejects(switchProfile(owner,false),assert.AssertionError);
});

test('switch diagnostics keep only known checkpoints and safe guest state on failure', () => {
  const {switchDiagnostics} = require('../native/woa-device.cjs');
  const runtime = {phase:'failed',stage:'runtime_boot',code:'native_guest_exited',
    accelerator:'tcg',guestBootEvent:'init_start',processExitCode:1};
  const raw = {checkpoint:'login_window',failure:'private error',evidence:'private path',
    switchRuntime:{...runtime,private:'private diagnostic'}};
  assert.deepEqual(switchDiagnostics('log\n'+JSON.stringify(raw)),{checkpoint:'login_window',runtime});
  assert.deepEqual(switchDiagnostics('no JSON'),{checkpoint:'no_result'});
  assert.doesNotMatch(JSON.stringify(switchDiagnostics(JSON.stringify({...raw,checkpoint:'private'}))),/private/);
});

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woa-switch-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function smoke(arch) {
  return {passed:true, startupOnly:true, packagedIdentityVerified:true, isolatedProfileVerified:true,
    visibleMainAndStartupTraceVerified:true, automaticUnifiedLogin:true, runtimePhase:'ready',
    sessionState:'needs_login', accelerator:'tcg', acceleratorFallback:null, realAccountsUsed:0,
    mediaRequestsAttempted:0, electronArchitecture:arch==='amd64'?'x64':'arm64',
    guestMachine:arch==='amd64'?'x86_64':'aarch64'};
}

test('WoA switch is hosted-only and binds each audited installer to its own job output and commit', t => {
  for (const key of Object.keys(env)) assert.throws(() => context({...env,[key]:undefined}), /switch_context/);
  for (const change of [{RUNNER_ENVIRONMENT:'self-hosted'}, {GITHUB_JOB:'woa-tcg'}, {RUNNER_ARCH:'X64'},
    {WOA_FIRST:'x86'}, {WOA_ARM64_PROOF:env.WOA_AMD64_PROOF}]) {
    assert.throws(() => context({...env,...change}), /switch_context/);
  }
  const dir = temporary(t);
  const run = context(env);
  for (const arch of ['amd64','arm64']) {
    const folder = path.join(dir,arch);
    const installer = 'AppleMusicDownloader-' + VERSION + (arch==='amd64'?'-Setup.exe':'-Setup-arm64.exe');
    const file = path.join(folder,'installers','unique',installer);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,arch);
    fs.writeFileSync(file+'.sha256',hash(file)+'  '+installer+'\n');
    const proof = path.join(folder,'native-'+arch+'-preview-evidence.json');
    const value = {passed:true, preview:true, releaseCreated:false, version:VERSION, architecture:arch,
      installer, installerSHA256:hash(file), installerBytes:arch.length, commit:run.commit,
      host:{nodeArchitecture:smoke(arch).electronArchitecture}, packagedSmoke:smoke(arch),
      installerAudit:{architecture:arch, filesCompared:300, archiveSHA256:'e'.repeat(64)},
      runtimeManifestSHA256:'f'.repeat(64)};
    fs.writeFileSync(proof,JSON.stringify(value));
    run.proofs[arch] = hash(proof);
    assert.equal(readPackage(dir,arch,run).absolute,file);
    assert.throws(() => readPackage(dir,arch,{...run,commit:'d'.repeat(40)}), /proof_invalid/);
    fs.appendFileSync(proof,' ');
    assert.throws(() => readPackage(dir,arch,run), /proof_changed/);
    run.proofs[arch] = hash(proof);
    fs.appendFileSync(file+'.sha256','bad');
    assert.throws(() => readPackage(dir,arch,run), /installer_mismatch/);
    fs.writeFileSync(file+'.sha256',hash(file)+'  '+installer+'\n');
    fs.appendFileSync(file,'bad');
    assert.throws(() => readPackage(dir,arch,run), /installer_mismatch/);
  }
});

test('x64 isolated runtime is opt-in and rejects substituted files', t => {
  const root = temporary(t);
  for (const name of ['guest/vmlinuz','guest/initramfs.cpio.zst','guest/system.qcow2','guest/data.img',
    'qemu/qemu-system-x86_64.exe','qemu/share/bios-256k.bin','notices/wrapper-LICENSE']) {
    fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});
    fs.writeFileSync(path.join(root,name),name);
  }
  const manifest = makeManifest(root,{arch:'amd64',isolated:false});
  const file = path.join(root,'bundle.json');
  fs.writeFileSync(file,JSON.stringify(manifest));
  assert.throws(() => isolatedRuntime(root,path.join(root,'wrong'),hash(file)), /bundle_invalid/);
  const result = isolatedRuntime(root,path.join(root,'offline'),hash(file),'amd64');
  assert.deepEqual(JSON.parse(fs.readFileSync(result)),{...manifest,isolated:true});
  fs.appendFileSync(path.join(root,'guest/data.img'),'changed');
  assert.throws(() => isolatedRuntime(root,path.join(root,'other'),hash(file),'amd64'), /payload_changed/);
});

function createHistoryDatabase(sql) {
  sql("CREATE TABLE jobs(id PRIMARY KEY,url,quality,existing_policy,status,created_at,updated_at,finished_at,output_directory,deleted_at);" +
    "CREATE TABLE service_settings(key PRIMARY KEY,value);" +
    "INSERT INTO service_settings VALUES('native_download_directory','initial'),('download_concurrency','2')," +
    `('downloadPreferences.v1','{"language":"fr-CA"}');`);
}

function run(t, first, issue, historical = false, sourceVersion = history.version) {
  const work = temporary(t);
  const profile = path.join(work,'profile');
  const data = path.join(profile,'native-v2');
  const jobs = path.join(data,'jobs.db');
  const disk = arch => path.join(data,'runtime',historical && arch==='amd64'?'data.img':'data-'+arch+'.img');
  const versionOf = arch => historical && arch==='amd64' ? sourceVersion : VERSION;
  const calls = [];
  const report = {first,sourceVersion,steps:[],mode:historical?'ci-history':'ci-switch'};
  if (issue==='existing') fs.mkdirSync(profile);
  function sql(query) {
    const db = new DatabaseSync(jobs);
    try { db.exec(query); } finally { db.close(); }
  }
  let current;
  const ops = {
    install({arch}) {
      assert.equal(current,undefined);
      if (issue==='ownership') throw Error('ownership');
      current = arch;
      calls.push('install '+arch);
      if (arch==='arm64' && issue==='legacyInstall') fs.writeFileSync(disk('amd64'),Buffer.of(99),{flag:'r+'});
    },
    historicalRuntime(_directory,scratch) {
      assert.ok(historical && current==='amd64');
      return path.join(scratch,'bundle.json');
    },
    installedRuntime(_directory, version, scratch, _expected, arch) {
      assert.equal(version,VERSION);
      assert.equal(arch,current);
      return path.join(scratch,'bundle.json');
    },
    launch(_directory, version, _manifest, options, {arch,check,legacy}) {
      assert.equal(version,versionOf(arch));
      assert.equal(legacy,historical && arch==='amd64');
      assert.equal(current,arch);
      assert.equal(check,report.steps.length===1?'seeded':'restored');
      assert.equal(options.WOA_CHECK,check);
      calls.push('launch '+arch);
      fs.mkdirSync(path.dirname(disk(arch)),{recursive:true});
      const bytes = Buffer.alloc(2048);
      Buffer.from('5d3be52649264d35b4f52b8ec0784c0'+(arch==='amd64'?'1':'2'),'hex').copy(bytes,0x468);
      bytes[0] = report.steps.length;
      if (legacy) {
        bytes.writeUInt16LE(0xef53,0x438);
        if (issue!=='legacyHeader') bytes.write('AMDLV2',0x478);
      }
      fs.writeFileSync(disk(arch),bytes);
      if (legacy) {
        fs.truncateSync(disk(arch),67108864);
        if (issue==='legacyMissing') fs.renameSync(disk(arch),disk(arch)+'.old');
        if (issue==='legacyName') fs.renameSync(disk(arch),path.join(data,'runtime','data-amd64.img'));
      }
      if (!fs.existsSync(jobs)) {
        createHistoryDatabase(sql);
      }
      if (report.steps.length===2) {
        if (issue==='foreign') fs.writeFileSync(disk(first),Buffer.of(9),{flag:'r+'});
        if (issue==='task') sql('DELETE FROM jobs');
        if (issue==='directory') sql("UPDATE service_settings SET value='reset' WHERE key='native_download_directory'");
        if (issue==='prefs') sql("UPDATE service_settings SET value='3' WHERE key='download_concurrency'");
        if (issue==='wrong') return smoke(first);
        if (issue==='fallback') return {...smoke(arch),acceleratorFallback:'native_guest_exited'};
        if (issue==='account') return {...smoke(arch),realAccountsUsed:1};
      }
      if (issue==='replace' && report.steps.length===3) {
        fs.renameSync(disk(first),disk(first)+'.old');
        fs.writeFileSync(disk(first),bytes);
      }
      if (arch==='amd64') return {scope:legacy?history.scope:'installed-x64-profile-on-woa',profileVerified:true,
        electronArchitecture:'x64',guestRequired:false,guestReady:false,runtimePhase:'failed',
        realAccountsUsed:0,mediaRequestsAttempted:0};
      return smoke(arch);
    },
    removeInstalled(_directory,version) {
      assert.equal(version,versionOf(current));
      if (issue==='legacyReplace' && current==='amd64') {
        fs.renameSync(disk(current),disk(current)+'.old');
        fs.copyFileSync(disk(current)+'.old',disk(current));
      }
      if (issue==='legacyLast' && current==='arm64') sql("UPDATE jobs SET existing_policy='skip'");
      calls.push('uninstall '+current);
      current = undefined;
      if (issue==='residual') throw Error('woa_uninstall_residual');
      if (issue==='marker') fs.writeFileSync(path.join(profile,'.native-fixture'),'reset');
      if (issue==='last' && report.steps.length===3) sql('DELETE FROM jobs');
    },
  };
  const invoke = () => roundTrip({amd64:{arch:'amd64',version:versionOf('amd64')},arm64:{arch:'arm64'}},work,profile,report,ops);
  return {invoke,report,calls};
}

test('historical migration uses the public stable installer, current ARM64 proof and only a summary artifact', () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(fs.readFileSync(path.join(ROOT,'.github/workflows/preview-arm64.yml'),'utf8'));
  const job = workflow.jobs['woa-history'];
  assert.equal(job.needs,'installer');
  assert.equal(job['runs-on'],'windows-11-arm');
  assert.doesNotMatch(JSON.stringify(job),/continue-on-error|installer-x64|WOA_FIRST|GH_TOKEN|secrets\.|--run\b/);
  const input = job.steps.find(s=>s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(input.with['artifact-ids'],'${{ needs.installer.outputs.preview_id }}');
  assert.equal(input.with.path,'.artifacts/woa-switch/arm64');
  const stage = job.steps.find(s=>s.run?.includes('curl.exe'));
  assert.deepEqual(job.strategy.matrix.include.map(item=>item.version),['1.0.5','1.1.0-beta.3']);
  assert.equal(job.env.WOA_HISTORY_VERSION,'${{ matrix.version }}');
  assert.ok(stage.run.includes('https://github.com/Andrew05213/applemusic-downloader-native/releases/download/v$version'));
  assert.ok(stage.run.includes('AppleMusicDownloader-$version-Setup.exe'));
  assert.ok(stage.run.includes("'.artifacts/woa-switch/legacy-x64'"));
  const run = job.steps.find(s=>s.id==='history-test');
  assert.ok(job.steps.indexOf(input)<job.steps.indexOf(stage) && job.steps.indexOf(stage)<job.steps.indexOf(run));
  assert.equal(run.run,'node test/native/woa-switch.cjs --history');
  assert.deepEqual(run.env,{WOA_ARM64_PROOF:'${{ needs.installer.outputs.proof_sha256 }}'});
  const reports = job.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact@'));
  assert.deepEqual(reports.map(s=>s.with.path),['.artifacts/woa-history-report.json']);
  assert.equal(reports[0].with.name,'${{ matrix.report }}');
  assert.deepEqual(job.strategy.matrix.include.map(item=>item.report),['native-woa-history-evidence','native-woa-history-beta3-evidence']);
  assert.equal(reports[0].with['retention-days'],7);
  assert.equal(reports[0].with['if-no-files-found'],'error');
});

test('history requires its hosted ARM64 job and rejects a matching but substituted checksum pair', t => {
  const hosted = {...env,GITHUB_JOB:'woa-history',WOA_HISTORY_VERSION:'1.0.5'};
  assert.equal(historyContext({...hosted,WOA_HISTORY_VERSION:'1.1.0-beta.3'}).sourceVersion,'1.1.0-beta.3');
  assert.throws(()=>historyContext({...hosted,WOA_HISTORY_VERSION:'1.1.0-beta.2'}),/version_invalid/);
  delete hosted.WOA_AMD64_PROOF;
  delete hosted.WOA_FIRST;
  assert.deepEqual(historyContext(hosted),{commit:env.GITHUB_SHA,first:'amd64',sourceVersion:'1.0.5',
    proofs:{arm64:env.WOA_ARM64_PROOF}});
  for (const change of [{GITHUB_JOB:'woa-switch'},{RUNNER_ARCH:'X64'},{RUNNER_OS:'Linux'},
    {GITHUB_ACTIONS:'false'},{RUNNER_ENVIRONMENT:'self-hosted'},{GITHUB_SHA:''},{WOA_ARM64_PROOF:''}]) {
    assert.throws(()=>historyContext({...hosted,...change}),/history_context_invalid/);
  }
  const dir = temporary(t);
  const file = path.join(dir,history.name);
  fs.writeFileSync(file,'replacement');
  fs.writeFileSync(file+'.sha256',hash(file)+'  '+history.name+'\n');
  assert.throws(()=>history.installer(dir),/history_file_mismatch/);
  fs.writeFileSync(file+'.sha256','25c5d9b2812bf5103328042246dc233eb00a58dc5304b67b1ab19f5891b921dd  '+history.name+'\n');
  assert.throws(()=>history.installer(dir),/history_file_mismatch/);
  fs.writeFileSync(path.join(dir,'Apple Music Downloader Native.exe'),'other release');
  assert.throws(()=>history.installedRuntime(dir,dir),/history_file_mismatch/);
});

test('only verified historical x64 may omit the guide and report a known emulator exit', () => {
  const {x64ProfileEvidence} = require('../native/woa-device.cjs');
  const legacy = {arch:'amd64',check:'seeded',legacy:true,sourceVersion:history.version};
  const rt = {phase:'failed',stage:'runtime_boot',code:'native_guest_exited',processExitCode:0xc00000ff,accelerator:'tcg'};
  const raw = {scope:history.scope,localVersion:history.version,passed:true,profileCheck:'seeded',
    packagedIdentityVerified:true,isolatedProfileVerified:true,electronArchitecture:'x64',realAccountsUsed:0,
    mediaRequestsAttempted:0,sessionState:'unverified',switchRuntime:rt};
  const read = (change={},options=legacy,version=history.version)=>x64ProfileEvidence({...raw,...change},version,options);
  assert.equal(read().guestReady,false);
  assert.equal(read({switchRuntime:{...rt,processExitCode:0xc0000028}}).guestRequired,false);
  assert.equal(read({sessionState:'needs_login',switchRuntime:{phase:'ready',accelerator:'tcg'}}).guestReady,true);
  assert.throws(()=>read({localVersion:VERSION},legacy,VERSION),/x64_profile_failed/);
  assert.throws(()=>read({},{...legacy,legacy:false}),/x64_profile_failed/);
  for (const change of [{scope:'installed-x64-profile-on-woa'},{arm64Migration:'guest_failed'},
    {sessionState:'authenticated'},{profileCheck:'restored'},{switchRuntime:{...rt,processExitCode:1}},
    {switchRuntime:{...rt,code:'native_state_invalid'}},{switchRuntime:{...rt,accelerator:'whpx'}}]) {
    assert.throws(()=>read(change),/x64_profile_failed/);
  }
});

for (const source of ['1.0.5','1.1.0-beta.3']) test(source+' migrates once, preserving data.img, SQLite history and preferences across both uninstalls', t => {
  const {invoke,report,calls} = run(t,'amd64',null,true,source);
  invoke();
  assert.deepEqual(calls,['install amd64','launch amd64','uninstall amd64','install arm64','launch arm64','uninstall arm64']);
  assert.deepEqual(report.steps.map(s=>[s.version,s.profile,s.preserved,s.uninstall]),
    [[source,'seeded',true,'removed'],[VERSION,'restored',true,'removed']]);
  assert.equal(report.steps[0].launch.guestReady,false);
  assert.deepEqual(report.steps[1].launch,smoke('arm64'));
  for (const field of ['legacyDiskPreserved','separateArm64Disk','profilePreserved','disksPreserved',
    'taskHistoryPreserved','downloadSettingsPreserved']) assert.equal(report[field],true,field);
  assert.doesNotMatch(JSON.stringify(report),/example\.invalid|fr-CA|jobs\.db|downloads/);
});

test('historical migration stops on lost or replaced data at each boundary and cleans up owned installs', t => {
  for (const [issue,pattern,stage] of [
    ['legacyMissing',/switch_disk_missing/,'profile'],
    ['legacyHeader',/history_disk_invalid/,'profile'],['legacyName',/switch_unexpected_disk/,'profile'],
    ['legacyReplace',/switch_disk_changed/,'after_uninstall'],['legacyInstall',/switch_disk_changed/,'install'],
    ['foreign',/switch_disk_changed/,'profile'],['task',/switch_data_lost/,'profile'],
    ['directory',/switch_data_lost/,'profile'],['prefs',/switch_data_lost/,'profile'],
    ['legacyLast',/switch_data_lost/,'after_uninstall'],['fallback',/direct_tcg_required/,'launch'],
  ]) {
    const {invoke,report,calls} = run(t,'amd64',issue,true);
    assert.throws(invoke,pattern,issue);
    assert.equal(report.stage,stage,issue);
    assert.equal(report.legacyDiskPreserved,undefined);
    assert.match(calls.at(-1),/^uninstall /);
    if (issue==='legacyInstall') assert.ok(!calls.includes('launch arm64'));
  }
});

test('native x64 guest needs its own hosted Windows x64 job and a clean user', () => {
  const {preflight} = require('../native/woa-device.cjs');
  const hosted = {...env,RUNNER_ARCH:'X64',GITHUB_JOB:'woa-x64-guest'};
  assert.deepEqual(nativeContext(hosted),{commit:env.GITHUB_SHA,proofs:{amd64:env.WOA_AMD64_PROOF}});
  for (const key of ['GITHUB_ACTIONS','RUNNER_ENVIRONMENT','RUNNER_OS','RUNNER_ARCH','GITHUB_JOB','GITHUB_SHA','WOA_AMD64_PROOF']) {
    assert.throws(()=>nativeContext({...hosted,[key]:undefined}),/x64_context_invalid/);
  }
  assert.throws(()=>nativeContext(env),/x64_context_invalid/);
  const state = {x64:true,arm64:false,windowsClient:false,build:26100,existing:false,
    running:false,install:[],uninstall:[],shortcuts:false};
  preflight(state,'amd64');
  assert.throws(()=>preflight(state),/windows_11_arm64/);
  assert.throws(()=>preflight({...state,arm64:true},'amd64'),/native_x64_required/);
  assert.throws(()=>preflight({...state,existing:true},'amd64'),/clean_windows_user/);
});

test('native x64 installs the pinned payload, requires a full boot with the selected accelerator and always uninstalls after launch', t => {
  const valid = [{},{accelerator:'whpx'},{acceleratorFallback:'native_guest_exited'}];
  for (const change of [...valid,{passed:false},{runtimePhase:'failed'},{guestMachine:'aarch64'},
    {accelerator:'unknown'},{acceleratorFallback:'unknown'},{accelerator:'whpx',acceleratorFallback:'native_guest_exited'},
    {realAccountsUsed:1},{mediaRequestsAttempted:1},{visibleMainAndStartupTraceVerified:false},{automaticUnifiedLogin:false}]) {
    const report = {};
    const pkg = {expected:{}};
    const ops = {
      install(value) { assert.equal(value,pkg); },
      installedRuntime(_dir,version,_scratch,expected,arch) {
        assert.equal(version,VERSION);
        assert.equal(expected,pkg.expected);
        assert.equal(arch,'amd64');
        return 'isolated';
      },
      launch(_dir,_version,manifest,options,switchTest,arch) {
        assert.equal(arch,'amd64');
        assert.equal(switchTest,undefined);
        assert.equal(manifest,'isolated');
        assert.equal(options.GOPROXY,'off');
        return {...smoke(arch),...change};
      },
      removeInstalled() { assert.equal(report.uninstall,'pending'); },
    };
    const runGuest = ()=>nativeGuest(pkg,temporary(t),report,ops);
    if (!valid.includes(change)) assert.throws(runGuest,/smoke_failed|unexpected_fallback/);
    else {
      runGuest();
      assert.deepEqual(report.launch,{...smoke('amd64'),...change});
    }
    assert.equal(report.uninstall,'removed');
  }
});

test('WoA x64 profile evidence never counts as a native guest boot', () => {
  const {x64ProfileEvidence} = require('../native/woa-device.cjs');
  const raw = {scope:'installed-x64-profile-on-woa',arm64Migration:'guest_failed',localVersion:VERSION,passed:true,profileCheck:'restored',
    packagedIdentityVerified:true,isolatedProfileVerified:true,electronArchitecture:'x64',realAccountsUsed:0,
    mediaRequestsAttempted:0,sessionState:'unverified',switchRuntime:{phase:'failed',stage:'runtime_boot',
      accelerator:'tcg',code:'native_guest_exited',processExitCode:0xc00000ff}};
  const read = value=>x64ProfileEvidence(value,VERSION,{arch:'amd64',check:'restored'});
  assert.equal(read(raw).guestReady,false);
  assert.equal(read(raw).arm64Migration,'guest_failed');
  assert.equal(read(raw).guestRequired,false);
  assert.equal(read({...raw,arm64Migration:'recommended',sessionState:'needs_login',switchRuntime:{phase:'ready',accelerator:'tcg'}}).guestReady,true);
  assert.throws(()=>require('../../electron/native-cloud-arm64-preview').verifiedSmoke(read(raw),'amd64'),/smoke_failed/);
  for (const change of [{arm64Migration:undefined},{arm64Migration:'recommended'},{profileCheck:'seeded'},{realAccountsUsed:1},{packagedIdentityVerified:false},
    {electronArchitecture:'arm64'},{passed:false},{mediaRequestsAttempted:1},{sessionState:'needs_login'},
    {switchRuntime:{...raw.switchRuntime,code:'native_data_invalid'}},
    {switchRuntime:{...raw.switchRuntime,acceleratorFallback:'native_guest_exited'}}]) {
    assert.throws(()=>read({...raw,...change}),/x64_profile_failed/);
  }
});

for (const first of ['amd64','arm64']) {
  test('WoA round trip keeps both disks and the same SQLite history from '+first, t => {
    const {invoke,report,calls} = run(t,first);
    invoke();
    const other = first==='amd64'?'arm64':'amd64';
    assert.deepEqual(calls,[first,other,first].flatMap(a=>['install '+a,'launch '+a,'uninstall '+a]));
    assert.equal(report.profilePreserved,true);
    assert.equal(report.disksPreserved,true);
    assert.deepEqual(report.steps.map(s=>s.profile),['seeded','restored','restored']);
    assert.ok(report.steps.every(s=>s.uninstall==='removed' && s.preserved));
    for (const step of report.steps) {
      if (step.arch==='amd64') assert.equal(step.launch.guestReady,false);
      else assert.deepEqual(step.launch,smoke('arm64'));
    }
    assert.doesNotMatch(JSON.stringify(report),/woa-history|fr-CA|downloads/);
  });
}
test('WoA ARM64 still requires direct TCG even when the x64 job supports other accelerators', t => {
  const {invoke,report} = run(t,'amd64','fallback');
  assert.throws(invoke,/direct_tcg_required/);
  assert.equal(report.steps.at(-1).uninstall,'removed');
  assert.equal(report.profilePreserved,undefined);
});
test('existing profiles and unowned installations are left alone, every other failure attempts uninstall', t => {
  for (const issue of ['existing','ownership','residual','marker','foreign','task','directory','prefs','wrong','account','fallback','replace','last']) {
    const {invoke,report,calls} = run(t,'arm64',issue);
    assert.throws(invoke,undefined,issue);
    assert.equal(report.profilePreserved,undefined);
    if (issue==='existing'||issue==='ownership') assert.deepEqual(calls,[]);
    else assert.match(calls.at(-1),/^uninstall /);
    if (issue==='residual') assert.equal(report.cleanupFailure,'woa_uninstall_residual');
  }
});

const beta3 = '1.1.0-beta.3';

test('native x64 in-place upgrade is gated on both pinned releases and the same-run installer, exporting only a report',()=>{
  const workflow = require('js-yaml').load(fs.readFileSync(path.join(ROOT,'.github/workflows/preview-arm64.yml'),'utf8'));
  const job = workflow.jobs['woa-x64-upgrade'];
  assert.equal(job.needs,'installer-x64');
  assert.equal(job['runs-on'],'windows-2025');
  assert.equal(job.env.WOA_HISTORY_VERSION,'${{ matrix.version }}');
  assert.equal(job.strategy['fail-fast'],false);
  assert.deepEqual(job.strategy.matrix.include,[
    {version:'1.0.5',report:'native-woa-x64-upgrade-105-evidence'},
    {version:beta3,report:'native-woa-x64-upgrade-evidence'}]);
  assert.doesNotMatch(JSON.stringify(job),/continue-on-error|GH_TOKEN|secrets\.|CloudRelease|--ci-tcg/);
  const input = job.steps.find(s=>s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(input.with['artifact-ids'],'${{ needs.installer-x64.outputs.preview_id }}');
  assert.equal(input.with.path,'.artifacts/woa-switch/amd64');
  const stage = job.steps.find(s=>s.run?.includes('curl.exe'));
  assert.deepEqual(stage,workflow.jobs['woa-history'].steps.find(s=>s.run?.includes('curl.exe')));
  const run = job.steps.find(s=>s.id==='x64-upgrade');
  assert.ok(job.steps.indexOf(stage)>job.steps.indexOf(input) && job.steps.indexOf(stage)<job.steps.indexOf(run));
  assert.equal(run.env.WOA_AMD64_PROOF,'${{ needs.installer-x64.outputs.proof_sha256 }}');
  assert.equal(run.run,'./electron/native-ci-windows.ps1 -WoAX64Upgrade');
  assert.match(fs.readFileSync(path.join(ROOT,'electron/native-ci-windows.ps1'),'utf8'),
    /if \(\$WoAX64Upgrade\) \{\s+& node test\/native\/woa-switch\.cjs --x64-upgrade/);
  const uploads = job.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].with.name,'${{ matrix.report }}');
  assert.equal(uploads[0].with.path,'.artifacts/woa-x64-upgrade-report.json');
  assert.equal(uploads[0].with['retention-days'],7);
  assert.equal(uploads[0].with['if-no-files-found'],'error');
  const valid = {...env,GITHUB_JOB:'woa-x64-upgrade',RUNNER_ARCH:'X64',WOA_HISTORY_VERSION:beta3};
  assert.deepEqual(nativeContext(valid,true),{sourceVersion:beta3,commit:env.GITHUB_SHA,proofs:{amd64:env.WOA_AMD64_PROOF}});
  assert.equal(nativeContext({...valid,WOA_HISTORY_VERSION:'1.0.5'},true).sourceVersion,'1.0.5');
  assert.throws(()=>nativeContext(valid),/x64_context_invalid/);
  for(const change of [{GITHUB_JOB:'woa-x64-guest'},{RUNNER_ARCH:'ARM64'},{RUNNER_ENVIRONMENT:'self-hosted'},
    {WOA_HISTORY_VERSION:'1.1.0-beta.2'},{WOA_HISTORY_VERSION:VERSION},{WOA_AMD64_PROOF:''},{GITHUB_SHA:'main'}]){
    assert.throws(()=>nativeContext({...valid,...change},true),/x64_context_invalid|x64_upgrade_version_invalid/);
  }
});

test('pinned releases must boot the verified x64 bundle despite missing guestMachine',()=>{
  const {legacyStartupState,offlineStartupState} = require('../native/native-electron-live.cjs');
  const runtime = {phase:'ready',sessionVerified:false,accelerator:'whpx'};
  const state = {native:true,runtime,session:{state:'needs_login'}};
  const bundle = {qemu:'qemu/qemu-system-x86_64.exe'};
  assert.equal(legacyStartupState(state,bundle).guestMachine,'x86_64');
  assert.throws(()=>offlineStartupState(state,'amd64'));
  assert.throws(()=>legacyStartupState(state,{qemu:'qemu/qemu-system-aarch64.exe'}));
  for(const change of [{phase:'failed'},{sessionVerified:true},{guestMachine:'aarch64'}]){
    assert.throws(()=>legacyStartupState({...state,runtime:{...runtime,...change}},bundle));
  }
});

function upgradeFixture(t,issue,from=beta3){
  const work=temporary(t), profile=path.join(work,'profile'), data=path.join(profile,'native-v2');
  const disk=path.join(data,'runtime','data.img'), jobs=path.join(data,'jobs.db');
  const source={version:from,arch:'amd64',sha256:history.pin(from).sha256};
  const target={version:VERSION,arch:'amd64',sha256:'d'.repeat(64),expected:{}};
  const calls=[], report={sourceVersion:from};
  let registered;
  function sql(query){
    const db=new DatabaseSync(jobs);
    try{db.exec(query);}finally{db.close();}
  }
  const ops={
    install(pkg,dir){
      assert.equal(dir,path.join(work,'installed'));
      assert.equal(registered,pkg===source?undefined:from);
      registered=pkg.version;
      calls.push('install '+registered);
      if(pkg===source)return;
      if(issue==='overwrite')fs.writeFileSync(disk,Buffer.of(1),{flag:'r+'});
      if(issue==='replace'){
        fs.renameSync(disk,disk+'.old');
        fs.copyFileSync(disk+'.old',disk);
      }
      if(issue==='new-disk')fs.writeFileSync(path.join(data,'runtime','data-amd64.img'),'bad');
      if(issue==='marker')fs.writeFileSync(path.join(profile,'.native-fixture'),'changed');
      if(issue==='task')sql('DELETE FROM jobs');
      if(issue==='directory')sql("UPDATE service_settings SET value='bad' WHERE key='native_download_directory'");
      if(issue==='prefs')sql("UPDATE service_settings SET value='1' WHERE key='download_concurrency'");
    },
    assertOwned(dir,version){
      assert.equal(dir,path.join(work,'installed'));
      assert.equal(version,from);
      assert.equal(registered,version);
      calls.push('owned');
      if(issue==='ownership')throw Error('woa_installation_ownership_unconfirmed');
    },
    historicalRuntime(dir,scratch,version){
      assert.equal(version,from);
      return path.join(scratch,version);
    },
    installedRuntime(dir,version,scratch,expected,arch){
      assert.equal(version,VERSION);
      assert.equal(arch,'amd64');
      assert.equal(expected,target.expected);
      return path.join(scratch,version);
    },
    launch(dir,version,manifest,options,test){
      assert.equal(registered,version);
      assert.equal(manifest,path.join(options.TEMP,version));
      assert.equal(options.GOPROXY,'off');
      assert.equal(test.upgrade,true);
      assert.equal(test.legacy,version===from);
      assert.equal(options.WOA_CHECK,test.legacy?'seeded':'restored');
      calls.push('launch '+version);
      if(test.legacy){
        fs.mkdirSync(path.dirname(disk),{recursive:true});
        const bytes=Buffer.alloc(2048);
        bytes.writeUInt16LE(1,0x434);
        bytes.writeUInt16LE(0xef53,0x438);
        bytes.write('AMDLV2',0x478);
        bytes.write('5d3be52649264d35b4f52b8ec0784c01',0x468,'hex');
        fs.writeFileSync(disk,bytes);
        fs.truncateSync(disk,67108864);
        createHistoryDatabase(sql);
      }else if(issue!=='unused'){
        const fd=fs.openSync(disk,'r+');
        try{fs.writeSync(fd,Buffer.of(2,0),0,2,0x434);}finally{fs.closeSync(fd);}
      }
      const result={...smoke('amd64'),profileCheck:test.check,appearanceCheck:test.check};
      if(!test.legacy && from==='1.0.5' && issue!=='defaults')result.newAppearanceDefaults=true;
      if(issue==='legacy-failed' && test.legacy)result.runtimePhase='failed';
      if(issue==='wrong-guest' && !test.legacy)result.guestMachine='aarch64';
      if(issue==='appearance' && !test.legacy)delete result.appearanceCheck;
      if(issue==='reseed' && !test.legacy)result.profileCheck='seeded';
      return result;
    },
    removeInstalled(dir,version){
      assert.equal(registered,version);
      calls.push('uninstall '+version);
      if(issue==='cleanup')throw Error('woa_uninstall_residual');
      if(issue==='last')sql('DELETE FROM jobs');
    }
  };
  return {calls,report,invoke:()=>nativeUpgrade(source,target,work,profile,report,ops)};
}

test('1.0.5 validates its own trace and checks new defaults on the upgraded UI',async()=>{
  const {assertStartupTrace,upgradeAppearance}=require('../native/native-electron-live.cjs');
  const trace=['entry','ready','single_instance','cache','windows','load_pages','splash_visible','main_visible']
    .map((stage,i)=>({stage,outcome:i?'reached':'begin'}));
  assertStartupTrace(trace,'1.0.5');
  assert.throws(()=>assertStartupTrace(trace,beta3));
  assert.throws(()=>assertStartupTrace(trace.slice(0,-1),'1.0.5'));
  const values={sidebar:'false',savedSidebar:'collapsed',savedTheme:null,savedAccent:null,savedMotion:null};
  const owner={emulateMedia:async()=>{},waitForFunction:async()=>{},evaluate:async()=>values};
  assert.equal(await upgradeAppearance(owner,true,'1.0.5'),'seeded');
  Object.assign(values,{theme:'dark',accent:'red',dark:true,red:true,motion:true,quality:'flac',existing:'fail'});
  assert.equal(await upgradeAppearance(owner,false,'1.0.5'),'restored');
  for(const key of ['sidebar','accent','theme','motion','quality','existing']){
    await assert.rejects(upgradeAppearance({...owner,evaluate:async()=>({...values,[key]:null})},false,'1.0.5'));
  }
});

test('1.0.5 reuses the mounted disk and restores the sidebar while new options use defaults',t=>{
  const {invoke,calls,report}=upgradeFixture(t,null,'1.0.5');
  invoke();
  assert.deepEqual(calls,['install 1.0.5','launch 1.0.5','owned','install '+VERSION,'launch '+VERSION,'uninstall '+VERSION]);
  assert.equal(report.newAppearanceDefaults,true);
  assert.deepEqual(report.steps.map(s=>s.legacyDiskMounts),[1,2]);
  assert.throws(upgradeFixture(t,'defaults','1.0.5').invoke,/defaults_missing/);
});

test('beta.3 is overwritten in the same directory without intermediate uninstall, then both storage layers are rechecked',t=>{
  const {invoke,calls,report}=upgradeFixture(t);
  invoke();
  assert.deepEqual(calls,['install '+beta3,'launch '+beta3,'owned','install '+VERSION,'launch '+VERSION,'uninstall '+VERSION]);
  assert.deepEqual(report.steps.map(step=>step.appearance),['seeded','restored']);
  assert.equal(report.uninstall,'removed');
  for(const field of ['profilePreserved','legacyDiskPreserved','legacyDiskReused','taskHistoryPreserved','downloadSettingsPreserved','appearancePreserved']){
    assert.equal(report[field],true,field);
  }
  assert.doesNotMatch(JSON.stringify(report),/woa-history|fr-CA|downloads|native-v2/);
});

test('x64 upgrade fails closed on loss, replacement, unused legacy disk, re-seeding and failed boots',t=>{
  for(const [issue,reason] of Object.entries({
    ownership:/ownership_unconfirmed/, overwrite:/disk_changed/, replace:/disk_changed/, 'new-disk':/unexpected_disk/,
    unused:/legacy_disk_not_reused/, marker:/marker_lost/, task:/data_lost/, prefs:/data_lost/, directory:/data_lost/,
    appearance:/preferences_missing/, reseed:/preferences_missing/, 'legacy-failed':/smoke_failed/,
    'wrong-guest':/smoke_failed/, last:/data_lost/, cleanup:/uninstall_residual/
  })){
    const {invoke,report,calls}=upgradeFixture(t,issue);
    assert.throws(invoke,reason,issue);
    assert.equal(report.upgrade,undefined);
    assert.equal(calls.filter(c=>c.startsWith('uninstall ')).length,1);
    if(issue==='ownership'||issue==='legacy-failed')assert.ok(!calls.includes('install '+VERSION));
    if(issue==='cleanup')assert.equal(report.cleanupFailure,'woa_uninstall_residual');
  }
});
