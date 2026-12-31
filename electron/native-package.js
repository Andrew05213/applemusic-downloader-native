'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {makeManifest, guestSourceInventory} = require('./build-native-runtime');
const {VERSION} = require('./native-version');
const {normalizeNativeArch, qemuExecutable} = require('./native-arch');
const {verifyPeMachine} = require('./native-pe');
const ROOT = path.resolve(__dirname, '..');
const ELECTRON = '45.0.0';
const UI_FILES = ['src/main/native-main.js', 'src/preload/native-preload.js', 'src/preload/native-startup-preload.js', 'src/renderer/native-startup.html', 'src/renderer/native-startup.js', 'src/renderer/native-migration.js', 'src/renderer/native-startup.css', 'src/renderer/native-index.html', 'src/renderer/native-login.html', 'src/renderer/native-login.js', 'src/renderer/native-renderer.js', 'src/renderer/native-stream.js', 'src/renderer/native.css', 'src/renderer/native-shell.css', 'electron/native-cache.js', 'electron/native-service.js', 'electron/native-login.js', 'electron/native-startup.js', 'electron/native-version.js', 'electron/native-diagnostics.js'];
UI_FILES.push('src/renderer/native-motion.js', 'src/renderer/native-motion.css');
UI_FILES.push('src/renderer/native-covers.js', 'src/renderer/native-covers.css');
UI_FILES.push('src/renderer/native-player.js', 'src/renderer/native-player.css');
UI_FILES.push('src/renderer/native-glass-refine.css', 'src/renderer/native-glass-visual.js');
UI_FILES.push('electron/native-arch.js', 'electron/native-updates.js', 'src/renderer/native-appearance.js', 'src/renderer/native-appearance.css');
UI_FILES.push('electron/native-interaction.js', 'src/renderer/native-auth-interaction.js');
UI_FILES.push('src/renderer/native-auth-presentation.js');
UI_FILES.push('src/renderer/native-account-input.js');
UI_FILES.push('src/assets/app-icon.png', 'src/assets/app-icon.ico');
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const SOURCE_FIELDS = {patchSHA256: 'lite-native.patch', recipeSHA256: 'Dockerfile', initSHA256: 'init', assemblySHA256: 'build-guest.sh',
  sessionPatchSHA256: 'lite-session.patch', nativeLoginSHA256: 'native_login.h', nativeServiceSHA256: 'native_service.h',
  storeBridgeSHA256: 'native_store_bridge.h', storeBridgePatchSHA256: 'lite-store-bridge.patch', networkCheckSHA256: 'check-wrapper-network.py', extractionToolsLockSHA256: 'build-tools.lock.json'};
const ARM64_SOURCE_FIELDS = {...SOURCE_FIELDS, recipeSHA256: 'Dockerfile.arm64', initSHA256: 'init-arm64', assemblySHA256: 'build-guest-arm64.sh', rootfsExtractorSHA256: 'extract-arm64-rootfs.py'};

function sourceFieldsFor(arch) {
  return arch === 'arm64' ? ARM64_SOURCE_FIELDS : SOURCE_FIELDS;
}

// A wrapper pin alone cannot distinguish an old guest from the current
// device-only guest. Compare its native and complete production Go inputs before
// allowing a new installer to combine it with today's backend and renderer.
function verifyGuestSources(bundle, repository = ROOT) {
  try {
    const native = path.join(repository, 'native-runtime');
    const lock = JSON.parse(fs.readFileSync(path.join(native, 'inputs.lock.json'), 'utf8'));
    const agentLock = JSON.parse(fs.readFileSync(path.join(native, 'guest-agent.lock.json'), 'utf8'));
    const build = JSON.parse(fs.readFileSync(path.join(bundle, 'evidence/build.json'), 'utf8'));
    const arch = build.architecture === undefined ? 'amd64' : normalizeNativeArch(build.architecture);
    const profile = arch === 'arm64' ? lock.arm64 : {wrapper: lock.wrapper, qemu: lock.qemu};
    if (build.schemaVersion !== 1 || build.publicReleaseAllowed !== false || build.wrapperCommit !== profile.wrapper.commit || build.sourceSHA256 !== profile.wrapper.sha256 ||
        build.sourceDateEpoch !== lock.sourceDateEpoch || build.qemuInstallerSHA512 !== profile.qemu.sha512 ||
        build.inputsLockSHA256 !== hash(path.join(native, 'inputs.lock.json'))) throw new Error();
    if (arch === 'arm64' && (build.rootfsSHA256 !== lock.arm64.rootfs.sha256 || build.kernelSHA256 !== lock.arm64.kernel.sha256 ||
        build.busyboxSHA256 !== lock.arm64.busybox.sha256 || build.qemuVersion !== lock.arm64.qemu.version)) throw new Error();
    const toolchainFile = path.join(bundle, 'evidence/toolchain-build.json');
    const toolchain = require('./native-toolchain').verifyEvidence(JSON.parse(fs.readFileSync(toolchainFile, 'utf8')), repository);
    if (build.toolchainID !== toolchain.imageID || build.toolchainDefinitionSHA256 !== toolchain.definitionSHA256 || build.toolchainEvidenceSHA256 !== hash(toolchainFile)) throw new Error();
    for (const [field, file] of Object.entries(sourceFieldsFor(arch))) if (build[field] !== hash(path.join(native, file))) throw new Error();
    const sourceFile = path.join(bundle, 'evidence/guest-agent-source.json');
    if (build.guestAgentSourceSHA256 !== hash(sourceFile)) throw new Error();
    const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    if (agentLock.schemaVersion !== 1 || agentLock.controlProtocol !== 1 || source.goarch !== arch || typeof source.goVersion !== 'string' || !source.goVersion.startsWith('go version ' + agentLock.goVersion + ' ') ||
        !/^[a-f0-9]{64}$/.test(build.guestAgentSHA256) || source.binarySHA256 !== build.guestAgentSHA256 || !source.sources || typeof source.sources !== 'object' || Array.isArray(source.sources)) throw new Error();
    const expected = guestSourceInventory(repository);
    if (Object.keys(expected).length !== Object.keys(source.sources).length || Object.entries(expected).some(([file, digest]) => source.sources[file] !== digest)) throw new Error();
    return {...build, architecture: arch};
  } catch { throw new Error('native_bundle_source_stale'); }
}

function verifyBundleSources(bundle, repository = ROOT) {
  const build = verifyGuestSources(bundle, repository);
  try { if (build.manifestSHA256 !== hash(path.join(bundle, 'bundle.json'))) throw new Error(); }
  catch { throw new Error('native_bundle_source_stale'); }
  return build;
}

function walk(root, prefix = '') {
  const files = {};
  for (const name of fs.readdirSync(path.join(root, prefix)).sort()) {
    const relative = (prefix ? prefix + '/' : '') + name;
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('native_package_link_rejected');
    if (stat.isDirectory()) Object.assign(files, walk(root, relative));
    else if (stat.isFile()) files[relative] = {sha256: hash(file), size: stat.size};
    else throw new Error('native_package_file_invalid');
  }
  return files;
}

function copyTree(source, destination) {
  // Avoid Node's native recursive cp path handling on long Windows worktrees.
  // walk rejects links/special files; copying never overwrites an existing file.
  fs.mkdirSync(destination, {recursive: true});
  for (const relative of Object.keys(walk(source))) {
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.copyFileSync(path.join(source, relative), target, fs.constants.COPYFILE_EXCL);
  }
}

function verifyReceipt(root, receipt) {
  if (!['amd64', 'arm64'].includes(receipt.architecture) || receipt.schemaVersion !== 1 || receipt.version !== VERSION || receipt.publicReleaseAllowed !== false || receipt.electronVersion !== ELECTRON || !receipt.files || !receipt.ui) throw new Error('native_package_receipt_invalid');
  for (const [relative, identity] of Object.entries(receipt.files)) {
    if (path.posix.normalize(relative) !== relative || relative.startsWith('../') || path.isAbsolute(relative) || relative.includes('\\')) throw new Error('native_package_path_invalid');
    const file = path.join(root, relative);
    if (!fs.lstatSync(file).isFile() || fs.statSync(file).size !== identity.size || hash(file) !== identity.sha256) throw new Error('native_package_identity_mismatch');
  }
  return true;
}

function verifiedNetworkManifest(bundle, repository) {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'bundle.json'), 'utf8'));
  const arch = normalizeNativeArch(manifest.architecture || 'amd64');
  const computed = makeManifest(bundle, {isolated: false, arch});
  if (manifest.isolated !== false || manifest.controlProtocol !== 1 || JSON.stringify(manifest) !== JSON.stringify(computed)) throw new Error('native_network_bundle_invalid');
  const build = JSON.parse(fs.readFileSync(path.join(bundle, 'evidence/build.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(repository, 'native-runtime/inputs.lock.json'), 'utf8'));
  const profile = arch === 'arm64' ? lock.arm64 : {wrapper: lock.wrapper};
  if (build.publicReleaseAllowed !== false || build.wrapperCommit !== profile.wrapper.commit || build.sourceSHA256 !== profile.wrapper.sha256 || (build.architecture || 'amd64') !== arch) throw new Error('native_bundle_provenance_invalid');
  verifyBundleSources(bundle, repository);
  return {manifest, lock, architecture: arch};
}

// Never edit the exported input or sign off on a rehash of arbitrary staged
// files. Project the *verified* manifest, retaining every other file identity.
function stageRuntime(bundle, destination, repository = ROOT) {
  const {manifest} = verifiedNetworkManifest(bundle, repository);
  const {unusedQemuFlash} = require('./build-native-runtime');
  const omitted = new Set(Object.keys(manifest.files).filter(name =>
    path.posix.dirname(name) === manifest.firmware && unusedQemuFlash(path.posix.basename(name))));
  for (const relative of omitted) delete manifest.files[relative];
  for (const name of ['guest', 'qemu', 'notices', 'evidence']) {
    const source = path.join(bundle, name);
    for (const relative of Object.keys(walk(source))) {
      if (omitted.has(name + '/' + relative)) continue;
      const target = path.join(destination, name, relative);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.copyFileSync(path.join(source, relative), target, fs.constants.COPYFILE_EXCL);
    }
  }
  const output = path.join(destination, 'bundle.json');
  if (!omitted.size) {
    fs.copyFileSync(path.join(bundle, 'bundle.json'), output, fs.constants.COPYFILE_EXCL);
    return;
  }
  fs.writeFileSync(output, JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
  const evidence = path.join(destination, 'evidence/build.json');
  const build = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  fs.writeFileSync(evidence, JSON.stringify({...build, inputManifestSHA256: build.manifestSHA256, manifestSHA256: hash(output)}, null, 2) + '\n');
}

function verifyArchitectureBinaries(root, arch) {
  for (const relative of ['bin/amdl-service.exe', 'bin/amdl-desktop.exe', 'bin/audio-tools/ffmpeg.exe', 'bin/audio-tools/ffprobe.exe', 'native-runtime/qemu/' + qemuExecutable(arch)]) {
    verifyPeMachine(path.join(root, relative), arch);
  }
  return true;
}

function createReceipt(stage, bundle, repository = ROOT) {
  const {manifest, lock, architecture: arch} = verifiedNetworkManifest(bundle, repository);
  const runtime = path.join(repository, 'node_modules/electron/dist');
  if (fs.readFileSync(path.join(runtime, 'version'), 'utf8').trim() !== ELECTRON) throw new Error('native_electron_identity_invalid');
  verifyPeMachine(path.join(runtime, 'electron.exe'), arch);
  const ui = Object.fromEntries(UI_FILES.map(file => [file, hash(path.join(repository, file))]));
  const files = {...Object.fromEntries(Object.entries(walk(path.join(stage, 'bin'))).map(([p, v]) => ['bin/' + p, v])), ...Object.fromEntries(Object.entries(walk(path.join(stage, 'native-runtime'))).map(([p, v]) => ['native-runtime/' + p, v]))};
  return {schemaVersion: 1, architecture: arch, version: VERSION, publicReleaseAllowed: false, sourceDateEpoch: lock.sourceDateEpoch, electronVersion: ELECTRON, electronOriginalEXESHA256: hash(path.join(runtime, 'electron.exe')), runtimeManifestSHA256: hash(path.join(bundle, 'bundle.json')), wrapperCommit: manifest.wrapperCommit, files, ui};
}

function prepare(stage, bundle) {
  if (fs.existsSync(stage)) throw new Error('native_stage_must_be_new');
  const {architecture: arch} = verifiedNetworkManifest(bundle, ROOT);
  fs.mkdirSync(path.join(stage, 'bin'), {recursive: true});
  for (const name of ['amdl-service.exe', 'amdl-desktop.exe']) fs.copyFileSync(path.join(ROOT, 'electron/bin', name), path.join(stage, 'bin', name));
  // Copy explicitly selected immutable trees; never a repository/config/profile glob.
  require('./native-audio-tools').stage(path.join(ROOT, 'electron/bin/audio-tools'), path.join(stage, 'bin/audio-tools'), arch);
  const runtime = path.join(stage, 'native-runtime');
  stageRuntime(bundle, runtime);
  verifyArchitectureBinaries(stage, arch);
  const receipt = createReceipt(stage, runtime);
  fs.writeFileSync(path.join(stage, 'native-package.json'), JSON.stringify(receipt, null, 2) + '\n', {flag: 'wx'});
  verifyStage(stage);
  return receipt;
}

function verifyStage(stage) {
  const receipt = JSON.parse(fs.readFileSync(path.join(stage, 'native-package.json'), 'utf8'));
  verifyReceipt(stage, receipt);
  verifyBundleSources(path.join(stage, 'native-runtime'));
  verifyArchitectureBinaries(stage, receipt.architecture);
  require('./native-audio-tools').verify(path.join(stage, 'bin/audio-tools'), receipt.architecture);
  for (const [file, digest] of Object.entries(receipt.ui)) if (hash(path.join(ROOT, file)) !== digest) throw new Error('native_ui_changed_after_staging');
  if (hash(path.join(ROOT, 'node_modules/electron/dist/electron.exe')) !== receipt.electronOriginalEXESHA256) throw new Error('native_electron_changed_after_staging');
  verifyPeMachine(path.join(ROOT, 'node_modules/electron/dist/electron.exe'), receipt.architecture);
  return receipt;
}

module.exports = {createReceipt, verifyReceipt, verifyGuestSources, verifyBundleSources, prepare, stageRuntime, verifyStage, verifyArchitectureBinaries, hash, walk, copyTree, UI_FILES, ELECTRON, ROOT, sourceFieldsFor};
