'use strict';
// Native Windows installer lifecycle acceptance with synthetic data only.
// --prepare may download pinned Electron/NSIS tool archives; --run --offline
// refuses to start unless those local tools are already complete.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const ROOT = path.resolve(__dirname, '../..');
const {normalizeNativeArch, toNodeArch} = require('../../electron/native-arch');
const {peMachine, verifyPeMachine} = require('../../electron/native-pe');
const {buildEnvironment} = require('../../electron/native-build-environment');

const ELECTRON_VERSION = '45.0.0';
const VERSIONS = ['1.0.0', '1.1.0'];
const TOKEN = crypto.randomBytes(4).toString('hex');
const PACKAGE_NAME = 'amdl-synthetic-lifecycle-' + TOKEN;
const PRODUCT_NAME = 'AMDL Synthetic Lifecycle ' + TOKEN;
const EXECUTABLE_NAME = 'amdl-synthetic-' + TOKEN + '.exe';
const APP_ID = 'io.github.andrew05213.amdl.synthetic.' + TOKEN;
const APP_GUID = crypto.randomUUID();

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function argumentsFor(argv) {
  const options = {mode: 'run', arch: null, requireHost: null, offline: false, evidence: null, keep: false};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--prepare') options.mode = 'prepare';
    else if (arg === '--run') options.mode = 'run';
    else if (arg === '--offline') options.offline = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--arch' && index + 1 < argv.length) options.arch = normalizeNativeArch(argv[++index]);
    else if (arg === '--require-host' && index + 1 < argv.length) options.requireHost = normalizeNativeArch(argv[++index]);
    else if (arg === '--evidence' && index + 1 < argv.length) options.evidence = argv[++index];
    else throw new Error('synthetic_lifecycle_arguments_invalid');
  }
  if (!options.arch) options.arch = normalizeNativeArch(process.arch);
  return options;
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    ...options,
    env: options.env || process.env,
  });
  return result;
}

function checked(executable, args, options = {}) {
  const result = run(executable, args, options);
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').slice(-4000);
    throw new Error('synthetic_lifecycle_command_failed: ' + path.basename(executable) + (detail ? '\n' + detail : ''));
  }
  return result;
}

function toolPaths(arch) {
  const nodeArch = toNodeArch(arch);
  const buildTools = JSON.parse(fs.readFileSync(path.join(ROOT, 'native-runtime/build-tools.lock.json'), 'utf8'));
  return {
    electron: path.join(ROOT, 'node_modules/electron/dist/electron.exe'),
    sevenZip: path.join(ROOT, '.tmp-v2-native/build-tools', '7zip-' + buildTools.sevenZip.sha256, '7z.exe'),
    nsis: require('../../electron/native-nsis-tools').SPECS.map(spec => ({
      spec,
      archive: path.join(ROOT, '.tmp-v2-native/builder-cache/nsis', spec.name + '.7z'),
      directory: path.join(ROOT, '.tmp-v2-native/builder-cache/nsis', spec.name),
    })),
    nodeArch,
  };
}

function cachedBuilderSevenZip(arch) {
  const nodeArch = toNodeArch(arch);
  const root = path.join(ROOT, '.tmp-v2-native/builder-cache/7zip@1.0.0');
  if (!fs.existsSync(root)) return null;
  for (const name of fs.readdirSync(root).sort()) {
    if (!name.startsWith('7zip-win-' + nodeArch + '-')) continue;
    const candidate = path.join(root, name, 'bin', '7za.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function assertOfflineTools(arch) {
  const tools = toolPaths(arch);
  if (!fs.existsSync(tools.electron)) throw new Error('synthetic_offline_electron_missing');
  verifyPeMachine(tools.electron, arch);
  if (!fs.existsSync(tools.sevenZip)) throw new Error('synthetic_offline_7zip_missing');
  for (const item of tools.nsis) {
    if (!fs.existsSync(item.archive) || !fs.existsSync(item.directory)) throw new Error('synthetic_offline_nsis_missing:' + item.spec.name);
  }
  tools.builderSevenZip = cachedBuilderSevenZip(arch);
  if (!tools.builderSevenZip) throw new Error('synthetic_offline_builder_7zip_missing');
  return tools;
}

async function prepareTools(arch) {
  const env = buildEnvironment(ROOT);
  const {prepareElectron} = require('../../electron/dist-native');
  prepareElectron(ROOT, env, undefined, arch);
  const tools = toolPaths(arch);
  verifyPeMachine(tools.electron, arch);
  const sevenZip = require('../../electron/native-archive-tools').prepare(ROOT);
  const nsis = require('../../electron/native-nsis-tools').prepare(ROOT);
  const previousBuilderCache = process.env.ELECTRON_BUILDER_CACHE;
  process.env.ELECTRON_BUILDER_CACHE = env.ELECTRON_BUILDER_CACHE;
  let builderSevenZip;
  try { builderSevenZip = await require('app-builder-lib/out/toolsets/7zip.js').getPath7za(); }
  finally {
    if (previousBuilderCache === undefined) delete process.env.ELECTRON_BUILDER_CACHE;
    else process.env.ELECTRON_BUILDER_CACHE = previousBuilderCache;
  }
  if (!fs.existsSync(builderSevenZip) || builderSevenZip !== cachedBuilderSevenZip(arch)) throw new Error('synthetic_builder_7zip_cache_mismatch');
  return {
    prepared: true, architecture: arch, nodeArchitecture: toNodeArch(arch), electronVersion: ELECTRON_VERSION,
    electronSHA256: sha256(tools.electron), electronMachine: '0x' + peMachine(tools.electron).toString(16),
    sevenZip, builderSevenZip, nsis,
  };
}

function fixtureMain() {
  const html = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\"><body><div id=\"marker\">synthetic-electron-ok</div></body>";
  return `'use strict';
const {app, BrowserWindow, session} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
app.disableHardwareAcceleration();
const stateRoot = process.env.AMDL_SYNTHETIC_STATE;
if (stateRoot) {
  fs.mkdirSync(stateRoot, {recursive: true});
  app.setPath('userData', path.join(stateRoot, 'user-data'));
}
const marker = process.env.AMDL_SYNTHETIC_MARKER;
function fail(error) {
  try {
    if (marker) fs.writeFileSync(marker, JSON.stringify({ok: false, error: String(error && error.message || error)}) + '\\n');
  } catch {}
  app.exit(1);
}
app.whenReady().then(async () => {
  const expectedSetting = process.env.AMDL_SYNTHETIC_SETTING;
  if (!stateRoot || !/^[a-f0-9]{32}$/.test(expectedSetting || '')) throw new Error('synthetic_setting_fixture_invalid');
  const userData = app.getPath('userData');
  const settingFile = path.join(userData, 'upgrade-setting.txt');
  const version = app.getVersion();
  if (version === '1.0.0') {
    fs.mkdirSync(userData, {recursive: true});
    fs.writeFileSync(settingFile, expectedSetting, {flag: 'wx'});
  } else if (version === '1.1.0') {
    if (fs.readFileSync(settingFile, 'utf8') !== expectedSetting) throw new Error('synthetic_upgrade_setting_mismatch');
  } else throw new Error('synthetic_setting_version_unknown');
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({cancel: !String(details.url).startsWith('data:')}));
  const window = new BrowserWindow({show: false, width: 320, height: 180, webPreferences: {sandbox: true, contextIsolation: true, nodeIntegration: false}});
  const html = ${JSON.stringify(html)};
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const rendered = await window.webContents.executeJavaScript('document.getElementById("marker").textContent');
  if (rendered !== 'synthetic-electron-ok') throw new Error('synthetic_render_mismatch');
  const result = {ok: true, marker: rendered, version: app.getVersion(), arch: process.arch, electron: process.versions.electron, chrome: process.versions.chrome, executable: process.execPath};
  fs.writeFileSync(marker, JSON.stringify(result) + '\\n');
  window.destroy();
  app.quit();
}).catch(fail);
`;
}

function buildConfig(version, nodeArch, outputDirectory) {
  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    executableName: EXECUTABLE_NAME.replace(/\.exe$/i, ''),
    copyright: 'Synthetic fixture only',
    electronVersion: ELECTRON_VERSION,
    electronDist: path.join(ROOT, 'node_modules/electron/dist'),
    asar: true,
    npmRebuild: false,
    forceCodeSigning: false,
    publish: null,
    directories: {output: outputDirectory},
    files: ['main.js', 'package.json'],
    win: {target: [{target: 'nsis', arch: [nodeArch]}], signAndEditExecutable: false},
    nsis: {
      include: path.join(ROOT, 'electron/installer-native.nsh'),
      oneClick: true,
      perMachine: false,
      allowElevation: false,
      packElevateHelper: false,
      runAfterFinish: false,
      createDesktopShortcut: false,
      createStartMenuShortcut: false,
      deleteAppDataOnUninstall: false,
      guid: APP_GUID,
      artifactName: 'AMDL-Synthetic-' + version + '-' + nodeArch + '.exe',
    },
  };
}

function writeFixture(directory, version) {
  fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME, version, private: true, description: 'Synthetic offline Electron installer lifecycle fixture',
    author: 'AMDL CI', license: 'MIT', main: 'main.js',
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(directory, 'main.js'), fixtureMain());
}

function buildSyntheticApp(work, version, arch, tools, offline) {
  const nodeArch = toNodeArch(arch);
  const source = path.join(work, 'source-' + version);
  const output = path.join(work, 'build-' + version);
  fs.mkdirSync(output, {recursive: true});
  writeFixture(source, version);
  const configFile = path.join(work, 'builder-' + version + '.cjs');
  fs.writeFileSync(configFile, 'module.exports = ' + JSON.stringify(buildConfig(version, nodeArch, output), null, 2) + ';\n');
  const env = {
    ...buildEnvironment(ROOT), ...process.env,
    AMDL_SYNTHETIC_OFFLINE: offline ? '1' : '0',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ELECTRON_BUILDER_NSIS_DIR: path.join(ROOT, '.tmp-v2-native/builder-cache/nsis/nsis-3.0.4.1'),
    ELECTRON_BUILDER_NSIS_RESOURCES_DIR: path.join(ROOT, '.tmp-v2-native/builder-cache/nsis/nsis-resources-3.4.1'),
  };
  if (offline) Object.assign(env, {HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost'});
  checked(process.execPath, [
    path.join(ROOT, 'node_modules/electron-builder/cli.js'), '--win', 'nsis', '--' + nodeArch,
    '--config', configFile, '--publish', 'never',
  ], {cwd: source, env});
  const installers = fs.readdirSync(output).filter(name => name.endsWith('.exe') && !name.includes('__uninstaller'));
  if (installers.length !== 1) throw new Error('synthetic_installer_missing:' + version);
  const installer = path.join(output, installers[0]);
  const unpacked = fs.readdirSync(output).map(name => path.join(output, name)).find(file => fs.statSync(file).isDirectory() && file.endsWith('-unpacked'));
  if (!unpacked) throw new Error('synthetic_unpacked_missing:' + version);
  const application = path.join(unpacked, EXECUTABLE_NAME);
  verifyPeMachine(application, arch);
  return {installer, installerSHA256: sha256(installer), application, applicationSHA256: sha256(application), unpacked};
}

function auditInstaller(work, version, installer, arch, sevenZip) {
  const directory = path.join(work, 'audit-' + version);
  const outer = path.join(directory, 'outer');
  fs.mkdirSync(directory, {recursive: true});
  checked(sevenZip, ['t', installer]);
  checked(sevenZip, ['x', '-y', '-o' + outer, installer]);
  const {selectPayload} = require('../../electron/audit-native-installer');
  const selected = selectPayload(outer);
  if (selected.layout !== 'nested_7z' || !selected.archive) throw new Error('synthetic_audit_layout_invalid');
  const expectedInner = toNodeArch(arch) === 'arm64' ? 'app-arm64.7z' : 'app-64.7z';
  if (path.basename(selected.archive) !== expectedInner) throw new Error('synthetic_audit_payload_arch_invalid');
  checked(sevenZip, ['t', selected.archive]);
  const payload = path.join(directory, 'payload');
  checked(sevenZip, ['x', '-y', '-o' + payload, selected.archive]);
  const application = path.join(payload, EXECUTABLE_NAME);
  verifyPeMachine(application, arch);
  if (!fs.existsSync(path.join(payload, 'resources/app.asar'))) throw new Error('synthetic_audit_asar_missing');
  return {layout: selected.layout, archive: path.basename(selected.archive), payloadApplicationSHA256: sha256(application)};
}

function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error('synthetic_timeout:' + label);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}

function installDirectory(packageName) {
  return path.join(process.env.LOCALAPPDATA, 'Programs', packageName);
}

function runInstaller(installer, targetDirectory) {
  checked(installer, ['/S'], {timeout: 180000});
  waitFor(() => fs.existsSync(targetDirectory), 30000, 'install_directory');
}

function launchInstalled(executable, stateRoot, markerPath, version, arch, expectedSetting) {
  fs.rmSync(markerPath, {force: true});
  fs.mkdirSync(stateRoot, {recursive: true});
  const result = run(executable, ['--synthetic-smoke'], {
    cwd: stateRoot, timeout: 90000,
    env: {...process.env, AMDL_SYNTHETIC_MARKER: markerPath, AMDL_SYNTHETIC_STATE: stateRoot, AMDL_SYNTHETIC_SETTING: expectedSetting, ELECTRON_ENABLE_LOGGING: '0'},
  });
  if (result.error || result.status !== 0) throw new Error('synthetic_launch_failed:v' + version + ':' + (result.error?.message || result.status) + '\n' + String(result.stderr || result.stdout || '').slice(-4000));
  if (!fs.existsSync(markerPath)) throw new Error('synthetic_marker_missing:v' + version);
  const record = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  const expected = {ok: true, marker: 'synthetic-electron-ok', version, arch: toNodeArch(arch), electron: ELECTRON_VERSION};
  for (const [key, value] of Object.entries(expected)) if (record[key] !== value) throw new Error('synthetic_marker_mismatch:v' + version + ':' + key + ':' + record[key]);
  if (path.resolve(record.executable) !== path.resolve(executable)) throw new Error('synthetic_marker_executable_mismatch:v' + version);
  return record;
}

function findUninstaller(directory) {
  if (!fs.existsSync(directory)) return null;
  const names = fs.readdirSync(directory).filter(name => /^Uninstall .*\.exe$/i.test(name));
  return names.length === 1 ? path.join(directory, names[0]) : null;
}

function uninstall(directory) {
  const uninstaller = findUninstaller(directory);
  if (!uninstaller) throw new Error('synthetic_uninstaller_missing');
  checked(uninstaller, ['/S'], {timeout: 120000});
  waitFor(() => !fs.existsSync(directory), 30000, 'uninstall_directory');
}

async function runLifecycle(options) {
  if (process.platform !== 'win32') throw new Error('synthetic_lifecycle_windows_required');
  if (options.requireHost && process.arch !== toNodeArch(options.requireHost)) throw new Error('synthetic_host_arch_mismatch:' + process.arch + ':' + toNodeArch(options.requireHost));
  const arch = options.arch;
  const tools = assertOfflineTools(arch);
  if (fs.existsSync(path.join(process.env.LOCALAPPDATA, 'Programs', PACKAGE_NAME))) throw new Error('synthetic_residual_installation');
  const work = path.join(ROOT, '.tmp-v2-native', 'synthetic-lifecycle-' + TOKEN);
  fs.mkdirSync(work, {recursive: true});
  const evidence = {
    passed: false, offline: options.offline, architecture: arch, nodeArchitecture: toNodeArch(arch),
    host: {platform: process.platform, node: process.version, nodeArchitecture: process.arch},
    synthetic: {packageName: PACKAGE_NAME, productName: PRODUCT_NAME, executableName: EXECUTABLE_NAME, versions: VERSIONS},
    builds: [], audits: [], launches: [],
  };
  let installDir = installDirectory(PACKAGE_NAME);
  try {
    const builds = {};
    for (const version of VERSIONS) {
      builds[version] = buildSyntheticApp(work, version, arch, tools, options.offline);
      evidence.builds.push({version, installerSHA256: builds[version].installerSHA256, applicationSHA256: builds[version].applicationSHA256});
      evidence.audits.push({version, ...auditInstaller(work, version, builds[version].installer, arch, tools.sevenZip)});
    }
    runInstaller(builds[VERSIONS[0]].installer, installDir);
    const executable = path.join(installDir, EXECUTABLE_NAME);
    if (!fs.existsSync(executable)) throw new Error('synthetic_installed_executable_missing');
    verifyPeMachine(executable, arch);
    const sharedState = path.join(work, 'state');
    const expectedSetting = crypto.randomBytes(16).toString('hex');
    evidence.launches.push({stage: 'fresh-install', ...launchInstalled(executable, sharedState, path.join(work, 'marker-v1.json'), VERSIONS[0], arch, expectedSetting)});
    runInstaller(builds[VERSIONS[1]].installer, installDir);
    evidence.launches.push({stage: 'upgrade', ...launchInstalled(executable, sharedState, path.join(work, 'marker-v2.json'), VERSIONS[1], arch, expectedSetting)});
    evidence.upgradeSettingPreserved = true;
    uninstall(installDir);
    evidence.uninstall = {removed: !fs.existsSync(installDir)};
    if (!evidence.uninstall.removed) throw new Error('synthetic_uninstall_residual');
    evidence.passed = true;
    return {evidence, work};
  } catch (error) {
    try {
      if (fs.existsSync(installDir)) {
        const uninstaller = findUninstaller(installDir);
        if (uninstaller) { run(uninstaller, ['/S'], {timeout: 60000}); waitFor(() => !fs.existsSync(installDir), 10000, 'failure_cleanup'); }
      }
    } catch {}
    throw error;
  } finally {
    if (!options.keep) fs.rmSync(work, {recursive: true, force: true});
  }
}

function writeEvidence(file, value) {
  if (!file) return;
  const target = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, JSON.stringify(value, null, 2) + '\n');
}

async function main() {
  const options = argumentsFor(process.argv.slice(2));
  if (options.mode === 'prepare') {
    if (options.requireHost && process.arch !== toNodeArch(options.requireHost)) throw new Error('synthetic_host_arch_mismatch:' + process.arch + ':' + toNodeArch(options.requireHost));
    const result = await prepareTools(options.arch);
    writeEvidence(options.evidence, result);
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  const evidenceFile = options.evidence || '.artifacts/ci/synthetic-installer-evidence.json';
  try {
    const {evidence} = await runLifecycle(options);
    writeEvidence(evidenceFile, evidence);
    process.stdout.write(JSON.stringify(evidence) + '\n');
  } catch (error) {
    writeEvidence(evidenceFile, {
      passed: false, offline: options.offline, architecture: options.arch, nodeArchitecture: toNodeArch(options.arch),
      host: {platform: process.platform, node: process.version, nodeArchitecture: process.arch},
      error: String(error && error.message || error).slice(0, 4000),
    });
    throw error;
  }
}

if (require.main === module) main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
module.exports = {argumentsFor, toolPaths, assertOfflineTools, fixtureMain};
