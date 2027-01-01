'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const lock = require('../native-runtime/inputs.lock.json');
const agentLock = require('../native-runtime/guest-agent.lock.json');
const { normalizeNativeArch, qemuExecutable } = require('./native-arch');
const { verifyPeMachine } = require('./native-pe');

function digest(file, algorithm = 'sha256') {
  const hash = crypto.createHash(algorithm);
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
  } finally { fs.closeSync(descriptor); }
  return hash.digest('hex');
}

function verifyFile(file, algorithm, expected) {
  try { if (digest(file, algorithm) === expected) return; } catch { /* Fixed error only. */ }
  throw new Error('native_input_identity_mismatch');
}

function architectureSpec(arch) {
  const selected = normalizeNativeArch(arch);
  if (selected === 'arm64') {
    return {
      arch: selected, wrapper: lock.arm64.wrapper, qemu: lock.arm64.qemu,
      dockerfile: 'Dockerfile.arm64', init: 'init-arm64', assembly: 'build-guest-arm64.sh',
      rootfs: lock.arm64.rootfs, kernel: lock.arm64.kernel, busybox: lock.arm64.busybox,
    };
  }
  return {
    arch: 'amd64', wrapper: lock.wrapper, qemu: lock.qemu,
    dockerfile: 'Dockerfile', init: 'init', assembly: 'build-guest.sh',
  };
}

function makeManifest(root, options = {}) {
  const arch = normalizeNativeArch(options.arch || 'amd64');
  const profile = architectureSpec(arch);
  const qemu = 'qemu/' + qemuExecutable(arch);
  const files = {};
  function walk(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('native_bundle_incomplete');
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile() && stat.size > 0) files[path.relative(root, file).split(path.sep).join('/')] = { sha256: digest(file), size: stat.size };
      else throw new Error('native_bundle_incomplete');
    }
  }
  try { for (const name of ['guest', 'notices', 'qemu']) walk(path.join(root, name)); } catch { throw new Error('native_bundle_incomplete'); }
  const required = [qemu, 'qemu/share/bios-256k.bin', 'guest/vmlinuz', 'guest/initramfs.cpio.zst', 'guest/system.qcow2', 'guest/data.img'];
  if (arch === 'arm64') required.splice(1, 1, 'qemu/share');
  for (const name of required) {
    if (name === 'qemu/share') {
      if (!Object.keys(files).some(file => file.startsWith('qemu/share/'))) throw new Error('native_bundle_incomplete');
    } else if (!files[name]) throw new Error('native_bundle_incomplete');
  }
  return { schemaVersion: 1, architecture: arch, wrapperCommit: profile.wrapper.commit, isolated: options.isolated !== false, controlProtocol: 1,
    qemu, firmware: 'qemu/share', kernel: 'guest/vmlinuz', initramfs: 'guest/initramfs.cpio.zst', systemDisk: 'guest/system.qcow2', dataTemplate: 'guest/data.img',
    files: Object.fromEntries(Object.keys(files).sort().map((name) => [name, files[name]])) };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { shell: false, windowsHide: true, stdio: options.capture ? 'pipe' : 'inherit', encoding: 'utf8', ...options,
    env: require('./native-build-environment').buildEnvironment(path.resolve(__dirname, '..'), options.env || process.env) });
  if (result.error || result.status !== 0) throw new Error('native_build_step_failed');
  return (result.stdout || '').trim();
}

// Only this asset has a second transport. The upstream tag can move, so
// both routes must match the same immutable asset digest in inputs.lock.json.
const rootfsAsset = 'https://api.github.com/repos/SyngUp/wrapper/releases/assets/503057142';
const rootfsMirror = 'https://github.com/SyngUp/wrapper/releases/download/wrapper.arm64.latest/Wrapper.arm64.latest.zip';

function fetchInput(url, output) {
  const headers = url.startsWith('https://api.github.com/') ? ['--header', 'Accept: application/octet-stream'] : [];
  return spawnSync(process.platform === 'win32' ? 'curl.exe' : 'curl', [
    '--disable', '--silent', '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
    '--connect-timeout', '45', '--max-time', '900', '--speed-limit', '1024', '--speed-time', '90',
    '--write-out', '%{http_code}', ...headers, '--output', output, url,
  ], {shell: false, windowsHide: true, encoding: 'utf8', timeout: 920000,
    env: require('./native-build-environment').buildEnvironment()});
}

function cachedInput(cache, input, algorithm, options = {}) {
  const fetch = options.fetch || fetchInput;
  const sleep = options.sleep || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(input.cacheName) ||
      !['sha256', 'sha512'].includes(algorithm) || !/^[a-f0-9]+$/.test(input[algorithm]) ||
      input[algorithm].length !== (algorithm === 'sha512' ? 128 : 64)) throw Error('native_input_lock_invalid');
  const file = path.join(cache, input.cacheName);
  const existing = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!fs.lstatSync(cache).isDirectory() || (existing && !existing.isFile())) throw Error('native_input_cache_invalid');
  if (existing) {
    if (digest(file, algorithm) === input[algorithm]) return file;
    fs.unlinkSync(file);
  }
  const urls = input.url === rootfsAsset ? [input.url, rootfsMirror] : [input.url];
  const started = Date.now();
  for (let attempt = 0; attempt < 5; attempt++) {
    const url = urls[attempt % urls.length];
    const temporary = file + '.' + crypto.randomUUID() + '.partial';
    try {
      const result = fetch(url, temporary);
      const http = Number(result.stdout);
      if (!result.error && result.status === 0 && http === 200) {
        verifyFile(temporary, algorithm, input[algorithm]);
        fs.renameSync(temporary, file);
        return file;
      }
      // Do not print redirect URLs, response bodies or request headers.
      const transient = [5, 6, 7, 16, 18, 28, 52, 55, 56, 92].includes(result.status) ||
        result.error?.code === 'ETIMEDOUT' || [408, 429].includes(http) || (http >= 500 && http <= 599) ||
        (urls.length > 1 && http === 403);
      if (!transient || attempt === 4 || Date.now() - started >= 900000) {
        throw Error('native_input_download_failed_' + (Number.isInteger(http) && http > 0 ? 'http_' + http : 'curl_' + result.status));
      }
      console.warn('Retrying ' + input.cacheName + ' after attempt ' + (attempt + 1) +
        ' (curl ' + result.status + ', HTTP ' + (http || 0) + ')');
    } finally {
      fs.rmSync(temporary, {force: true});
    }
    sleep(3000 * 2 ** attempt);
  }
}

// Apply the same selection to fresh builds and previously exported runtimes.
function unusedQemuFlash(name) {
  return /^edk2-[^/]+\.fd$/i.test(name);
}

function copyQemu(extracted, output, arch = 'amd64') {
  const selected = normalizeNativeArch(arch);
  const executable = qemuExecutable(selected);
  const target = path.join(output, 'qemu');
  fs.mkdirSync(path.join(target, 'share'), { recursive: true });
  // The installer is never executed. Only runtime support, firmware and
  // notices enter the bundle; NSIS plugins and other CPU EXEs do not.
  function copyDLLs(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      if (name === '$PLUGINSDIR' || name === 'share') continue;
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('native_qemu_layout_invalid');
      if (stat.isDirectory()) copyDLLs(file);
      else if (/\.dll$/i.test(name) || (directory === extracted && name === executable)) {
        const destination = path.join(target, path.relative(extracted, file));
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(file, destination);
      }
    }
  }
  copyDLLs(extracted);
  const share = path.join(extracted, 'share');
  if (!fs.existsSync(share)) throw new Error('native_qemu_layout_invalid');
  function copyShare(source, prefix = '') {
    for (const name of fs.readdirSync(source).sort()) {
      if (unusedQemuFlash(name)) continue;
      const file = path.join(source, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('native_qemu_layout_invalid');
      const destination = path.join(target, 'share', prefix, name);
      if (stat.isDirectory()) {
        // The x64 SeaBIOS bundle uses only top-level ROMs. The Windows x64
        // distribution also ships unrelated desktop resources under share/.
        // Keep the ARM64 layout, including its nested firmware support files.
        if (selected === 'amd64') continue;
        fs.mkdirSync(destination, { recursive: true });
        copyShare(file, path.join(prefix, name));
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(file, destination);
      } else throw new Error('native_qemu_layout_invalid');
    }
  }
  copyShare(share);
  for (const name of ['COPYING', 'COPYING.LIB']) {
    const notice = path.join(extracted, name);
    if (!fs.lstatSync(notice).isFile()) throw new Error('native_qemu_layout_invalid');
    fs.copyFileSync(notice, path.join(output, 'notices', 'qemu-' + name));
  }
}

function verifyQemuPe(output, arch) {
  const root = path.join(output, 'qemu');
  function check(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) check(file);
      else if (/\.(?:exe|dll)$/i.test(name)) verifyPeMachine(file, arch);
    }
  }
  check(root);
  verifyPeMachine(path.join(root, qemuExecutable(arch)), arch);
}

function runtimeOutput(root, id) { return path.join(root, '.artifacts', 'runtime', id); }

function guestSourceInventory(root) {
  const sources = {};
  for (const directory of ['internal/nativeauth', 'internal/nativebatch', 'internal/guestagent', 'internal/processing', 'cmd/amdl-guest']) {
    for (const name of fs.readdirSync(path.join(root, 'apple-music-downloader', directory)).sort()) {
      if (!name.endsWith('.go') || name.endsWith('_test.go')) continue;
      const file = path.join(root, 'apple-music-downloader', directory, name);
      if (!fs.lstatSync(file).isFile()) throw new Error('native_guest_source_invalid');
      sources[directory + '/' + name] = digest(file);
    }
  }
  return sources;
}

function buildGuest(options = {}) {
  const root = options.repositoryRoot || path.resolve(__dirname, '..');
  const arch = normalizeNativeArch(options.arch || process.env.AMDL_NATIVE_ARCH || process.arch);
  const profile = architectureSpec(arch);
  const id = crypto.randomUUID();
  const output = path.resolve(root, options.output || runtimeOutput(root, id));
  const relative = path.relative(root, output);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || fs.existsSync(output)) throw new Error('native_output_must_be_new');
  const toolchain = require('./native-toolchain').ensureToolchain({repositoryRoot: root});
  const toolchainReference = 'amdl-native-toolchain-runtime:' + id;
  run('docker', ['tag', toolchain.imageID, toolchainReference]);
  const toolchainID = () => run('docker', ['image', 'inspect', toolchainReference, '--format', '{{.Id}}'], {capture: true});
  if (toolchainID() !== toolchain.imageID) throw new Error('native_toolchain_identity_mismatch');
  const cache = path.join(root, '.tmp-v2-native', 'cache');
  fs.mkdirSync(cache, {recursive: true});
  const context = path.join(root, '.tmp-v2-native', 'context-' + id);
  fs.mkdirSync(context);
  const commonFiles = ['inputs.lock.json', 'guest-agent.lock.json', 'lite-native.patch', 'lite-session.patch', 'lite-store-bridge.patch', 'native_login.h', 'native_service.h', 'native_store_bridge.h', 'check-wrapper-network.py'];
  const buildFiles = arch === 'arm64'
    ? [...commonFiles, 'Dockerfile.arm64', 'extract-arm64-rootfs.py', 'build-guest-arm64.sh', 'init-arm64']
    : [...commonFiles, 'Dockerfile', 'build-guest.sh', 'init'];
  for (const name of buildFiles) fs.copyFileSync(path.join(root, 'native-runtime', name), path.join(context, name));
  const source = cachedInput(cache, profile.wrapper, 'sha256');
  fs.copyFileSync(source, path.join(context, 'wrapper.tar.gz'));
  if (arch === 'arm64') {
    fs.copyFileSync(cachedInput(cache, profile.rootfs, 'sha256'), path.join(context, 'wrapper-arm64-rootfs.zip'));
    fs.copyFileSync(cachedInput(cache, profile.kernel, 'sha256'), path.join(context, 'kernel.deb'));
    fs.copyFileSync(cachedInput(cache, profile.busybox, 'sha256'), path.join(context, 'busybox.deb'));
  }
  const goVersion = run('go', ['version'], {capture: true});
  if (!goVersion.startsWith('go version ' + agentLock.goVersion + ' ')) throw new Error('native_go_identity_mismatch');
  const agentBinary = path.join(context, 'amdl-guest');
  run('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', agentBinary, './cmd/amdl-guest'],
    {cwd: path.join(root, 'apple-music-downloader'), env: {...process.env, GOOS: 'linux', GOARCH: arch, CGO_ENABLED: '0'}});
  const agentSources = guestSourceInventory(root);
  fs.writeFileSync(path.join(context, 'guest-agent-source.json'), JSON.stringify({goarch: arch, goVersion, binarySHA256: digest(agentBinary), sources: agentSources}, null, 2) + '\n');
  const image = 'amdl-v2-guest-' + arch + ':' + id;
  const dockerArgs = ['build', '--platform=' + toolchain.platform, '--pull=false', '--network=none', '--progress=plain', '--target', 'runtime-export', '--build-arg', 'TOOLCHAIN_IMAGE=' + toolchainReference,
    '--build-arg', 'GUEST_REPRO_RUN=' + id, '--tag', image];
  if (arch === 'arm64') dockerArgs.push('--file', path.join(context, 'Dockerfile.arm64'));
  dockerArgs.push(context);
  run('docker', dockerArgs, {cwd: root});
  if (toolchainID() !== toolchain.imageID) throw new Error('native_toolchain_identity_mismatch');
  fs.mkdirSync(output, {recursive: true});
  const container = 'amdl-v2-export-' + id;
  run('docker', ['create', '--platform=' + toolchain.platform, '--name', container, image, '/never-executed']);
  try {
    for (const directory of ['guest', 'notices', 'evidence']) run('docker', ['cp', container + ':/' + directory, path.join(output, directory)]);
  } finally { run('docker', ['rm', container]); }
  fs.writeFileSync(path.join(output, 'evidence', 'toolchain-build.json'), JSON.stringify(toolchain, null, 2) + '\n');
  const evidence = {schemaVersion: 1, architecture: arch, publicReleaseAllowed: false, sourceDateEpoch: lock.sourceDateEpoch,
    toolchainID: toolchain.imageID, toolchainDefinitionSHA256: toolchain.definitionSHA256,
    toolchainEvidenceSHA256: digest(path.join(output, 'evidence', 'toolchain-build.json')),
    wrapperCommit: profile.wrapper.commit, sourceSHA256: profile.wrapper.sha256,
    qemuInstallerSHA512: profile.qemu.sha512, patchSHA256: digest(path.join(context, 'lite-native.patch')),
    recipeSHA256: digest(path.join(context, profile.dockerfile)), initSHA256: digest(path.join(context, profile.init)),
    extractionToolsLockSHA256: digest(path.join(root, 'native-runtime/build-tools.lock.json')),
    assemblySHA256: digest(path.join(context, profile.assembly)), inputsLockSHA256: digest(path.join(context, 'inputs.lock.json')),
    sessionPatchSHA256: digest(path.join(context, 'lite-session.patch')), nativeLoginSHA256: digest(path.join(context, 'native_login.h')),
    nativeServiceSHA256: digest(path.join(context, 'native_service.h')), guestAgentSHA256: digest(agentBinary), guestAgentSourceSHA256: digest(path.join(context, 'guest-agent-source.json')),
    storeBridgeSHA256: digest(path.join(context, 'native_store_bridge.h')), storeBridgePatchSHA256: digest(path.join(context, 'lite-store-bridge.patch')),
    networkCheckSHA256: digest(path.join(context, 'check-wrapper-network.py')), guestAssemblyRun: id};
  if (arch === 'arm64') Object.assign(evidence, {rootfsSHA256: profile.rootfs.sha256, kernelSHA256: profile.kernel.sha256,
    busyboxSHA256: profile.busybox.sha256, qemuVersion: profile.qemu.version,
    rootfsExtractorSHA256: digest(path.join(context, 'extract-arm64-rootfs.py'))});
  fs.writeFileSync(path.join(output, 'evidence', 'build.json'), JSON.stringify(evidence, null, 2) + '\n');
  return output;
}

// Convert only the freshly assembled, account-free system partition. The
// Windows stage uses the pinned x64 qemu-img build tool for either target;
// the resulting qcow2 is architecture-neutral.
function compressSystem(extracted, output, context) {
  const guest = path.join(output, 'guest');
  const image = path.join(extracted, 'qemu-img.exe');
  const raw = path.join(guest, 'system.raw');
  if (!fs.lstatSync(raw).isFile() || fs.existsSync(path.join(guest, 'system.qcow2'))) throw Error('native_system_input_invalid');
  run(image, ['convert', '-m', '1', '-f', 'raw', '-O', 'qcow2', '-c', '-o', 'compression_type=zstd', 'system.raw', 'system.qcow2'], {cwd: guest});
  run(image, ['check', '-q', '-f', 'qcow2', 'system.qcow2'], {cwd: guest});
  run(image, ['compare', '-q', '-f', 'raw', '-F', 'qcow2', 'system.raw', 'system.qcow2'], {cwd: guest});
  fs.renameSync(raw, path.join(context, 'system.raw'));
}

function extractQemu(archive, destination, sevenZip, root, arch) {
  if (arch === 'arm64') {
    run(sevenZip, ['x', '-y', '-o' + path.relative(root, destination), path.relative(root, archive)], {cwd: root});
  } else {
    run(sevenZip, ['x', '-y', '-o' + path.relative(root, destination), path.relative(root, archive), 'qemu-system-x86_64.exe', 'qemu-img.exe', '*.dll', 'share/*', 'COPYING', 'COPYING.LIB'], {cwd: root});
  }
}

function buildNativeRuntime(options = {}) {
  if (process.platform !== 'win32') throw new Error('native_windows_build_host_required');
  const root = options.repositoryRoot || path.resolve(__dirname, '..');
  const arch = normalizeNativeArch(options.arch || process.env.AMDL_NATIVE_ARCH || process.arch);
  const profile = architectureSpec(arch);
  const output = path.resolve(root, options.output || runtimeOutput(root, crypto.randomUUID()));
  const relative = path.relative(root, output);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || fs.existsSync(output)) throw new Error('native_output_must_be_new');
  if (options.guestInput) {
    const input = path.resolve(options.guestInput);
    require('./native-cloud-guest').verifyGuestExport(input, options.commit, options.receiptSHA256, root);
    fs.mkdirSync(output, {recursive: true});
    for (const name of ['guest', 'notices', 'evidence']) require('./native-package').copyTree(path.join(input, name), path.join(output, name));
  } else buildGuest({...options, arch, output});
  const context = path.join(root, '.tmp-v2-native', 'qemu-' + crypto.randomUUID());
  fs.mkdirSync(context, {recursive: true});
  const cache = path.join(root, '.tmp-v2-native', 'cache');
  fs.mkdirSync(cache, {recursive: true});
  const sevenZip = options.sevenZip || require('./native-archive-tools').prepare(root);
  const extracted = path.join(context, 'qemu-extracted');
  const targetQemu = cachedInput(cache, profile.qemu, 'sha512');
  extractQemu(targetQemu, extracted, sevenZip, root, arch);
  let hostTools = extracted;
  if (arch === 'arm64') {
    hostTools = path.join(context, 'host-tools');
    const hostQemu = cachedInput(cache, lock.qemu, 'sha512');
    run(sevenZip, ['x', '-y', '-o' + path.relative(root, hostTools), path.relative(root, hostQemu), 'qemu-img.exe', '*.dll'], {cwd: root});
  }
  compressSystem(hostTools, output, context);
  copyQemu(extracted, output, arch);
  verifyQemuPe(output, arch);
  const qemuVersion = arch === 'arm64' ? profile.qemu.version : run(path.join(output, 'qemu', qemuExecutable(arch)), ['--version'], {capture: true});
  if (arch === 'amd64' && !qemuVersion.includes('version ' + profile.qemu.version)) throw new Error('native_qemu_version_mismatch');
  fs.writeFileSync(path.join(output, 'bundle.json'), JSON.stringify(makeManifest(output, {isolated: options.isolated, arch}), null, 2) + '\n');
  const file = path.join(output, 'evidence/build.json');
  const build = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({...build, qemuVersion, manifestSHA256: digest(path.join(output, 'bundle.json'))}, null, 2) + '\n');
  require('./native-package').verifyBundleSources(output, root);
  return output;
}

module.exports = { cachedInput, buildNativeRuntime, buildGuest, copyQemu, unusedQemuFlash, verifyFile, makeManifest, runtimeOutput, guestSourceInventory, architectureSpec };

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const allow = args.includes('--allow-network');
    let arch;
    let selected = [];
    for (let index = 0; index < args.length; index++) {
      if (args[index] === '--allow-network') continue;
      if (args[index] === '--arch' && index + 1 < args.length && arch === undefined) { arch = args[++index]; continue; }
      selected.push(args[index]);
    }
    if (selected.length !== 0 && (selected.length !== 2 || selected[0] !== '--out') || args.filter(value => value === '--allow-network').length > 1) throw new Error('native_build_arguments_invalid');
    process.stdout.write(buildNativeRuntime({output: selected[1], isolated: !allow, arch}) + '\n');
  } catch (error) { process.stderr.write((/^native_[a-z_]+$/.test(error.message) ? error.message : 'native_runtime_build_failed') + '\n'); process.exitCode = 1; }
}
