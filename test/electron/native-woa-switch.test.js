'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {DatabaseSync} = require('node:sqlite');
const {ROOT, hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {context, readPackage, roundTrip} = require('../native/woa-switch.cjs');
const {isolatedRuntime} = require('../../electron/native-cloud-arm64-preview');
const {makeManifest} = require('../../electron/build-native-runtime');
const env = {GITHUB_ACTIONS:'true', RUNNER_ENVIRONMENT:'github-hosted', RUNNER_OS:'Windows',
  RUNNER_ARCH:'ARM64', GITHUB_JOB:'woa-switch', GITHUB_SHA:'a'.repeat(40), WOA_FIRST:'amd64',
  WOA_AMD64_PROOF:'b'.repeat(64), WOA_ARM64_PROOF:'c'.repeat(64)};

test('ARM64 preview gates both round trips on separately pinned, same-run full installers', () => {
  const yaml = require('js-yaml');
  const workflow = yaml.load(fs.readFileSync(path.join(ROOT,'.github/workflows/preview-arm64.yml'),'utf8'));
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
  const prefs = {settings:{language:'en'}};
  const parallel = {};
  const jobs = [];
  const directory = path.join(os.tmpdir(),'downloads');
  const api = async (target,options) => {
    if (target==='/api/native/state') return {downloadDirectory:directory};
    if (target==='/api/v1/jobs?limit=30&summary=true') return {jobs};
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
  assert.equal(await switchProfile(owner,true),'seeded');
  await assert.rejects(switchProfile(owner,false),assert.AssertionError);
  jobs.push({id:'woa-history',status:'succeeded'});
  assert.equal(await switchProfile(owner,false),'restored');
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

function run(t, first, issue) {
  const work = temporary(t);
  const profile = path.join(work,'profile');
  const data = path.join(profile,'native-v2');
  const jobs = path.join(data,'jobs.db');
  const disk = arch => path.join(data,'runtime','data-'+arch+'.img');
  const calls = [];
  const report = {first,steps:[]};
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
    },
    installedRuntime(_directory, version, scratch, _expected, arch) {
      assert.equal(version,VERSION);
      assert.equal(arch,current);
      return path.join(scratch,'bundle.json');
    },
    launch(_directory, _version, _manifest, options, {arch,check}) {
      assert.equal(current,arch);
      assert.equal(check,report.steps.length===1?'seeded':'restored');
      assert.equal(options.WOA_CHECK,check);
      calls.push('launch '+arch);
      fs.mkdirSync(path.dirname(disk(arch)),{recursive:true});
      const bytes = Buffer.alloc(2048);
      Buffer.from('5d3be52649264d35b4f52b8ec0784c0'+(arch==='amd64'?'1':'2'),'hex').copy(bytes,0x468);
      bytes[0] = report.steps.length;
      fs.writeFileSync(disk(arch),bytes);
      if (!fs.existsSync(jobs)) {
        sql("CREATE TABLE jobs(id PRIMARY KEY,url,quality,existing_policy,status,created_at,updated_at,finished_at,output_directory,deleted_at);" +
          "CREATE TABLE service_settings(key PRIMARY KEY,value);" +
          "INSERT INTO service_settings VALUES('native_download_directory','initial'),('download_concurrency','2')," +
          `('downloadPreferences.v1','{"language":"fr-CA"}');`);
      }
      if (report.steps.length===2) {
        if (issue==='foreign') fs.writeFileSync(disk(first),Buffer.concat([Buffer.of(9),fs.readFileSync(disk(first)).subarray(1)]));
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
      if (issue==='guest' && arch==='amd64') return {passed:false,failure:'native_guest_exited'};
      return smoke(arch);
    },
    removeInstalled() {
      calls.push('uninstall '+current);
      current = undefined;
      if (issue==='residual') throw Error('woa_uninstall_residual');
      if (issue==='marker') fs.writeFileSync(path.join(profile,'.native-fixture'),'reset');
      if (issue==='last' && report.steps.length===3) sql('DELETE FROM jobs');
    },
  };
  const invoke = () => roundTrip({amd64:{arch:'amd64'},arm64:{arch:'arm64'}},work,profile,report,ops);
  return {invoke,report,calls};
}

test('only the identified x64 guest failure permits further data checks', () => {
  const {failedSwitchBoot} = require('../native/woa-device.cjs');
  const raw = {scope:'real-electron-native-entry-isolated',localVersion:VERSION,passed:false,profileCheck:'restored',
    packagedIdentityVerified:true,isolatedProfileVerified:true,electronArchitecture:'x64',realAccountsUsed:0,
    mediaRequestsAttempted:0,sessionState:'unverified',switchRuntime:{phase:'failed',stage:'runtime_boot',
      accelerator:'tcg',code:'native_guest_exited',processExitCode:0xc00000ff}};
  const read = value=>failedSwitchBoot(value,VERSION,{arch:'amd64',check:'restored'});
  assert.equal(read(raw).passed,false);
  for (const change of [{profileCheck:'seeded'},{realAccountsUsed:1},{packagedIdentityVerified:false},
    {switchRuntime:{...raw.switchRuntime,processExitCode:1}}, {switchRuntime:{...raw.switchRuntime,acceleratorFallback:'native_guest_exited'}}]) {
    assert.throws(()=>read({...raw,...change}),/packaged_startup_failed/);
  }
});

for (const first of ['amd64','arm64']) {
  test('a failed x64 guest still fails after all three data preservation checks from '+first, t => {
    const {invoke,report} = run(t,first,'guest');
    assert.throws(invoke,/woa_x64_guest_exited/);
    assert.equal(report.profilePreserved,true);
    assert.equal(report.disksPreserved,true);
    assert.equal(report.steps.length,3);
    assert.ok(report.steps.every(s=>s.preserved && s.uninstall==='removed' && s.launch.passed===(s.arch==='arm64')));
  });
  test('WoA round trip keeps both disks and the same SQLite history from '+first, t => {
    const {invoke,report,calls} = run(t,first);
    invoke();
    const other = first==='amd64'?'arm64':'amd64';
    assert.deepEqual(calls,[first,other,first].flatMap(a=>['install '+a,'launch '+a,'uninstall '+a]));
    assert.equal(report.profilePreserved,true);
    assert.equal(report.disksPreserved,true);
    assert.deepEqual(report.steps.map(s=>s.profile),['seeded','restored','restored']);
    assert.ok(report.steps.every(s=>s.uninstall==='removed' && s.preserved));
    assert.doesNotMatch(JSON.stringify(report),/woa-history|fr-CA|downloads/);
  });
}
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
