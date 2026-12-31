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
  return {arch, absolute, version: VERSION, sha256: proof.installerSHA256,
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
    const job = db.prepare("SELECT status,quality,output_directory FROM jobs WHERE id='woa-history' AND deleted_at IS NULL").get();
    const setting = key => db.prepare('SELECT value FROM service_settings WHERE key=?').get(key)?.value;
    const prefs = setting('downloadPreferences.v1');
    if (job?.status !== 'succeeded' || job.output_directory !== downloads || job.quality !== 'flac' ||
        setting('native_download_directory') !== downloads || setting('download_concurrency') !== '2' ||
        !prefs || JSON.parse(prefs).language !== 'fr-CA') fail('switch_data_lost');
    return prefs;
  } finally { db.close(); }
}

function profileGuard(profile, scratch) {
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
    if (fs.existsSync(path.join(runtime, 'data.img'))) fail('switch_legacy_disk_unexpected');
    for (const arch of arches) {
      const file = path.join(runtime, 'data-' + arch + '.img');
      const previous = disks.get(arch);
      if (!previous && arch !== booted) {
        if (fs.existsSync(file)) fail('switch_unexpected_disk');
        continue;
      }
      const id = identity(file);
      const bytes = fs.readFileSync(file);
      const uuid = '5d3be52649264d35b4f52b8ec0784c0' + (arch === 'amd64' ? '1' : '2');
      if (bytes.subarray(0x468, 0x478).toString('hex') !== uuid) fail('switch_disk_architecture');
      const sha = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
      // Only the disk of the just-booted guest is allowed to change contents.
      if (previous && (previous.id !== id || previous.size !== bytes.length ||
          (arch !== booted && previous.sha !== sha))) fail('switch_disk_changed');
      disks.set(arch, {id, sha, size: bytes.length});
    }
    if (!jobsID && !booted) return;
    const id = identity(jobs);
    if (jobsID && jobsID !== id) fail('switch_database_replaced');
    const prefs = database(jobs, downloads, !jobsID);
    if (preferences && preferences !== prefs) fail('switch_preferences_changed');
    jobsID = id;
    preferences = prefs;
  };
}

function roundTrip(packages, work, profile, report, ops = device) {
  const directory = path.join(work, 'installed');
  const scratch = path.join(work, 'scratch');
  fs.mkdirSync(scratch);
  const check = profileGuard(profile, scratch);
  const other = arches.find(arch => arch !== report.first);
  for (const arch of [report.first, other, report.first]) {
    const pkg = packages[arch];
    const step = {arch, uninstall: 'not_run'};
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
      const manifest = ops.installedRuntime(directory, VERSION, phase, pkg.expected, arch);
      stage('launch');
      const expected = report.steps.length === 1 ? 'seeded' : 'restored';
      const env = {...device.offlineEnvironment(scratch), WOA_CHECK: expected};
      const launch = ops.launch(directory, VERSION, manifest, env, {arch, check: expected, step});
      if (arch === 'amd64' && launch.passed === false && launch.failure === 'native_guest_exited') {
        step.launch = launch;
        report.guestFailure = 'woa_x64_guest_exited';
      } else {
        step.launch = verifiedSmoke(launch, arch);
        if (launch.accelerator !== 'tcg' || launch.acceleratorFallback !== null) fail('direct_tcg_required');
      }
      stage('profile');
      check(arch);
      step.profile = expected;
    } finally {
      step.uninstall = 'pending';
      try {
        ops.removeInstalled(directory, VERSION);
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
  if (report.guestFailure) {
    report.stage = 'launch';
    throw Error(report.guestFailure);
  }
}

function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--run' || process.arch !== 'arm64' ||
      process.platform !== 'win32') fail('hosted_arm64_required');
  const report = {schemaVersion: 1, mode: 'ci-switch', ...context(process.env), version: VERSION,
    stage: 'preflight', steps: [], passed: false, whpx: 'not_run', fallback: 'not_run'};
  const output = path.join(ROOT, '.artifacts/woa-switch-report.json');
  fs.writeFileSync(output, JSON.stringify(report), {flag: 'wx'});
  try {
    const host = device.inventory();
    device.preflight(host);
    report.windowsBuild = host.build;
    const packages = {};
    report.stage = 'packages';
    for (const arch of arches) packages[arch] = readPackage(path.join(ROOT, '.artifacts/woa-switch'), arch, report);
    if (packages.amd64.sha256 === packages.arm64.sha256) fail('switch_packages_identical');
    report.installers = {amd64: packages.amd64.sha256, arm64: packages.arm64.sha256};
    const work = path.join(ROOT, '.artifacts/woa-switch-work');
    fs.mkdirSync(work);
    const profile = path.join(process.env.APPDATA, 'AppleMusicDownloader-v2-test');
    device.preflight(device.inventory());
    roundTrip(packages, work, profile, report);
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
module.exports = {context, readPackage, roundTrip};
