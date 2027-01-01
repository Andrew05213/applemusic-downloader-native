'use strict';
// Dedicated disposable hosted job. Its installer never leaves this runner.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {ROOT, hash} = require('../../electron/native-package');
const {VERSION} = require('../../electron/native-version');
const {toNodeArch, artifactSuffix} = require('../../electron/native-arch');
const {prepareWindowsRuntime, sourceIdentity} = require('../../electron/native-cloud-arm64-preview');
const device = require('./woa-device.cjs');
const {expectedUpdates} = require('./woa-updates.cjs');

function context(env, platform, nodeArch) {
  const arch = env.WOA_STABLE_ARCH;
  if (env.GITHUB_JOB !== 'woa-stable' || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' || platform !== 'win32' ||
      !['arm64','amd64'].includes(arch) || toNodeArch(arch) !== nodeArch ||
      env.RUNNER_ARCH !== nodeArch.toUpperCase() || env.AMDL_PUBLIC_RELEASE !== '0' || env.AMDL_DUAL_BUILD !== '0' ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || !/^[a-f0-9]{64}$/.test(env.AMDL_GUEST_RECEIPT_SHA256)) {
    throw Error('woa_stable_context_invalid');
  }
  return arch;
}

// Run in a fresh Node process so the builder, Go binaries, Electron and test
// harness all load the same stable version, without an application override.
function withStableVersion(root, source, run) {
  const paths = ['package.json','package-lock.json'].map(name=>path.join(root,name));
  const original = paths.map(file=>fs.readFileSync(file));
  const [pkg,lock] = original.map(value=>JSON.parse(value));
  assert.deepEqual([pkg.version,lock.version,lock.packages[''].version],[source,source,source]);
  const stable = source.replace(/-beta\.\d+$/,'');
  assert.match(stable,/^1\.[01]\.\d+$/);
  pkg.version = lock.version = lock.packages[''].version = stable;
  try {
    if (source !== stable) [pkg,lock].forEach((value,i)=>fs.writeFileSync(paths[i],JSON.stringify(value,null,2)+'\n'));
    return run(stable);
  } finally {
    if (source !== stable) paths.forEach((file,i)=>fs.writeFileSync(file,original[i]));
  }
}

function exercise(pkg, work, report, ops = device) {
  const directory = path.join(work,'installed'), scratch = path.join(work,'scratch');
  fs.mkdirSync(scratch);
  ops.preflight(ops.inventory(),pkg.arch);
  ops.install(pkg,directory);
  try {
    const manifest = ops.installedRuntime(directory,pkg.version,scratch,pkg.expected,pkg.arch);
    const checkProfile = pkg.arch === 'arm64' ? ops.profileGuard(scratch) : null;
    const launch = ops.launch(directory,pkg.version,manifest,ops.offlineEnvironment(scratch),undefined,pkg.arch);
    const expected = expectedUpdates(toNodeArch(pkg.arch),pkg.version);
    assert.equal(expected.channel,'stable');
    assert.deepEqual(launch.updates,expected);
    if (checkProfile) checkProfile();
    report.launch = launch;
  } finally {
    ops.removeInstalled(directory,pkg.version);
    report.uninstall = 'removed';
  }
}

function buildAndTest(arch) {
  assert.equal(VERSION,process.env.WOA_STABLE_VERSION);
  assert.match(VERSION,/^1\.[01]\.\d+$/);
  const output = execFileSync(process.execPath,['electron/dist-native.js'],{
    cwd:ROOT, encoding:'utf8', stdio:['ignore','pipe','inherit'],maxBuffer:16*1024*1024});
  const built = JSON.parse(output.trim().split(/\r?\n/).at(-1));
  const file = 'AppleMusicDownloader-'+VERSION+'-Setup'+artifactSuffix(arch)+'.exe';
  assert.equal(built.privateDistributionOnly,true);
  assert.equal(built.architecture,arch);
  assert.equal(built.version,VERSION);
  assert.equal(path.basename(built.installer),file);
  assert.equal(fs.readFileSync(built.installer+'.sha256','utf8'),built.installerSHA256+'  '+file+'\n');
  const audit = require('../../electron/audit-native-installer').audit(built.installer);
  assert.equal(audit.architecture,arch);
  assert.equal(audit.installerSHA256,built.installerSHA256);
  assert.equal(audit.runtimeManifestSHA256,hash(path.join(process.env.AMDL_NATIVE_BUNDLE,'bundle.json')));
  const report = {mode:'woa-stable',commit:process.env.GITHUB_SHA,architecture:arch,version:VERSION,
    sourceVersion:process.env.WOA_SOURCE_VERSION,installerSHA256:audit.installerSHA256,
    distribution:false,releaseCreated:false};
  const work = path.join(ROOT,'.artifacts/woa-stable');
  fs.mkdirSync(work);
  exercise({arch,version:VERSION,absolute:built.installer,sha256:built.installerSHA256,expected:audit},work,report);
  report.passed = true;
  fs.writeFileSync(path.join(ROOT,'.artifacts/woa-stable.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report));
}

function main() {
  const arch = context(process.env,process.platform,process.arch);
  if (process.argv.length === 3 && process.argv[2] === '--exercise') return buildAndTest(arch);
  assert.equal(process.argv.length,2);
  const {bundle,commit} = prepareWindowsRuntime(arch);
  withStableVersion(ROOT,VERSION,stable=>{
    execFileSync(process.execPath,[__filename,'--exercise'],{cwd:ROOT,stdio:'inherit',
      env:{...process.env,AMDL_NATIVE_BUNDLE:bundle,AMDL_NATIVE_ARCH:arch,WOA_SOURCE_VERSION:VERSION,
        WOA_STABLE_VERSION:stable}});
  });
  assert.equal(sourceIdentity(),commit);
}
if (require.main === module) main();
module.exports={context,withStableVersion,exercise};
