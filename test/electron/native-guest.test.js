'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { copyQemu, verifyFile, makeManifest } = require('../../electron/build-native-runtime');
const { compareBundles } = require('../native/native-guest-repro.cjs');
const { ready } = require('../native/native-arm64-guest-smoke.cjs');

const root = path.resolve(__dirname, '../..');

test('ARM64 smoke requires ordered Lite and agent readiness before the TCG deadline', () => {
  const markers = ['init_start', 'machine=aarch64', 'modules_ready', 'network_ready', 'state_mounted', 'lite_offline_ready', 'service_start'];
  const serial = markers.map(m => '[amdl-guest] ' + m + '\r\n').join('');
  const agent = {code: 200, json: {code: 0, data: {controlProtocol: 1, sessionState: 'needs_login'}}};
  assert.equal(ready(serial, agent, 59999), true);
  assert.equal(ready(serial, agent, 60000), false);
  assert.equal(ready(serial, null, 10), false);
  assert.equal(ready(serial.replace('lite_offline_ready', 'lite_smoke_failed'), agent, 10), false);
  assert.equal(ready(serial.replace('lite_offline_ready', 'lite_offline_ready_extra'), agent, 10), false);
  assert.equal(ready(serial.replace('[amdl-guest] lite_offline_ready\r\n', ''), agent, 10), false);
  assert.equal(ready(serial.split('\r\n').reverse().join('\n'), agent, 10), false);
  assert.equal(ready(serial + '[amdl-guest] service_exited\n', agent, 10), false);
});

test('ARM64 inputs use an exact release asset, content-addressed snapshots and the builder platform', () => {
  const {arm64} = require('../../native-runtime/inputs.lock.json');
  assert.equal(arm64.rootfs.url, 'https://api.github.com/repos/SyngUp/wrapper/releases/assets/503057142');
  for (const input of [arm64.busybox, arm64.kernel]) assert.match(input.url, /^https:\/\/snapshot\.debian\.org\/file\/[0-9a-f]{40}$/);
  const builder = fs.readFileSync(path.join(root, 'electron/build-native-runtime.js'), 'utf8');
  for (const verb of ['build', 'create']) assert.ok(builder.includes("['" + verb + "', '--platform=' + toolchain.platform"));
});

test('native BIOS bundle omits UEFI flash images but keeps boot ROMs and notices', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-firmware-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const extracted = path.join(temp, 'input'), output = path.join(temp, 'output');
  fs.mkdirSync(path.join(extracted, 'share'), { recursive: true });
  fs.mkdirSync(path.join(output, 'notices'), { recursive: true });
  const keep = ['bios-256k.bin', 'edk2-licenses.txt', 'efi-e1000.rom', 'linuxboot_dma.bin'];
  for (const name of [...keep, 'edk2-arm-vars.fd', 'edk2-x86_64-code.fd']) {
    fs.writeFileSync(path.join(extracted, 'share', name), name);
  }
  for (const name of ['COPYING', 'COPYING.LIB', 'qemu-system-x86_64.exe']) {
    fs.writeFileSync(path.join(extracted, name), name);
  }
  fs.mkdirSync(path.join(extracted, 'share', 'locale'));
  fs.writeFileSync(path.join(extracted, 'share', 'locale', 'empty'), '');
  copyQemu(extracted, output);
  assert.deepEqual(fs.readdirSync(path.join(output, 'qemu', 'share')).sort(), keep);
  assert.deepEqual(fs.readdirSync(path.join(output, 'notices')).sort(), ['qemu-COPYING', 'qemu-COPYING.LIB']);
});

test('ARM64 QEMU retains nested support files independently of the x64 BIOS selection', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-arm-firmware-'));
  t.after(() => fs.rmSync(temp, {recursive:true, force:true}));
  const extracted = path.join(temp, 'input'), output = path.join(temp, 'output');
  fs.mkdirSync(path.join(extracted, 'share/keymaps'), {recursive:true});
  fs.mkdirSync(path.join(output, 'notices'), {recursive:true});
  for (const file of ['COPYING', 'COPYING.LIB', 'qemu-system-aarch64.exe', 'share/keymaps/en-us']) {
    fs.writeFileSync(path.join(extracted, file), file);
  }
  copyQemu(extracted, output, 'arm64');
  assert.equal(fs.readFileSync(path.join(output, 'qemu/share/keymaps/en-us'), 'utf8'), 'share/keymaps/en-us');
});

test('native guest inputs pin sources, package snapshot and QEMU publisher digest', () => {
  const lock = require('../../native-runtime/inputs.lock.json');
  assert.equal(lock.wrapper.repository, 'https://github.com/Andrew05213/wrapper');
  assert.equal(lock.wrapper.branch, 'work');
  assert.equal(lock.wrapper.commit, 'ce4f10cbd1f9c926b8dd9b8a1719be1c8e182a88');
  assert.equal(lock.wrapper.sha256, '8fabf98b701557928ede2cfb11fed21487034e00c0a367e9599b5abf64f8db39');
  assert.equal(lock.wrapper.caBundleSHA256, '427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285');
  assert.equal(lock.wrapper.url, 'https://codeload.github.com/Andrew05213/wrapper/tar.gz/'+lock.wrapper.commit);
  assert.equal(lock.wrapper.cacheName, 'wrapper-andrew05213-'+lock.wrapper.commit.slice(0,8)+'.tar.gz');
  assert.match(fs.readFileSync(path.join(root,'native-runtime/Dockerfile'),'utf8'),new RegExp(lock.wrapper.sha256+'  wrapper\\.tar\\.gz'));
  const runtimeSource=fs.readFileSync(path.join(root,'apple-music-downloader/internal/nativeruntime/bundle.go'),'utf8');
  const x64Source=fs.readFileSync(path.join(root,'apple-music-downloader/internal/nativeruntime/runtime_arch_default.go'),'utf8');
  assert.equal(runtimeSource.match(/wrapperCommitAMD64 = "([a-f0-9]{40})"/)[1],lock.wrapper.commit);
  assert.match(x64Source,/WrapperCommit = wrapperCommitAMD64/);
  assert.equal(lock.arm64.wrapper.branch,'windows-arm64');assert.equal(runtimeSource.match(/wrapperCommitARM64 = "([a-f0-9]{40})"/)[1],lock.arm64.wrapper.commit);
  assert.equal(lock.qemu.sha512, '5bcf9eed634e8575a37b74f445af41a2fe4106da512d0c30c368301d4c105037fdfab40a5287367a28a957624cddebbc8c07e16c88ab6634f554cdf3d16bf543');
  assert.equal(lock.toolchain.definition, 'native-runtime/toolchain/inputs.lock.json');
  assert.match(require('../../electron/native-toolchain').definition().definitionSHA256, /^[a-f0-9]{64}$/);
  assert.equal(lock.debianSnapshot, '20260728T000000Z');
  assert.equal(lock.packages['linux-image-6.1.0-51-amd64'], '6.1.177-1');
});

test('native input hashing refuses mutations without exposing a raw path', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-native-input-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'SENTINEL_PRIVATE_PATH');
  fs.writeFileSync(file, 'fixture');
  const hash = crypto.createHash('sha256').update('fixture').digest('hex');
  verifyFile(file, 'sha256', hash);
  fs.writeFileSync(file, 'changed');
  assert.throws(() => verifyFile(file, 'sha256', hash), /^Error: native_input_identity_mismatch$/);
});

test('native guest manifest is deterministic, isolated and contains only immutable bundle trees', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-native-manifest-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of ['qemu/qemu-system-x86_64.exe', 'qemu/share/bios-256k.bin', 'guest/vmlinuz', 'guest/initramfs.cpio.zst', 'guest/system.qcow2', 'guest/data.img', 'notices/wrapper-LICENSE']) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), name);
  }
  fs.writeFileSync(path.join(directory, 'build-evidence.json'), 'not a runtime input');
  const a = makeManifest(directory);
  assert.deepEqual(a, makeManifest(directory));
  assert.equal(a.isolated, true);
  assert.equal(a.controlProtocol,1);
  assert.equal(a.systemDisk,'guest/system.qcow2');
  assert.equal(a.initramfs,'guest/initramfs.cpio.zst');
  assert.equal(makeManifest(directory,{isolated:false}).isolated,false);
  assert.equal(a.qemu, 'qemu/qemu-system-x86_64.exe');
  assert.equal(a.files['build-evidence.json'], undefined);
  assert.deepEqual(Object.keys(a.files), Object.keys(a.files).toSorted());
  fs.unlinkSync(path.join(directory, 'guest/system.qcow2'));
  assert.throws(() => makeManifest(directory), /^Error: native_bundle_incomplete$/);
});

test('native ARM64 manifest binds the windows-arm64 Wrapper pin and AArch64 QEMU', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-native-arm64-manifest-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of ['qemu/qemu-system-aarch64.exe', 'qemu/share/keymaps/en-us', 'guest/vmlinuz', 'guest/initramfs.cpio.zst', 'guest/system.qcow2', 'guest/data.img', 'notices/wrapper-LICENSE']) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), name);
  }
  const lock = require('../../native-runtime/inputs.lock.json');
  const manifest = makeManifest(directory, { arch: 'arm64', isolated: false });
  assert.equal(manifest.architecture, 'arm64');
  assert.equal(manifest.wrapperCommit, lock.arm64.wrapper.commit);
  assert.equal(manifest.qemu, 'qemu/qemu-system-aarch64.exe');
  assert.equal(manifest.isolated, false);
  assert.equal(manifest.files['qemu/share/keymaps/en-us'].size, 'qemu/share/keymaps/en-us'.length);
  fs.unlinkSync(path.join(directory, 'qemu/qemu-system-aarch64.exe'));
  fs.writeFileSync(path.join(directory, 'qemu/qemu-system-x86_64.exe'), 'wrong architecture');
  assert.throws(() => makeManifest(directory, { arch: 'arm64' }), /^Error: native_bundle_incomplete$/);
});

test('ARM64 guest recipe compiles the pinned Wrapper branch and uses virt MMIO modules', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'native-runtime/Dockerfile.arm64'), 'utf8');
  const init = fs.readFileSync(path.join(root, 'native-runtime/init-arm64'), 'utf8');
  const assembly = fs.readFileSync(path.join(root, 'native-runtime/build-guest-arm64.sh'), 'utf8');
  const lock = require('../../native-runtime/inputs.lock.json');
  assert.ok(dockerfile.includes(lock.arm64.wrapper.sha256 + '  wrapper.tar.gz'));
  assert.ok(dockerfile.includes(lock.arm64.rootfs.sha256 + '  wrapper-arm64-rootfs.zip'));
  assert.match(dockerfile, /-DLITE_ANDROID_ARCH=aarch64/);
  assert.match(dockerfile, /-DLITE_ROOTFS=\/native-build\/arm64-rootfs/);
  assert.match(init, /test "\$machine" = aarch64 \|\| fail machine_mismatch/);
  assert.match(init, /virtio_mmio virtio_blk virtio_net crc32c_generic ext4 qemu_fw_cfg/);
  assert.match(init, /mount -t ext4 -o ro,noload "\$system" \/system \|\| fail/);
  assert.match(assembly, /test -f "\$kernel_root\/boot\/vmlinuz-\$release"/);
  assert.match(assembly, /CONFIG_RD_ZSTD=y/);
});

test('native guest recipe preserves strict TLS, source pins and a fail-closed data mount', () => {
  const patch = fs.readFileSync(path.join(root, 'native-runtime/lite-native.patch'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(root, 'native-runtime/Dockerfile'), 'utf8');
  const init = fs.readFileSync(path.join(root, 'native-runtime/init'), 'utf8');
  assert.match(patch, /CURLOPT_CAINFO/);
  assert.match(patch, /get_ca_bundle\(\)/);
  assert.match(patch, /strcmp\(str, get_ca_bundle\(\)\)/);
  assert.match(patch, /-.*DobbyHook.*curl_easy_setopt/);
  assert.doesNotMatch(patch.split('\n').filter((line) => line.startsWith('+')).join('\n'), /SSL_VERIFYPEER, 0|SSL_VERIFYHOST, 0|g_ssl_verify_disabled = true/);
  assert.match(dockerfile, /CMAKE_BUILD_TYPE=Release/);
  assert.match(dockerfile, /FETCHCONTENT_FULLY_DISCONNECTED=ON/);
  assert.match(fs.readFileSync(path.join(root,'native-runtime/toolchain/Dockerfile'),'utf8'), /snapshot\.debian\.org/);
  assert.match(init, /amdl-system:1/);
  assert.match(init, /amdl-data:0/);
  assert.match(init, /mount -t ext4 -o ro,noload "\$system" \/system \|\| fail/);
  assert.match(init, /mount -t ext4 -o rw "\$data" \/data \|\| fail/);
  assert.match(init, /crc32c_generic ext4/);
  const assembly = fs.readFileSync(path.join(root, 'native-runtime/build-guest.sh'), 'utf8');
  assert.match(assembly, /\$source\/rootfs\/system\/etc\/security\/cacert\.pem/);
  assert.doesNotMatch(assembly, /install .*\/etc\/ssl\/certs\/ca-certificates\.crt/);
  assert(assembly.includes("printf 'nameserver 10.0.2.3"));
  assert.doesNotMatch(patch.split('\n').filter(line=>line.startsWith('+')).join('\n'), /resolvers\[|223\.5\.5\.5|8\.8\.8\.8/);
  const ca=require('../../native-runtime/inputs.lock.json').wrapper.caBundleSHA256;
  assert(dockerfile.includes(ca+'  rootfs/system/etc/security/cacert.pem'));
  assert(dockerfile.includes('python3 /native-build/check-wrapper-network.py'));
  assert.match(assembly, /crc32c_generic ext4/);
  assert.match(dockerfile, /ARG GUEST_REPRO_RUN/);
  assert.match(init, /amdl-guest --base-dir \/data --capability-file \/run\/control\.secret/);
  assert.match(init, /qemu_fw_cfg\/by_name\/opt\/amdl\/control\/raw/);
  assert.doesNotMatch(init, /--login|--debug|config\.yaml|cookie/i);
  const session=fs.readFileSync(path.join(root,'native-runtime/lite-session.patch'),'utf8');
  assert.doesNotMatch(session,/^diff --git .*playback\.cpp|^\+.*getKdContext\(/m);
  assert.match(fs.readFileSync(path.join(root,'native-runtime/native_login.h'),'utf8'),/set_auth_interaction_handler\(native_display_interaction\)/);
  assert.match(session,/g_native_service && \(g_host != "127\.0\.0\.1" \|\| g_cors_enabled\)/);
  const service=fs.readFileSync(path.join(root,'native-runtime/native_service.h'),'utf8');
  assert.match(service,/native_decrypt\(stream, adam, uri, req\.body, output\)/);
  assert.match(service,/native_decrypt_close\(req\.get_header_value\("X-AMDL-Stream"\)\)/);
  const adapter=fs.readFileSync(path.join(root,'apple-music-downloader/internal/guestclient/client.go'),'utf8');
  assert.doesNotMatch(adapter,/"\/key\?|aes\.NewCipher|crypto\/aes/);
});

test('guest export comparison refuses changed bytes or reused assembly evidence', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-native-repro-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bundles = ['a', 'b'].map((name) => path.join(directory, name));
  const evidence = { toolchainID: 'fixture', toolchainDefinitionSHA256:'definition',toolchainEvidenceSHA256:'toolchain',extractionToolsLockSHA256:'extraction',sourceDateEpoch: 1786320000, sourceSHA256: 'source', qemuInstallerSHA512: 'qemu',
    patchSHA256: 'patch', recipeSHA256: 'recipe', initSHA256: 'init', assemblySHA256: 'assembly', inputsLockSHA256: 'lock', sessionPatchSHA256:'session',nativeLoginSHA256:'login',nativeServiceSHA256:'service',guestAgentSHA256:'agent',guestAgentSourceSHA256:'source',
    storeBridgeSHA256:'store',storeBridgePatchSHA256:'store-patch',networkCheckSHA256:'network-check' };
  for (const bundle of bundles) {
    for (const name of ['qemu/qemu-system-x86_64.exe', 'qemu/share/bios-256k.bin', 'guest/vmlinuz', 'guest/initramfs.cpio.zst', 'guest/system.qcow2', 'guest/data.img', 'notices/wrapper-LICENSE']) {
      fs.mkdirSync(path.dirname(path.join(bundle, name)), { recursive: true });
      fs.writeFileSync(path.join(bundle, name), name);
    }
    fs.mkdirSync(path.join(bundle, 'evidence'));
    fs.writeFileSync(path.join(bundle, 'bundle.json'), JSON.stringify(makeManifest(bundle), null, 2) + '\n');
    fs.writeFileSync(path.join(bundle, 'evidence/build.json'), JSON.stringify({ ...evidence, guestAssemblyRun: crypto.randomUUID() }));
  }
  assert.equal(compareBundles(...bundles).passed, true);
  for(const field of ['storeBridgeSHA256','storeBridgePatchSHA256','networkCheckSHA256']){
    const files=bundles.map(bundle=>path.join(bundle,'evidence/build.json'));
    const before=files.map(file=>fs.readFileSync(file));const changed=JSON.parse(before[1]);changed[field]='changed';
    fs.writeFileSync(files[1],JSON.stringify(changed));assert.throws(()=>compareBundles(...bundles),field+' differs');
    for(let index=0;index<files.length;index++){const missing=JSON.parse(before[index]);delete missing[field];fs.writeFileSync(files[index],JSON.stringify(missing));}
    assert.throws(()=>compareBundles(...bundles),field+' omitted');
    for(let index=0;index<files.length;index++)fs.writeFileSync(files[index],before[index]);
  }
  const kernel = path.join(bundles[1], 'guest/vmlinuz');
  fs.writeFileSync(kernel, 'changed');
  assert.throws(() => compareBundles(...bundles));
  fs.writeFileSync(kernel, 'guest/vmlinuz');
  fs.copyFileSync(path.join(bundles[0], 'evidence/build.json'), path.join(bundles[1], 'evidence/build.json'));
  assert.throws(() => compareBundles(...bundles));
});
