'use strict';

// Collect only after audit-native-installer has compared the extracted payload
// with the staged build. Never copy an executable, a disk or an entire tree.
const fs = require('node:fs');
const path = require('node:path');
const {ROOT, hash, walk, ELECTRON} = require('../electron/native-package');
const {VERSION} = require('../electron/native-version');
const {artifactSuffix} = require('../electron/native-arch');
const {VARIANTS} = require('../electron/native-audio-tools');
const {inspectBundle} = require('./inventory-qemu');
const {collect} = require('./collect-go-licenses');
const lock = require('./inputs.lock.json');
const arches = ['amd64', 'arm64'];
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
const check = condition => { if (!condition) throw Error('native_materials_invalid'); };
const digest = value => /^[0-9a-f]{64}$/.test(value);
const installer = arch => 'AppleMusicDownloader-' + VERSION + '-Setup' + artifactSuffix(arch) + '.exe';

function describe(arch, files, go, qemu, agent) {
  const arm = arch === 'arm64';
  const profile = arm ? lock.arm64 : lock;
  const audio = VARIANTS[arch];
  const components = [], licenses = [], gaps = [];
  function component(name, source, candidates, outstanding) {
    const texts = [];
    for (const file of candidates) {
      if (!files[file]?.size) {
        gaps.push({component: name, missingText: file});
        continue;
      }
      const target = 'licenses/' + file;
      licenses.push({component: name, file, target, ...files[file]});
      texts.push(target);
    }
    components.push({name, source, texts});
    if (outstanding) gaps.push({component: name, review: outstanding});
  }
  component('Application', {version: VERSION, license: 'Apache-2.0'},
    ['resources/LICENSE', 'resources/NOTICE', 'resources/NATIVE-LOCAL-NOTICE.md'], 'Review project notices and contributions.');
  component('Electron and Chromium', {version: ELECTRON}, ['LICENSE.electron.txt', 'LICENSES.chromium.html'],
    'Check Chromium credits, embedded codecs and attribution against the shipped runtime.');
  component('FFmpeg and FFprobe', {build: audio.build, url: audio.url, sha256: audio.archiveHash},
    ['resources/bin/audio-tools/' + (arm ? 'LICENSE.txt' : 'LICENSE')],
    'Match source, build configuration, patches and linked libraries to this archive.');
  const firmwareTexts = Object.keys(qemu.files).filter(file => /^share\/(?:[\w.-]+\/)*[\w.-]*licenses?\.txt$/i.test(file));
  component('QEMU', profile.qemu, ['resources/native-runtime/notices/qemu-COPYING',
    'resources/native-runtime/notices/qemu-COPYING.LIB', ...firmwareTexts.map(file => 'resources/native-runtime/qemu/' + file)],
    'Match the Windows build to source, patches and build scripts. Map each DLL and firmware file in qemu.json.');
  component('Wrapper', profile.wrapper, ['resources/native-runtime/notices/wrapper-LICENSE'],
    'Review modifications, source delivery and notices for this commit.');
  for (const name of ['cJSON', 'Dobby', 'runv2']) {
    component(name, name === 'runv2' ? {directory: 'apple-music-downloader/utils/runv2'} :
      {commit: lock.toolchain[name.toLowerCase()]}, ['resources/third-party-licenses/' + name + '-LICENSE'],
      'Verify attribution and correspondence to linked code.');
  }
  const kernel = Object.keys(lock.packages).find(name => name.startsWith('linux-image-'));
  for (const [name, pin] of [['Linux', arm ? profile.kernel : kernel], ['BusyBox', arm ? profile.busybox : 'busybox-static']]) {
    component(name, arm ? pin : {package: pin, version: lock.packages[pin], snapshot: lock.debianSnapshot}, [],
      'Collect Debian copyright, exact source, configuration and binary correspondence evidence.');
  }
  component('Guest agent', {goVersion: require('./guest-agent.lock.json').goVersion, sha256: agent.binarySHA256,
    architecture: agent.goarch, scope: 'guest build evidence'}, [], 'Verify the embedded agent and its linked modules in the initramfs.');
  component('Guest and Android runtime', arm ? profile.rootfs : {wrapperCommit: profile.wrapper.commit}, [],
    'Only guest image hashes verified. Inventory initramfs, guest agent and system.qcow2 contents, including opaque Apple/Android dependencies and redistribution terms.');
  component('Go runtime and modules', {version: go.standardLibraryLicense.goVersion, inventory: 'go/inventory.json'}, [],
    'Review module candidates, file attribution and linked sources for both Windows binaries.');
  for (const mod of go.modules) {
    if (!mod.licenseCandidates.length) gaps.push({component: mod.module, missingText: mod.version});
  }
  component('Packaging and npm dependencies', {lock: 'package-lock.json', inventory: 'npm-build.json'}, [],
    'Review the installer bootstrap, build dependencies and any redistributed npm code separately.');
  return {components, licenses, gaps};
}

function generate(audit, commit, {repository = ROOT, collectGo = collect} = {}) {
  const {architecture: arch, payload, installerSHA256, archiveSHA256, runtimeManifestSHA256} = audit;
  check(audit.passed === true && audit.version === VERSION && arches.includes(arch) &&
    /^[0-9a-f]{40}$/.test(commit) && digest(installerSHA256) && digest(runtimeManifestSHA256));
  const resources = path.join(payload, 'resources');
  const receipt = read(path.join(resources, 'native-package.json'));
  const qemu = inspectBundle(path.join(resources, 'native-runtime'), repository);
  check(qemu.architecture === arch && qemu.manifestSHA256 === runtimeManifestSHA256 &&
    receipt.architecture === arch && receipt.runtimeManifestSHA256 === runtimeManifestSHA256);
  const files = walk(payload);
  check(digest(archiveSHA256) && files['resources/app.asar']?.sha256 === archiveSHA256);
  for (const [file, identity] of Object.entries(receipt.files)) {
    check(files['resources/' + file]?.sha256 === identity.sha256);
  }
  const dir = path.join(repository, '.artifacts', 'materials-' + arch);
  fs.mkdirSync(path.dirname(dir), {recursive: true});
  fs.mkdirSync(dir);
  const goDir = path.join(dir, 'go');
  const binaries = ['amdl-service.exe', 'amdl-desktop.exe'];
  collectGo(goDir, binaries.map(name => path.join(resources, 'bin', name)), {offline: true});
  const go = read(path.join(goDir, 'inventory.json'));
  for (const name of binaries) {
    const file = files['resources/bin/' + name];
    check(file && go.inputs.some(item => item.name === name && item.sha256 === file.sha256));
  }
  const agent = read(path.join(resources, 'native-runtime/evidence/guest-agent-source.json'));
  const {components, licenses, gaps} = describe(arch, files, go, qemu, agent);
  const npmLock = path.join(repository, 'package-lock.json');
  const npm = Object.entries(read(npmLock).packages).filter(([key]) => key).map(([key, pkg]) => ({
    path: key, name: pkg.name || key.split('node_modules/').at(-1), version: pkg.version,
    integrity: pkg.integrity, declaredLicense: pkg.license || null, dev: pkg.dev === true, optional: pkg.optional === true,
  }));
  for (const pkg of npm) {
    if (!pkg.declaredLicense) gaps.push({component: pkg.name, review: 'Missing npm license declaration for ' + pkg.version});
  }
  for (const {file, target, sha256, size} of licenses) {
    const source = path.join(payload, file), dest = path.join(dir, target);
    check(size <= 32 * 1024 * 1024 && !fs.readFileSync(source).includes(0));
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    check(hash(dest) === sha256);
  }
  const identity = {schemaVersion: 1, commit, version: VERSION, architecture: arch, installer: installer(arch),
    installerSHA256, archiveSHA256, runtimeManifestSHA256, authorizationReviewComplete: false};
  write(path.join(dir, 'qemu.json'), qemu);
  write(path.join(dir, 'npm-build.json'), {scope: 'Lockfile entries only. Installation and redistribution not established.', packages: npm});
  write(path.join(dir, 'components.json'), {...identity, components, files, ui: receipt.ui,
    inputsLockSHA256: hash(path.join(repository, 'native-runtime/inputs.lock.json')),
    packageLockSHA256: hash(npmLock)});
  write(path.join(dir, 'licenses.json'), {...identity, licenses, go: 'go/inventory.json'});
  write(path.join(dir, 'gaps.json'), {...identity, gaps});
  const index = path.join(dir, 'index.json');
  write(index, {...identity, files: walk(dir)});
  return hash(index);
}

// Called only after dual-verify has checked both installers and their proofs.
// Cross-platform enumeration order may differ between Windows and Linux.
function summarize(root, commit, proofs) {
  const dir = path.join(root, 'dual-materials');
  check(fs.readdirSync(dir).sort().join() === arches.join() && /^[a-f0-9]{40}$/.test(commit));
  const rows = ['# Windows distribution materials', '', 'Commit ' + commit, '',
    'Evidence only. Source correspondence and redistribution review remain open.'];
  const reports = [];
  for (const arch of arches) {
    const proofFile = path.join(root, 'woa-switch', arch, 'native-' + arch + '-preview-evidence.json');
    check(hash(proofFile) === proofs[arch]);
    const proof = read(proofFile);
    check(proof.commit === commit && proof.version === VERSION && proof.architecture === arch &&
      proof.installer === installer(arch) && digest(proof.installerSHA256));
    const folder = path.join(dir, arch);
    const actual = walk(folder);
    check(digest(proof.materialsSHA256) && actual['index.json']?.sha256 === proof.materialsSHA256);
    delete actual['index.json'];
    const index = read(path.join(folder, 'index.json'));
    check(index.architecture === arch && index.commit === commit && index.version === VERSION &&
      index.installer === installer(arch) && index.installerSHA256 === proof.installerSHA256 &&
      index.runtimeManifestSHA256 === proof.runtimeManifestSHA256 && index.archiveSHA256 === proof.installerAudit.archiveSHA256 &&
      index.authorizationReviewComplete === false && require('node:util').isDeepStrictEqual(index.files, actual));
    const {components} = read(path.join(folder, 'components.json'));
    const {licenses} = read(path.join(folder, 'licenses.json'));
    const {gaps} = read(path.join(folder, 'gaps.json'));
    const {modules} = read(path.join(folder, 'go/inventory.json'));
    reports.push({architecture: arch, installer: index.installer, installerSHA256: index.installerSHA256,
      materialsSHA256: proof.materialsSHA256, components, goModules: modules.length, packagedTexts: licenses.length, gaps});
    rows.push('', '## ' + index.installer, '', 'SHA-256 ' + index.installerSHA256, '',
      components.length + ' component groups, ' + modules.length + ' Go modules, ' + licenses.length + ' packaged texts.',
      '', ...gaps.map(g => '- ' + g.component + ' — ' + (g.review || 'Missing text ' + g.missingText)));
  }
  write(path.join(dir, 'summary.json'), {schemaVersion: 1, commit, version: VERSION, authorizationReviewComplete: false, reports});
  fs.writeFileSync(path.join(dir, 'SUMMARY.md'), rows.join('\n') + '\n', {flag: 'wx'});
}

if (require.main === module) {
  const env = process.env;
  summarize(path.join(ROOT, '.artifacts'), env.GITHUB_SHA, {amd64: env.WOA_AMD64_PROOF, arm64: env.WOA_ARM64_PROOF});
}
module.exports = {generate, summarize};
