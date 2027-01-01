'use strict';
// All modes operate on one pinned, real NSIS installation in a disposable VM.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {ROOT} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {readPackage} = require('./woa-switch.cjs');
const device = require('./woa-device.cjs');
const jobs = ['woa-whpx-probe','woa-recovery','woa-stability'];
const fail = code=>{throw Error('woa_'+code);};

function context(env) {
  if (!jobs.includes(env.GITHUB_JOB) || env.RUNNER_ENVIRONMENT!=='github-hosted' || env.GITHUB_ACTIONS!=='true' ||
      env.RUNNER_OS!=='Windows' || env.RUNNER_ARCH!=='ARM64' || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
      !/^[a-f0-9]{64}$/.test(env.WOA_ARM64_PROOF)) fail('probe_context_invalid');
  return {commit:env.GITHUB_SHA,mode:env.GITHUB_JOB,proofs:{arm64:env.WOA_ARM64_PROOF},version:VERSION};
}

function recovery(result) {
  if (result.status!==0 || result.error) fail('recovery_failed');
  const events=result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
  const test='TestWoAOfflineRecovery';
  if (!events.some(e=>e.Test===test && e.Action==='pass') ||
      events.some(e=>['skip','fail'].includes(e.Action)) ||
      !events.some(e=>e.Test===test && e.Action==='output' &&
        e.Output.includes('woa_recovery timeout=passed exit=passed retries=2 disk=preserved guest=aarch64 session=needs_login'))) {
    fail('recovery_incomplete');
  }
  return {timeout:true,unexpectedExit:true,retries:2,diskPreserved:true,guest:'aarch64',session:'needs_login'};
}

function stability(directory, manifest, scratch, report, ops=device) {
  const check=ops.profileGuard(scratch);
  report.completedCycles=0;
  for(let i=1;i<=10;i++){
    const env={...ops.offlineEnvironment(scratch),WOA_CYCLE:String(i)};
    const launch=ops.launch(directory,VERSION,manifest,env);
    if(launch.accelerator!=='tcg' || launch.acceleratorFallback!==null || launch.guestMachine!=='aarch64' ||
       launch.runtimePhase!=='ready' || launch.sessionState!=='needs_login') fail('stability_launch_invalid');
    if(i===1){
      if(!launch.updates?.passed)fail('updates_missing');
      report.updates=launch.updates;
    }
    if(i===10){
      if(!(launch.soak?.durationMs>=1800000 && launch.soak.samples>=30 && launch.soak.memory?.length===3))fail('soak_incomplete');
      report.soak=launch.soak;
    }
    check();
    if(!ops.cleanExit(directory,manifest))fail('stability_residual');
    report.completedCycles=i;
    console.log('[WoA] clean exit '+i+'/10');
  }
  return check;
}

function cleanExit(directory,manifest) {
  const executable=path.join(directory,'Apple Music Downloader Native.exe');
  for(let i=0;i<6;i++){
    const rows=require('./woa-soak.cjs').sample(executable,manifest);
    if(rows.length===3 && rows.every(row=>row.count===0))return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);
  }
  return false;
}

function main() {
  if(process.platform!=='win32' || process.arch!=='arm64' || process.argv.length!==2)fail('hosted_windows_required');
  const report={...context(process.env),passed:false,stage:'preflight',whpx:'not_run',fallback:'not_run'};
  const output=path.join(ROOT,'.artifacts',report.mode+'.json');
  fs.writeFileSync(output,JSON.stringify(report),{flag:'wx'});
  try {
    const state=device.inventory();
    device.preflight(state);
    report.windowsBuild=state.build;
    const pkg=readPackage(path.join(ROOT,'.artifacts/woa-switch'),'arm64',report);
    report.installerSHA256=pkg.sha256;
    const work=path.join(ROOT,'.artifacts',report.mode);
    const directory=path.join(work,'installed'), scratch=path.join(work,'scratch');
    fs.mkdirSync(work);
    fs.mkdirSync(scratch);
    const env=device.offlineEnvironment(scratch);
    if(report.mode!=='woa-stability')report.go=device.checkTools(env);
    report.stage='install';
    device.preflight(device.inventory());
    device.install(pkg,directory);
    let check;
    try {
      report.stage='runtime';
      const manifest=device.installedRuntime(directory,VERSION,scratch,pkg.expected);
      report.stage=report.mode;
      if(report.mode==='woa-whpx-probe'){
        Object.assign(report,device.accelerators(manifest,env));
        report.hardwareVerified=report.whpx==='passed' && report.fallback==='passed';
        report.probeStatus=report.hardwareVerified?'verified':'unavailable';
      }else if(report.mode==='woa-recovery'){
        report.recovery=recovery(spawnSync('go.exe',['-C',path.join(ROOT,'apple-music-downloader'),'test',
          '-mod=readonly','-json','-count=1','-timeout=7m','-run','^TestWoAOfflineRecovery$','./internal/nativeruntime'],
          {env:{...env,AMDL_WOA_RECOVERY_BUNDLE:manifest},encoding:'utf8',timeout:480000,windowsHide:true}));
      }else{
        check=stability(directory,manifest,scratch,report,{...device,cleanExit});
      }
    } finally {
      report.uninstall='pending';
      device.removeInstalled(directory,VERSION);
      report.uninstall='removed';
    }
    if(check){check();report.profilePreserved=true;}
    report.passed=true;
    delete report.stage;
  }catch(error){report.failure=device.reason(error);}
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
  return report.passed?0:1;
}
if(require.main===module)process.exitCode=main();
module.exports={context,recovery,stability};
