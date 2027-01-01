'use strict';
// Hosted-only, disposable Windows account. Never accept an installer or profile
// path from the command line, and never delete an existing Windows profile.
const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {ROOT, hash} = require('../../electron/native-package');
const {artifactSuffix, toNodeArch} = require('../../electron/native-arch');
const {VERSION} = require('../../electron/native-version');
const {verifiedSmoke} = require('../../electron/native-cloud-arm64-preview');
const device = require('./woa-device.cjs');
const history = require('./woa-history.cjs');
const arches = ['amd64', 'arm64'];
const digest = value => /^[0-9a-f]{64}$/.test(value);
const fail = code => { throw Error('woa_' + code); };

function context(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'ARM64' || env.GITHUB_JOB !== 'woa-switch' ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || !arches.includes(env.WOA_FIRST) ||
      !digest(env.WOA_AMD64_PROOF) || !digest(env.WOA_ARM64_PROOF) || env.WOA_ARM64_PROOF === env.WOA_AMD64_PROOF) {
    fail('switch_context_invalid');
  }
  return {commit: env.GITHUB_SHA, first: env.WOA_FIRST,
    proofs: {amd64: env.WOA_AMD64_PROOF, arm64: env.WOA_ARM64_PROOF}};
}

function historyContext(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'ARM64' || env.GITHUB_JOB !== 'woa-history' ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || !digest(env.WOA_ARM64_PROOF)) fail('history_context_invalid');
  const sourceVersion = env.WOA_HISTORY_VERSION;
  history.pin(sourceVersion);
  if (!require('semver').lt(sourceVersion, VERSION)) fail('history_target_not_newer');
  return {commit: env.GITHUB_SHA, first:'amd64', sourceVersion, proofs:{arm64:env.WOA_ARM64_PROOF}};
}

function readPackage(root, arch, {commit, proofs}) {
  const dir = path.join(root, arch);
  const file = path.join(dir, 'native-' + arch + '-preview-evidence.json');
  if (!fs.lstatSync(file).isFile() || hash(file) !== proofs[arch]) fail('switch_proof_changed');
  const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
  const name = 'AppleMusicDownloader-' + VERSION + '-Setup' + artifactSuffix(arch) + '.exe';
  const audit = proof.installerAudit;
  if (proof.commit !== commit || proof.architecture !== arch || proof.version !== VERSION ||
      proof.preview !== true || proof.passed !== true || proof.releaseCreated !== false ||
      proof.host?.nodeArchitecture !== toNodeArch(arch) || proof.installer !== name ||
      audit?.architecture !== arch || !(audit.filesCompared > 0) || !digest(audit.archiveSHA256) ||
      !digest(proof.runtimeManifestSHA256) || !digest(proof.installerSHA256)) fail('switch_proof_invalid');
  if (arch === 'arm64') verifiedSmoke(proof.packagedSmoke);
  // upload-artifact retains folders under the common .artifacts root.
  const files = fs.readdirSync(dir, {recursive: true}).filter(f => f.endsWith('.exe'));
  if (files.length !== 1 || path.basename(files[0]) !== name) fail('switch_installer_invalid');
  const absolute = path.join(dir, files[0]);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.size !== proof.installerBytes || hash(absolute) !== proof.installerSHA256 ||
      fs.readFileSync(absolute + '.sha256', 'utf8').trim() !== proof.installerSHA256 + '  ' + name) {
    fail('switch_installer_mismatch');
  }
  return {arch, absolute, version: VERSION, sha256: proof.installerSHA256, distribution:proof.distribution,
    expected: {archiveSHA256: audit.archiveSHA256, runtimeManifestSHA256: proof.runtimeManifestSHA256}};
}

function identity(file) {
  const stat = fs.lstatSync(file, {bigint: true});
  if (!stat.isFile() || !stat.size || !stat.ino || stat.nlink !== 1n) fail('switch_file_invalid');
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

// Only seed a terminal record after the first real service has created and closed
// its database. No queued work, media URL or account is needed.
function database(file, downloads, seed) {
  const db = new DatabaseSync(file, {readOnly: !seed});
  try {
    if (seed) {
      const now = BigInt(Date.now()) * 1000000n;
      db.prepare("INSERT INTO jobs(id,url,quality,existing_policy,status,created_at,updated_at,finished_at,output_directory) " +
        "VALUES('woa-history','https://example.invalid/offline','flac','fail','succeeded',?,?,?,?)")
        .run(now, now, now, downloads);
      db.prepare("UPDATE service_settings SET value=? WHERE key='native_download_directory'").run(downloads);
    }
    const job = db.prepare("SELECT status,quality,url,existing_policy,output_directory FROM jobs WHERE id='woa-history' AND deleted_at IS NULL").get();
    const setting = key => db.prepare('SELECT value FROM service_settings WHERE key=?').get(key)?.value;
    const prefs = setting('downloadPreferences.v1');
    if (job?.status !== 'succeeded' || job.url !== 'https://example.invalid/offline' || job.existing_policy !== 'fail' ||
        job.output_directory !== downloads || job.quality !== 'flac' ||
        setting('native_download_directory') !== downloads || setting('download_concurrency') !== '2' ||
        !prefs || JSON.parse(prefs).language !== 'fr-CA') fail('switch_data_lost');
    return prefs;
  } finally { db.close(); }
}

function profileGuard(profile, scratch, historical) {
  fs.mkdirSync(profile); // exclusive: fail if an installation or profile appeared after preflight
  const marker = path.join(profile, '.native-fixture');
  fs.writeFileSync(marker, 'synthetic-only\n', {flag: 'wx'});
  const markerId = identity(marker);
  const downloads = path.join(scratch, 'downloads');
  fs.mkdirSync(downloads);
  const data = path.join(profile, 'native-v2');
  const runtime = path.join(data, 'runtime');
  const jobs = path.join(data, 'jobs.db');
  const disks = new Map();
  let jobsID, preferences;
  return function check(booted) {
    if (identity(marker) !== markerId || fs.readFileSync(marker, 'utf8') !== 'synthetic-only\n') fail('switch_marker_lost');
    const unexpected = historical ? 'data-amd64.img' : 'data.img';
    if (fs.existsSync(path.join(runtime, unexpected))) fail('switch_unexpected_disk');
    for (const arch of arches) {
      const legacy = historical && arch === 'amd64';
      const file = path.join(runtime, legacy ? 'data.img' : 'data-' + arch + '.img');
      const previous = disks.get(arch);
      if (!previous && arch !== booted) {
        if (fs.existsSync(file)) fail('switch_unexpected_disk');
        continue;
      }
      if (!fs.existsSync(file)) fail('switch_disk_missing');
      const id = identity(file);
      const bytes = fs.readFileSync(file);
      if (legacy && (bytes.length !== 67108864 || bytes.readUInt16LE(0x438) !== 0xef53 ||
          bytes.subarray(0x478, 0x488).toString('latin1').replace(/\0+$/, '') !== 'AMDLV2')) fail('history_disk_invalid');
      const uuid = '5d3be52649264d35b4f52b8ec0784c0' + (arch === 'amd64' ? '1' : '2');
      if (bytes.subarray(0x468, 0x478).toString('hex') !== uuid) fail('switch_disk_architecture');
      const sha = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
      // Only the disk of the just-booted guest is allowed to change contents.
      if (previous && (previous.id !== id || previous.size !== bytes.length ||
          (arch !== booted && previous.sha !== sha))) fail('switch_disk_changed');
      // The historical disk is mounted read/write by both versions only in
      // a same-architecture upgrade. Require a new ext4 mount, not just a
      // surviving filename or a newly initialized copy of the template.
      const mounts = legacy ? bytes.readUInt16LE(0x434) : undefined;
      if (legacy && booted === arch && previous && mounts <= previous.mounts) fail('legacy_disk_not_reused');
      disks.set(arch, {id, sha, size: bytes.length, mounts});
    }
    if (!jobsID && !booted) return;
    const id = identity(jobs);
    if (jobsID && jobsID !== id) fail('switch_database_replaced');
    const prefs = database(jobs, downloads, !jobsID);
    if (preferences && preferences !== prefs) fail('switch_preferences_changed');
    jobsID = id;
    preferences = prefs;
    return disks.get('amd64')?.mounts;
  };
}

function roundTrip(packages, work, profile, report, ops = device) {
  const {historicalRuntime = history.installedRuntime} = ops;
  const directory = path.join(work, 'installed');
  const scratch = path.join(work, 'scratch');
  fs.mkdirSync(scratch);
  const historical = report.mode === 'ci-history';
  const check = profileGuard(profile, scratch, historical);
  const other = arches.find(arch => arch !== report.first);
  // Never downgrade the migrated profile back to the historical application.
  const sequence = historical ? ['amd64', 'arm64'] : [report.first, other, report.first];
  for (const arch of sequence) {
    const pkg = packages[arch];
    const legacy = historical && arch === 'amd64';
    const version = legacy ? report.sourceVersion : VERSION;
    if (legacy && pkg.version !== version) fail('history_version_mismatch');
    const step = {arch, version, uninstall: 'not_run'};
    report.steps.push(step);
    const stage = name => {
      report.stage = name;
      console.log('[WoA] ' + arch + ' ' + name);
    };
    stage('install');
    ops.install(pkg, directory); // returns only after verifying registration and ownership
    try {
      check();
      stage('verify');
      const phase = path.join(scratch, 'phase-' + report.steps.length);
      fs.mkdirSync(phase);
      const manifest = legacy ? historicalRuntime(directory, phase, version)
        : ops.installedRuntime(directory, version, phase, pkg.expected, arch);
      stage('launch');
      const expected = report.steps.length === 1 ? 'seeded' : 'restored';
      const env = {...device.offlineEnvironment(scratch), WOA_CHECK: expected};
      const launch = ops.launch(directory, version, manifest, env, {arch, check: expected, step, legacy, sourceVersion:report.sourceVersion});
      if (arch === 'amd64') {
        if (launch.scope !== (legacy ? history.scope : 'installed-x64-profile-on-woa') || launch.electronArchitecture !== 'x64' ||
            launch.profileVerified !== true || launch.guestRequired !== false ||
            launch.realAccountsUsed !== 0 || launch.mediaRequestsAttempted !== 0) fail('x64_profile_failed');
        step.launch = launch;
      } else {
        step.launch = verifiedSmoke(launch, 'arm64');
        if (launch.accelerator !== 'tcg' || launch.acceleratorFallback !== null) fail('direct_tcg_required');
        step.launch.acceleratorFallback = null;
        if (launch.updates) step.launch.updates = launch.updates;
      }
      stage('profile');
      check(arch);
      step.profile = expected;
    } finally {
      step.uninstall = 'pending';
      try {
        ops.removeInstalled(directory, version);
        step.uninstall = 'removed';
      } catch (error) {
        report.cleanupFailure = device.reason(error);
        throw error;
      }
    }
    stage('after_uninstall');
    check();
    step.preserved = true;
  }
  report.profilePreserved = true;
  report.disksPreserved = true;
  if (historical) Object.assign(report, {legacyDiskPreserved:true, separateArm64Disk:true,
    taskHistoryPreserved:true, downloadSettingsPreserved:true});
}

function nativeContext(env, upgrade = false) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      env.RUNNER_OS !== 'Windows' || env.RUNNER_ARCH !== 'X64' || env.GITHUB_JOB !== (upgrade ? 'woa-x64-upgrade' : 'woa-x64-guest') ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || !digest(env.WOA_AMD64_PROOF)) fail('x64_context_invalid');
  const result = {commit: env.GITHUB_SHA, proofs: {amd64: env.WOA_AMD64_PROOF}};
  if (upgrade) {
    if (!['1.0.5','1.1.0-beta.3'].includes(env.WOA_HISTORY_VERSION) || !require('semver').lt(env.WOA_HISTORY_VERSION, VERSION)) {
      fail('x64_upgrade_version_invalid');
    }
    history.pin(env.WOA_HISTORY_VERSION);
    result.sourceVersion = env.WOA_HISTORY_VERSION;
  }
  return result;
}

function nativeGuest(pkg, work, report, ops = device) {
  const directory = path.join(work, 'installed');
  const scratch = path.join(work, 'scratch');
  fs.mkdirSync(scratch);
  report.stage = 'install';
  ops.install(pkg, directory);
  report.uninstall = 'pending';
  try {
    report.stage = 'verify';
    const manifest = ops.installedRuntime(directory, VERSION, scratch, pkg.expected, 'amd64');
    report.stage = 'launch';
    const launch = ops.launch(directory, VERSION, manifest, device.offlineEnvironment(scratch), undefined, 'amd64');
    // The x64 job verifies startup with the application's default accelerator.
    // Only the separate Windows ARM64 jobs require direct TCG.
    const smoke = verifiedSmoke(launch, 'amd64');
    report.launch = {...smoke, acceleratorFallback: device.checkedFallback(launch)};
    if (launch.updates) report.launch.updates = launch.updates;
  } finally {
    try {
      ops.removeInstalled(directory, VERSION);
      report.uninstall = 'removed';
    } catch (error) {
      report.cleanupFailure = device.reason(error);
      throw error;
    }
  }
}

// Keep the original registration and default profile through the second
// NSIS invocation. Only the final owned installation may be uninstalled.
function nativeUpgrade(source, target, work, profile, report, ops = device) {
  if (source.arch !== 'amd64' || target.arch !== 'amd64' || source.version !== report.sourceVersion ||
      source.sha256 !== history.pin(report.sourceVersion).sha256 || target.version !== VERSION ||
      source.sha256 === target.sha256) fail('x64_upgrade_pair_invalid');
  const directory = path.join(work, 'installed');
  const scratch = path.join(work, 'scratch');
  fs.mkdirSync(scratch);
  const check = profileGuard(profile, scratch, true);
  report.steps = [];
  let installed;
  try {
    for (const pkg of [source, target]) {
      const legacy = pkg === source;
      const expected = legacy ? 'seeded' : 'restored';
      const step = {version:pkg.version, arch:'amd64', action:legacy ? 'install' : 'upgrade'};
      report.steps.push(step);
      report.stage = step.action;
      if (!legacy) ops.assertOwned(directory, source.version);
      check();
      ops.install(pkg, directory);
      installed = pkg;
      report.uninstall = 'pending';
      report.stage = 'verify';
      check(); // Before startup even the old disk's entire SHA-256 must still match.
      const manifest = legacy
        ? (ops.historicalRuntime || history.installedRuntime)(directory, scratch, source.version)
        : ops.installedRuntime(directory, VERSION, scratch, target.expected, 'amd64');
      report.stage = 'launch';
      const env = {...device.offlineEnvironment(scratch), WOA_CHECK:expected};
      const launch = ops.launch(directory, pkg.version, manifest, env,
        {arch:'amd64', upgrade:true, legacy, check:expected, step});
      step.launch = {...verifiedSmoke(launch, 'amd64'), acceleratorFallback:device.checkedFallback(launch)};
      if (launch.profileCheck !== expected || launch.appearanceCheck !== expected) fail('x64_preferences_missing');
      step.launch.machineSource = legacy ? 'pinned-x64-bundle' : 'runtime';
      step.profile = expected;
      step.appearance = expected;
      if (!legacy && source.version === '1.0.5') {
        if (launch.newAppearanceDefaults !== true) fail('x64_defaults_missing');
        report.newAppearanceDefaults = true;
      }
      report.stage = 'profile';
      step.legacyDiskMounts = check('amd64');
      if (!step.legacyDiskMounts) fail('legacy_disk_not_mounted');
    }
  } finally {
    if (installed) {
      try {
        ops.removeInstalled(directory, installed.version);
        report.uninstall = 'removed';
      } catch (error) {
        report.cleanupFailure = device.reason(error);
        throw error;
      }
    }
  }
  report.stage = 'after_uninstall';
  check();
  Object.assign(report, {upgrade:'passed', legacyDiskPreserved:true, legacyDiskReused:true,
    profilePreserved:true, taskHistoryPreserved:true, downloadSettingsPreserved:true, appearancePreserved:true});
}

function main() {
  const jobs = {
    '--run': {name:'woa-switch', mode:'ci-switch', context},
    '--history': {name:'woa-history', mode:'ci-history', context:historyContext},
    '--x64-upgrade': {name:'woa-x64-upgrade', mode:'ci-x64-upgrade', context:env=>nativeContext(env, true)},
    '--native-x64': {name:'woa-x64-guest', mode:'ci-x64-guest', context:nativeContext},
  };
  const flag = process.argv[2];
  const upgrade = flag === '--x64-upgrade';
  const native = upgrade || flag === '--native-x64';
  const historical = flag === '--history';
  if (process.argv.length !== 3 || !Object.hasOwn(jobs, flag) || process.platform !== 'win32' ||
      process.arch !== (native ? 'x64' : 'arm64')) fail('hosted_windows_required');
  const {name, mode, context:readContext} = jobs[flag];
  const hostArch = native ? 'amd64' : 'arm64';
  const report = {schemaVersion: 2, mode, hostArch, ...readContext(process.env), version: VERSION,
    stage: 'preflight', passed: false};
  if (!native) Object.assign(report, {whpx: 'not_run', fallback: 'not_run'});
  const output = path.join(ROOT, '.artifacts', name + '-report.json');
  fs.writeFileSync(output, JSON.stringify(report), {flag: 'wx'});
  try {
    const host = device.inventory();
    device.preflight(host, hostArch);
    report.windowsBuild = host.build;
    const packages = {};
    report.stage = 'packages';
    const input = path.join(ROOT, '.artifacts/woa-switch');
    for (const arch of Object.keys(report.proofs)) packages[arch] = readPackage(input, arch, report);
    if (historical) packages.amd64 = history.installer(path.join(input, 'legacy-x64'), report.sourceVersion);
    report.installers = {amd64: packages.amd64.sha256};
    const work = path.join(ROOT, '.artifacts', name + '-work');
    fs.mkdirSync(work);
    device.preflight(device.inventory(), hostArch);
    if (upgrade) {
      const source = history.installer(path.join(input, 'legacy-x64'), report.sourceVersion);
      report.installers.source = source.sha256;
      nativeUpgrade(source, packages.amd64, work, path.join(process.env.APPDATA, 'AppleMusicDownloader-v2-test'), report);
    } else if (native) {
      nativeGuest(packages.amd64, work, report);
    } else {
      if (packages.amd64.sha256 === packages.arm64.sha256) fail('switch_packages_identical');
      report.installers.arm64 = packages.arm64.sha256;
      report.steps = [];
      const profile = path.join(process.env.APPDATA, 'AppleMusicDownloader-v2-test');
      roundTrip(packages, work, profile, report);
    }
    report.passed = true;
    delete report.stage;
  } catch (error) {
    report.failure = device.reason(error);
  }
  // The VM and its synthetic profile are discarded together. Never upload either.
  report.status = report.passed ? 'passed' : 'failed';
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  return report.passed ? 0 : 1;
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) { console.error(device.reason(error)); process.exitCode = 1; }
}
module.exports = {context, historyContext, readPackage, roundTrip, nativeContext, nativeGuest, nativeUpgrade};
