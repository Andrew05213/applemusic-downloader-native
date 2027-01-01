'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ROOT} = require('../../electron/native-package');
const {context,withStableVersion,exercise} = require('../native/woa-stable.cjs');
const {expectedUpdates} = require('../native/woa-updates.cjs');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'woa-stable-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('stable fixtures use only the matching same-run guest and upload reports, never installers',()=>{
  const {jobs} = require('js-yaml').load(fs.readFileSync(path.join(ROOT,'.github/workflows/preview-arm64.yml'),'utf8'));
  const job = jobs['woa-stable'];
  assert.ok(jobs['dual-verify'].needs.includes('woa-stable'));
  assert.equal(job.strategy['fail-fast'],false);
  assert.deepEqual(job.strategy.matrix.include,[
    {arch:'amd64',runner:'windows-2025',guest:'guest-x64'},
    {arch:'arm64',runner:'windows-11-arm',guest:'guest'}]);
  assert.equal(job['runs-on'],'${{ matrix.runner }}');
  assert.equal(job.env.WOA_STABLE_ARCH,'${{ matrix.arch }}');
  assert.equal(job.env.AMDL_GUEST_RECEIPT_SHA256,'${{ needs[matrix.guest].outputs.guest_receipt_sha256 }}');
  assert.equal(job.env.AMDL_PUBLIC_RELEASE,'0');
  assert.equal(job.env.AMDL_DUAL_BUILD,'0');
  assert.doesNotMatch(JSON.stringify(job),/continue-on-error|secrets\.|GH_TOKEN|contents.*write/);
  const download=job.steps.find(s=>s.uses?.startsWith('actions/download-artifact'));
  assert.equal(download.with['artifact-ids'],'${{ needs[matrix.guest].outputs.artifact_id }}');
  assert.equal(download.with.path,'.artifacts/cloud-guest-${{ matrix.arch }}');
  assert.equal(job.steps.at(-2).run,'./electron/native-ci-windows.ps1 -WoAStable');
  const uploads=job.steps.filter(s=>s.uses?.startsWith('actions/upload-artifact'));
  assert.deepEqual(uploads.map(s=>s.with.path),['.artifacts/woa-stable.json']);
  assert.equal(uploads[0].with.name,'native-woa-stable-${{ matrix.arch }}-evidence');
  assert.equal(uploads[0].with['if-no-files-found'],'error');
});

test('stable test identity is scoped to the build and both manifests are restored on failure',t=>{
  const root=temporary(t);
  const pkg=path.join(root,'package.json'),lock=path.join(root,'package-lock.json');
  const version='1.1.0-beta.4';
  const before=[JSON.stringify({version})+'\r\n',JSON.stringify({version,packages:{'':{version}}})];
  fs.writeFileSync(pkg,before[0]);
  fs.writeFileSync(lock,before[1]);
  assert.throws(()=>withStableVersion(root,version,stable=>{
    assert.equal(stable,'1.1.0');
    assert.equal(JSON.parse(fs.readFileSync(pkg)).version,stable);
    const pinned=JSON.parse(fs.readFileSync(lock));
    assert.equal(pinned.version,stable);
    assert.equal(pinned.packages[''].version,stable);
    throw Error('build_failed');
  }),/build_failed/);
  assert.deepEqual([pkg,lock].map(p=>fs.readFileSync(p,'utf8')),before);
  assert.throws(()=>withStableVersion(root,'1.1.0',()=>assert.fail('should not start')));
});

for (const [arch,nodeArch] of [['amd64','x64'],['arm64','arm64']]) {
  test(arch+' stable update verification requires a native hosted job and cleans up failed checks',t=>{
    const env={WOA_STABLE_ARCH:arch,GITHUB_JOB:'woa-stable',RUNNER_ENVIRONMENT:'github-hosted',
      RUNNER_OS:'Windows',RUNNER_ARCH:nodeArch.toUpperCase(),GITHUB_ACTIONS:'true',GITHUB_SHA:'f'.repeat(40),
      AMDL_GUEST_RECEIPT_SHA256:'a'.repeat(64),AMDL_PUBLIC_RELEASE:'0',AMDL_DUAL_BUILD:'0'};
    assert.equal(context(env,'win32',nodeArch),arch);
    for(const key of Object.keys(env))assert.throws(()=>context({...env,[key]:undefined},'win32',nodeArch));
    assert.throws(()=>context({...env,AMDL_PUBLIC_RELEASE:'1'},'win32',nodeArch));
    assert.throws(()=>context(env,'win32',arch==='amd64'?'arm64':'x64'));
    const pkg={arch,version:'1.1.0',expected:{}};
    const updates=expectedUpdates(nodeArch,pkg.version);
    assert.deepEqual(updates,{architecture:nodeArch,version:'1.1.0',channel:'stable',cases:10,links:2,passed:true});
    const beta=expectedUpdates(nodeArch,'1.1.0-beta.4');
    assert.equal(beta.channel,'beta');
    assert.equal(beta.cases,10);
    assert.equal(beta.links,4);
    let removed=0;
    const ops={preflight:(_,a)=>assert.equal(a,arch),inventory:()=>({}),profileGuard:()=>()=>{},
      install:input=>assert.equal(input,pkg),installedRuntime:()=> 'isolated',
      offlineEnvironment:()=>({}),launch:()=>({updates}),removeInstalled:()=>removed++};
    const report={};
    exercise(pkg,temporary(t),report,ops);
    assert.equal(report.uninstall,'removed');
    assert.equal(report.launch.updates.channel,'stable');
    for(const change of [{channel:'beta'},{version:'1.0.5'},{cases:9},{passed:false}]){
      assert.throws(()=>exercise(pkg,temporary(t),{}, {...ops,launch:()=>({updates:{...updates,...change}})}));
    }
    assert.equal(removed,5);
  });
}
