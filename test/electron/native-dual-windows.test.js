'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {ROOT,hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const dual = require('../../electron/native-dual-release');
const {recovery,stability,context} = require('../native/woa-probe.cjs');
const {summarize} = require('../native/woa-soak.cjs');
const {scenarios} = require('../native/woa-updates.cjs');
const {createUpdates} = require('../../electron/native-updates');
const sha='a'.repeat(40);
const proofs={amd64:'b'.repeat(64),arm64:'c'.repeat(64)};

function pair(t,distribution) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'woa-dual-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const dir=path.join(root,'dual');
  function source(parent,arch,expected){
    assert.deepEqual(expected,{commit:sha,proofs});
    const name='AppleMusicDownloader-'+VERSION+'-Setup'+(arch==='arm64'?'-arm64':'')+'.exe';
    const absolute=path.join(parent,name);
    fs.writeFileSync(absolute,arch);
    fs.writeFileSync(absolute+'.sha256',hash(absolute)+'  '+name+'\n');
    return {arch,version:VERSION,distribution,absolute,sha256:hash(absolute)};
  }
  return {dir,digest:dual.stage(root,dir,sha,proofs,distribution,source)};
}

test('dry run binds two immutable installer pairs to a single commit, version and distribution mode', t=>{
  const {dir,digest}=pair(t,false);
  const {files}=dual.verify(dir,digest,sha,false);
  assert.equal(files.length,4);
  assert.throws(()=>dual.verify(dir,digest,sha,true),/identity/);
  assert.throws(()=>dual.verify(dir,digest,'f'.repeat(40),false),/identity/);
  assert.throws(()=>dual.verify(dir,'d'.repeat(64),sha,false),/changed/);
  fs.writeFileSync(path.join(dir,'old.exe'),'unexpected');
  assert.throws(()=>dual.verify(dir,digest,sha,false),/unexpected_file/);
  fs.unlinkSync(path.join(dir,'old.exe'));
  for(const file of files){
    const original=fs.readFileSync(file);
    fs.appendFileSync(file,'x');
    assert.throws(()=>dual.verify(dir,digest,sha,false),/attachment/);
    fs.writeFileSync(file,original);
  }
});

test('distribution rehearsal consumes the real distribution pair and rejects write inputs',t=>{
  const {dir,digest}=pair(t,true);
  const env={GITHUB_ACTIONS:'true',GITHUB_JOB:'rehearsal',GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW:'Native Dual Windows Release',
    GITHUB_SHA:sha,DUAL_MANIFEST_SHA256:digest};
  const report=dual.rehearse(env,dir,sha);
  assert.equal(report.distribution,true);
  assert.equal(report.releaseCreated,false);
  assert.deepEqual(report.installers.map(i=>i.arch),['amd64','arm64']);
  for(const key of Object.keys(env))assert.throws(()=>dual.rehearse({...env,[key]:undefined},dir,sha));
  for(const key of ['GH_TOKEN','GITHUB_TOKEN','AMDL_CREATE_DRAFT']){
    assert.throws(()=>dual.rehearse({...env,[key]:'true'},dir,sha),/disabled/);
  }
  assert.throws(()=>dual.draft(env,dir,sha,()=>assert.fail()),/draft_disabled/);
  const preview=pair(t,false);
  assert.throws(()=>dual.rehearse({...env,DUAL_MANIFEST_SHA256:preview.digest},preview.dir,sha),/identity/);
  fs.appendFileSync(path.join(dir,report.installers[1].name+'.sha256'),'x');
  assert.throws(()=>dual.rehearse(env,dir,sha),/attachment/);
});

test('only a manual main run can request a new draft and collisions or a moved main fail closed', t=>{
  const {dir,digest}=pair(t,true);
  const env={GITHUB_ACTIONS:'true',GITHUB_JOB:'draft',GITHUB_EVENT_NAME:'workflow_dispatch',
    GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW:'Native Dual Windows Release',
    AMDL_CREATE_DRAFT:'true',AMDL_PUBLIC_RELEASE:'1',GITHUB_SHA:sha,GITHUB_REPOSITORY:'owner/repo',DUAL_MANIFEST_SHA256:digest};
  const commands=[];
  let existing=false,main=sha;
  const run=(command,args)=>{
    assert.equal(command,'gh');
    if(args[0]==='release'){commands.push(args);return '';}
    assert.equal(args[0],'api');
    if(args[1]==='repos/owner/repo')return JSON.stringify({private:false,full_name:'owner/repo'});
    if(args[1].endsWith('/commits/main'))return main;
    return JSON.stringify([existing?[{tag_name:'v'+VERSION}]:[]]);
  };
  for(const key of Object.keys(env))assert.throws(()=>dual.draft({...env,[key]:undefined},dir,sha,run));
  existing=true;
  assert.throws(()=>dual.draft(env,dir,sha,run),/tag_exists/);
  existing=false;main='b'.repeat(40);
  assert.throws(()=>dual.draft(env,dir,sha,run),/main_changed/);
  assert.equal(commands.length,0);
  main=sha;
  dual.draft(env,dir,sha,run);
  assert.equal(commands.length,1);
  assert.deepEqual(commands[0].slice(0,3),['release','create','v'+VERSION]);
  assert.deepEqual(commands[0].slice(3,7),dual.verify(dir,digest,sha,true).files);
  for(const flag of ['--draft','--prerelease','--latest=false'])assert.ok(commands[0].includes(flag));
});

test('all offline gates precede aggregation and the only write job is opt-in',()=>{
  const workflow=file=>require('js-yaml').load(fs.readFileSync(path.join(ROOT,'.github/workflows',file),'utf8'));
  const preview=workflow('preview-arm64.yml'), release=workflow('release-dual.yml');
  for(const id of ['woa-whpx-probe','woa-recovery','woa-stability','woa-history','woa-switch','woa-tcg','woa-x64-guest','woa-x64-upgrade','woa-stable','installer','installer-x64']){
    assert.ok(preview.jobs['dual-verify'].needs.includes(id));
    assert.ok(!preview.jobs[id]['continue-on-error']);
  }
  for(const id of ['woa-whpx-probe','woa-recovery','woa-stability']){
    const job=preview.jobs[id];
    assert.equal(job['runs-on'],'windows-11-arm');
    assert.equal(job.steps.find(s=>s.id==='probe').run,'node test/native/woa-probe.cjs');
    assert.equal(job.steps.at(-1).with.path,'.artifacts/'+id+'.json');
  }
  assert.deepEqual(Object.keys(release.on),['workflow_dispatch']);
  for(const key of ['public_release','create_draft','rehearse_distribution'])assert.equal(release.on.workflow_dispatch.inputs[key].default,false);
  assert.equal(release.permissions.contents,'read');
  assert.deepEqual(Object.keys(release.jobs).filter(id=>release.jobs[id].permissions?.contents==='write'),['draft']);
  assert.equal(release.jobs.validate.uses,'./.github/workflows/preview-arm64.yml');
  const {mode,validate,rehearsal,draft}=release.jobs;
  assert.equal(validate.needs,'mode');
  assert.match(mode.steps[0].if,/inputs.rehearse_distribution && inputs.create_draft/);
  assert.equal(mode.steps[0].run,'exit 1');
  assert.equal(validate.with.distribution,'${{ (inputs.rehearse_distribution || inputs.create_draft) && inputs.public_release }}');
  assert.equal(rehearsal.needs,'validate');
  assert.match(rehearsal.if,/refs\/heads\/main.*inputs.rehearse_distribution && !inputs.create_draft && inputs.public_release/);
  assert.match(draft.if,/!inputs.rehearse_distribution/);
  assert.doesNotMatch(JSON.stringify(rehearsal),/contents.*write|GH_TOKEN|github.token|gh release|secrets\./);
  assert.deepEqual(rehearsal.steps.slice(0,-1),draft.steps.slice(0,-1));
  assert.equal(rehearsal.steps.at(-1).run,'node electron/native-dual-release.js rehearse');
  assert.equal(rehearsal.steps.at(-1).env.DUAL_MANIFEST_SHA256,draft.steps.at(-1).env.DUAL_MANIFEST_SHA256);
  assert.equal(release.jobs.draft.needs,'validate');
  assert.match(release.jobs.draft.if,/refs\/heads\/main.*inputs.create_draft.*inputs.public_release/);
  assert.equal(release.jobs.draft.permissions.contents,'write');
  assert.equal(release.jobs.draft.steps.at(-1).env.DUAL_MANIFEST_SHA256,'${{ needs.validate.outputs.manifest_sha256 }}');
  assert.equal(release.jobs.draft.steps.at(-2).with['artifact-ids'],'${{ needs.validate.outputs.artifact_id }}');
});

test('all installed update scenarios agree with the production client on both channels and architectures',async()=>{
  for(const arch of ['x64','arm64'])for(const version of ['1.1.0-beta.4','1.1.0']){
    let current;
    const routes=[];
    const updates=createUpdates(version,async url=>{
      const latest=url.endsWith('/latest');
      routes.push(latest?'latest':'list');
      if(current.error==='offline')throw Error('offline');
      if(current.error==='limited')return {ok:false,status:403};
      return {ok:true,json:async()=>latest?current.latest||current.items[0]:current.items};
    },arch);
    for(current of scenarios(arch,version)){
      routes.length=0;
      if(current.error)await assert.rejects(updates.check(),current.error==='offline'?/offline/:/rate_limited/);
      else assert.equal(await updates.check(),current.expected);
      assert.deepEqual(routes,current.routes);
      assert.equal(updates.installerName(),current.file);
      if(!current.expected)assert.throws(()=>updates.releasePage(),/unavailable/);
      else assert.equal(updates.releasePage(),'https://github.com/Andrew05213/applemusic-downloader-native/releases/tag/v'+current.expected);
    }
    const final=scenarios(arch,'1.1.0').find(s=>s.items[0].tag_name==='v1.1.0').items[0];
    const older=createUpdates('1.0.5',async url=>{
      assert.ok(url.endsWith('/latest'));
      return {ok:true,json:async()=>final};
    },arch);
    assert.equal(await older.check(),'1.1.0');
    assert.equal(older.installerName(),'AppleMusicDownloader-1.1.0-Setup'+(arch==='arm64'?'-arm64':'')+'.exe');
  }
});

test('hosted probes reject missing, skipped or incomplete recovery evidence',()=>{
  const env={GITHUB_JOB:'woa-recovery',RUNNER_ARCH:'ARM64',RUNNER_OS:'Windows',GITHUB_ACTIONS:'true',
    RUNNER_ENVIRONMENT:'github-hosted',GITHUB_SHA:sha,WOA_ARM64_PROOF:proofs.arm64};
  assert.equal(context(env).mode,env.GITHUB_JOB);
  for(const key of Object.keys(env))assert.throws(()=>context({...env,[key]:undefined}),/context_invalid/);
  const Test='TestWoAOfflineRecovery';
  const Output='woa_recovery timeout=passed exit=passed retries=2 disk=preserved guest=aarch64 session=needs_login';
  const result=(Action,output=Output)=>({status:0,stdout:JSON.stringify({Test,Action:'output',Output:output})+'\n'+JSON.stringify({Test,Action})});
  assert.equal(recovery(result('pass')).retries,2);
  for(const invalid of [result('skip'),result('pass',''),{...result('pass'),status:1}])assert.throws(()=>recovery(invalid));
});

test('stability requires all ten clean exits, a full soak and bounded private memory',()=>{
  const samples=Array.from({length:31},()=>[1,1,1].map(count=>({count,bytes:4096})));
  const memory=summarize(samples,1800000);
  assert.throws(()=>summarize(samples,1799999));
  for(const row of samples.slice(-5))row[2].bytes+=300*1024*1024;
  assert.throws(()=>summarize(samples,1800000),/growth/);
  const ops={profileGuard:()=>()=>{},offlineEnvironment:()=>({}),cleanExit:()=>true,
    launch:()=>({runtimePhase:'ready',sessionState:'needs_login',guestMachine:'aarch64',accelerator:'tcg',
      acceleratorFallback:null,updates:{passed:true},soak:{samples:31,durationMs:1800000,memory}})};
  const report={};
  stability('','','',report,ops);
  assert.equal(report.completedCycles,10);
  assert.throws(()=>stability('','','',{}, {...ops,cleanExit:()=>false}),/residual/);
  assert.throws(()=>stability('','','',{}, {...ops,launch:()=>({...ops.launch(),soak:null})}),/incomplete/);
});
