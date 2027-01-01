'use strict';
// The read-only job builds the exact manifest the separate, manual draft job
// re-verifies. No user-supplied file paths, refs, release URLs or tag names.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {ROOT, hash} = require('./native-package');
const {VERSION} = require('./native-version');
const {artifactSuffix} = require('./native-arch');
const {releaseRepository, ensureTagAvailable, sourceIdentity} = require('./native-release');
const policy = require('../native-runtime/release-policy.json');
const arches = ['amd64','arm64'];
const manifest = 'dual-windows.json';
const name = arch => 'AppleMusicDownloader-'+VERSION+'-Setup'+artifactSuffix(arch)+'.exe';
const check = (condition,reason) => { if (!condition) throw Error('native_dual_'+reason); };
const digest = value => /^[a-f0-9]{64}$/.test(value);
const folder = path.join(ROOT,'.artifacts','dual-windows');

function verify(dir, expected, commit, distribution) {
  const file = path.join(dir,manifest);
  check(digest(expected) && fs.lstatSync(file).isFile() && hash(file)===expected,'manifest_changed');
  const report=JSON.parse(fs.readFileSync(file,'utf8'));
  check(report.commit===commit && /^[a-f0-9]{40}$/.test(commit) && report.version===VERSION &&
    report.distribution===distribution && report.passed===true && report.releaseCreated===false &&
    report.installers?.length===2 && report.installers[0].sha256!==report.installers[1].sha256,'identity');
  const files=[];
  for(const [i,arch] of arches.entries()){
    const item=report.installers[i];
    const exe=path.join(dir,name(arch));
    const sum=exe+'.sha256';
    check(item.arch===arch && item.name===name(arch) && digest(item.proof) && digest(item.sha256) &&
      fs.lstatSync(exe).isFile() && fs.statSync(exe).size===item.bytes && item.bytes>0 && hash(exe)===item.sha256 &&
      fs.lstatSync(sum).isFile() && fs.readFileSync(sum,'utf8')===item.sha256+'  '+item.name+'\n','attachment');
    files.push(exe,sum);
  }
  check(fs.readdirSync(dir).length===files.length+1,'unexpected_file');
  return {report,files};
}

function stage(root,dir,commit,proofs,distribution,readPackage) {
  check(digest(proofs.amd64) && digest(proofs.arm64) && proofs.amd64!==proofs.arm64,'proof');
  const inputs=arches.map(arch=>readPackage(root,arch,{commit,proofs}));
  fs.mkdirSync(dir);
  const installers=inputs.map((pkg,i)=>{
    const arch=arches[i];
    check(pkg.arch===arch && pkg.version===VERSION && pkg.distribution===distribution &&
      path.basename(pkg.absolute)===name(arch),'source');
    const target=path.join(dir,name(arch));
    for(const suffix of ['', '.sha256']) fs.copyFileSync(pkg.absolute+suffix,target+suffix,fs.constants.COPYFILE_EXCL);
    return {arch,name:name(arch),bytes:fs.statSync(target).size,sha256:pkg.sha256,proof:proofs[arch]};
  });
  const file=path.join(dir,manifest);
  fs.writeFileSync(file,JSON.stringify({commit,version:VERSION,distribution,installers,
    passed:true,releaseCreated:false,reviewStatus:policy.reviewStatus},null,2)+'\n',{flag:'wx'});
  const sha=hash(file);
  verify(dir,sha,commit,distribution);
  return sha;
}

function rehearse(env,dir,commit) {
  check(env.GITHUB_ACTIONS==='true' && env.GITHUB_JOB==='rehearsal' && env.GITHUB_EVENT_NAME==='workflow_dispatch' &&
    env.GITHUB_REF==='refs/heads/main' && env.GITHUB_WORKFLOW==='Native Dual Windows Release' &&
    env.GITHUB_SHA===commit && !env.GH_TOKEN && !env.GITHUB_TOKEN && !env.AMDL_CREATE_DRAFT &&
    policy.publicReleaseAllowed===true,'rehearsal_disabled');
  return verify(dir,env.DUAL_MANIFEST_SHA256,commit,true).report;
}

function draft(env,dir,commit,run) {
  check(env.GITHUB_ACTIONS==='true' && env.GITHUB_JOB==='draft' && env.GITHUB_EVENT_NAME==='workflow_dispatch' &&
    env.GITHUB_REF==='refs/heads/main' && env.GITHUB_WORKFLOW==='Native Dual Windows Release' &&
    env.AMDL_CREATE_DRAFT==='true' && env.AMDL_PUBLIC_RELEASE==='1' && policy.publicReleaseAllowed===true &&
    env.GITHUB_SHA===commit,'draft_disabled');
  const {report,files}=verify(dir,env.DUAL_MANIFEST_SHA256,commit,true);
  const repo=releaseRepository(env,run);
  const tag='v'+VERSION;
  check(run('gh',['api','repos/'+repo+'/commits/main','--jq','.sha']).trim()===commit,'main_changed');
  ensureTagAvailable(repo,tag,run);
  const notes=['Windows x64 and Windows 11 ARM64. Unsigned NSIS installers.',
    'Source commit '+commit, ...report.installers.map(item=>item.sha256+'  '+item.name),
    'Third-party rights and corresponding-source review remain incomplete.',
    'Hardware acceleration and account-based use require separate verification.'].join('\n');
  run('gh',['release','create',tag,...files,'--repo',repo,'--target',commit,'--draft','--prerelease',
    '--latest=false','--title','Native '+VERSION,'--notes',notes]);
}

function main(env) {
  const commit=sourceIdentity();
  check(process.argv.length===3 && env.GITHUB_SHA===commit,'arguments');
  if(process.argv[2]==='stage' && env.GITHUB_JOB==='dual-verify'){
    const sha=stage(path.join(ROOT,'.artifacts/woa-switch'),folder,commit,
      {amd64:env.WOA_AMD64_PROOF,arm64:env.WOA_ARM64_PROOF},env.AMDL_DUAL_BUILD==='1',
      require('../test/native/woa-switch.cjs').readPackage);
    fs.appendFileSync(env.GITHUB_OUTPUT,'manifest_sha256='+sha+'\n');
    console.log(fs.readFileSync(path.join(folder,manifest),'utf8'));
  }else if(process.argv[2]==='rehearse'){
    console.log(JSON.stringify(rehearse(env,folder,commit)));
  }else if(process.argv[2]==='draft'){
    draft(env,folder,commit,(command,args)=>execFileSync(command,args,{cwd:ROOT,encoding:'utf8',maxBuffer:16777216}));
  }else throw Error('native_dual_arguments');
}
if(require.main===module)main(process.env);
module.exports={stage,verify,rehearse,draft};
