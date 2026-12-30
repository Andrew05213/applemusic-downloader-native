'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {prepare, hash, ROOT, verifyBundleSources} = require('./native-package');
const {VERSION} = require('./native-version');
const {normalizeNativeArch, toNodeArch, artifactSuffix} = require('./native-arch');
const {peMachine, expectedMachine, verifyPeMachine} = require('./native-pe');

function run(executable, args, env) {
  const result = spawnSync(executable, args, {cwd: ROOT, env: env || process.env, stdio: 'inherit', shell: false, windowsHide: true});
  if (result.error || result.status !== 0) throw new Error('native_dist_step_failed');
}

function prepareElectron(root, env, runner = run, arch = 'x64') {
  const nativeArch = normalizeNativeArch(arch);
  const electronArch = toNodeArch(nativeArch);
  if (runner === run) clearWrongElectronArchitecture(root, nativeArch);
  const selected = {...env, electron_config_cache: env.ELECTRON_CACHE, ELECTRON_INSTALL_PLATFORM: 'win32', ELECTRON_INSTALL_ARCH: electronArch};
  for (const key of ['ELECTRON_OVERRIDE_DIST_PATH', 'electron_use_remote_checksums', 'npm_config_electron_use_remote_checksums', 'ELECTRON_SKIP_BINARY_DOWNLOAD']) delete selected[key];
  runner(process.execPath, [path.join(root, 'node_modules/electron/install.js')], selected);
}

function clearWrongElectronArchitecture(root, arch) {
  const nativeArch = normalizeNativeArch(arch);
  const executable = path.join(root, 'node_modules/electron/dist/electron.exe');
  try { if (peMachine(executable) === expectedMachine(nativeArch)) return false; } catch {}
  fs.rmSync(path.join(root, 'node_modules/electron/dist'), {recursive: true, force: true});
  fs.rmSync(path.join(root, 'node_modules/electron/path.txt'), {force: true});
  return true;
}

function selectBundle(env = process.env) {
  if (typeof env.AMDL_NATIVE_BUNDLE !== 'string' || !env.AMDL_NATIVE_BUNDLE.trim()) throw new Error('native_bundle_selection_required');
  return path.resolve(ROOT, env.AMDL_NATIVE_BUNDLE.trim());
}

function installerOutput(root, version, id) {
  return path.join(root, '.artifacts', 'installers', version + '-' + id);
}

function bundleArchitecture(bundle) {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'bundle.json'), 'utf8'));
  const arch = normalizeNativeArch(manifest.architecture || 'amd64');
  const build = verifyBundleSources(bundle);
  if ((build.architecture || 'amd64') !== arch) throw new Error('native_bundle_provenance_invalid');
  return arch;
}

function main() {
  if (process.env.AMDL_PUBLIC_RELEASE === '1' && require('../native-runtime/release-policy.json').publicReleaseAllowed !== true) throw new Error('native_public_release_blocked');
  if (process.platform !== 'win32') throw new Error('native_windows_build_required');
  require('../scripts/npm-build-compat').prepare(ROOT, {checkOnly: true});
  const bundle = selectBundle();
  const nativeArch = bundleArchitecture(bundle);
  const electronArch = toNodeArch(nativeArch);
  const id = crypto.randomUUID();
  const stage = path.join(ROOT, 'electron/generated/native-' + id);
  const output = installerOutput(ROOT, VERSION, id);
  if (fs.existsSync(output)) throw new Error('native_output_must_be_new');
  const buildEnv = require('./native-build-environment').buildEnvironment(ROOT);
  // Electron 45's npm package downloads its runtime on demand. A fresh cloud
  // runner must prepare it explicitly, just like setup:native does locally.
  prepareElectron(ROOT, buildEnv, undefined, nativeArch);
  verifyPeMachine(path.join(ROOT, 'node_modules/electron/dist/electron.exe'), nativeArch);
  const selectedEnv = {...buildEnv, AMDL_NATIVE_ARCH: nativeArch};
  run(process.execPath, ['electron/build-native-backend.js'], selectedEnv);
  run(process.execPath, ['electron/build-native-service.js'], selectedEnv);
  run(process.execPath, ['electron/native-build-tools.js'], selectedEnv);
  prepare(stage, bundle);
  const temporary = path.join(ROOT, '.tmp-v2-native', 'builder-' + id);
  fs.mkdirSync(temporary, {recursive: true});
  // Builder 26.18 moved tool downloads to a new cache layout. Pass only the
  // artifacts our bootstrap has just hash-verified, not an ambient/system cache.
  const tools = path.join(ROOT, '.tmp-v2-native/builder-cache');
  const env = {...selectedEnv, AMDL_NATIVE_STAGE: stage, AMDL_NATIVE_OUTPUT: output, TEMP: temporary, TMP: temporary, TMPDIR: temporary, CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ELECTRON_BUILDER_RCEDIT_PATH: path.join(tools, 'winCodeSign/winCodeSign-2.6.0'),
    ELECTRON_BUILDER_NSIS_DIR: path.join(tools, 'nsis/nsis-3.0.4.1'),
    ELECTRON_BUILDER_NSIS_RESOURCES_DIR: path.join(tools, 'nsis/nsis-resources-3.4.1')};
  run(process.execPath, ['node_modules/electron-builder/cli.js', '--win', 'nsis', '--' + electronArch, '--config', 'electron-builder.native.cjs', '--publish', 'never'], env);
  const unpacked = nativeArch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked';
  const verification = require('./verify-native-package').verifyPackage(path.join(output, unpacked));
  const filename = 'AppleMusicDownloader-' + VERSION + '-Setup' + artifactSuffix(nativeArch) + '.exe';
  const installer = path.join(output, filename);
  const digest = hash(installer);
  fs.writeFileSync(installer + '.sha256', digest + '  ' + filename + '\n', {flag: 'wx'});
  const result = {...verification, architecture: nativeArch, installer, installerSHA256: digest, stage, output, privateDistributionOnly: process.env.AMDL_PUBLIC_RELEASE !== '1'};
  fs.writeFileSync(path.join(output, 'native-build-evidence.json'), JSON.stringify(result, null, 2) + '\n', {flag: 'wx'});
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = {main, selectBundle, installerOutput, prepareElectron, clearWrongElectronArchitecture, bundleArchitecture};
