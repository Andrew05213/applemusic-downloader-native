'use strict';
// Manual cross-architecture guest smoke. On an x64 build host, pass an x64
// qemu-system-aarch64.exe; on Windows 11 ARM64, pass the bundled ARM64 QEMU.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {performance} = require('node:perf_hooks');
const bootBudgetMs = 60000;
const markers = ['init_start', 'machine=aarch64', 'modules_ready', 'network_ready', 'state_mounted', 'lite_offline_ready', 'service_start'];

function ready(serial, response, elapsedMs) {
  if (elapsedMs >= bootBudgetMs || response?.code !== 200 || response.json?.code !== 0 ||
      response.json?.data?.controlProtocol !== 1 || response.json.data.sessionState !== 'needs_login') return false;
  let next = 0;
  for (const line of serial.split(/\r?\n/)) {
    if (line === '[amdl-guest] lite_smoke_failed' || line === '[amdl-guest] service_exited') return false;
    if (line === '[amdl-guest] ' + markers[next]) next++;
  }
  return next === markers.length;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}

function status(port, token, remainingMs) {
  return new Promise((resolve) => {
    const request = http.get({host: '127.0.0.1', port, path: '/status', headers: {Authorization: 'Bearer ' + token}, signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(1500, remainingMs))))}, (response) => {
      const parts = [];
      response.on('error', () => resolve(null));
      response.on('data', chunk => parts.push(chunk));
      response.on('end', () => {
        let json;
        try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch {}
        resolve({code: response.statusCode, json});
      });
    });
    request.on('error', () => resolve(null));
  });
}

function argumentsFor(argv) {
  const args = [...argv];
  let qemu = process.env.AMDL_ARM64_QEMU;
  let keep = false;
  const qemuIndex = args.indexOf('--qemu');
  if (qemuIndex >= 0) { qemu = args[qemuIndex + 1]; args.splice(qemuIndex, 2); }
  const keepIndex = args.indexOf('--keep');
  if (keepIndex >= 0) { keep = true; args.splice(keepIndex, 1); }
  if (args.length !== 1 || !qemu) throw new Error('usage: native-arm64-guest-smoke.cjs BUNDLE --qemu QEMU_SYSTEM_AARCH64 [--keep]');
  return {bundle: path.resolve(args[0]), qemu: path.resolve(qemu), keep};
}

async function main() {
  const {bundle, qemu, keep} = argumentsFor(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'bundle.json'), 'utf8'));
  if (manifest.architecture !== 'arm64') throw new Error('expected an arm64 bundle');
  if (!fs.existsSync(qemu)) throw new Error('qemu-system-aarch64 is missing: ' + qemu);
  const state = path.join(bundle, '..', '..', '..', '.tmp-v2-native', 'arm64-smoke-' + crypto.randomUUID());
  fs.mkdirSync(state, {recursive: true});
  for (const [source, target] of [
    ['guest/vmlinuz', 'kernel'], ['guest/initramfs.cpio.zst', 'initramfs'],
    ['guest/system.qcow2', 'system.qcow2'], ['guest/data.img', 'data.img'],
  ]) fs.copyFileSync(path.join(bundle, source), path.join(state, target));
  const qemuDir = path.dirname(qemu);
  const qemuData = fs.existsSync(path.join(qemuDir, 'share')) ? path.join(qemuDir, 'share') : qemuDir;
  fs.symlinkSync(qemuData, path.join(state, 'share'), process.platform === 'win32' ? 'junction' : 'dir');
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(state, 'control.secret'), token, {mode: 0o600});
  const port = await freePort();
  const args = [
    '-L', 'share', '-machine', 'virt', '-accel', 'tcg,tb-size=64', '-cpu', 'max', '-m', '512', '-smp', '2',
    '-kernel', 'kernel', '-initrd', 'initramfs', '-append', 'console=ttyAMA0 quiet net.ifnames=0',
    '-display', 'none', '-serial', 'stdio', '-monitor', 'none', '-no-reboot',
    '-netdev', 'user,id=guestnet,hostfwd=tcp:127.0.0.1:' + port + '-:12340,restrict=on',
    '-device', 'virtio-net-device,netdev=guestnet',
    '-drive', 'file=data.img,format=raw,if=none,id=userdata',
    '-device', 'virtio-blk-device,drive=userdata,serial=amdl-data',
    '-drive', 'file=system.qcow2,format=qcow2,if=none,id=systemdisk,readonly=on',
    '-device', 'virtio-blk-device,drive=systemdisk,serial=amdl-system',
    '-fw_cfg', 'name=opt/amdl/control,file=control.secret',
    '-fw_cfg', 'name=opt/amdl/smoke-lite,string=1',
  ];
  const child = spawn(qemu, args, {cwd: state, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
  let serial = '';
  child.stdout.on('data', chunk => { serial += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { serial += chunk.toString('utf8'); });
  let exited;
  child.once('exit', (code, signal) => { exited = {code, signal}; });
  const started = performance.now();
  let passed = false;
  try {
    while (performance.now() - started < bootBudgetMs) {
      if (exited) throw new Error('QEMU exited early: ' + JSON.stringify(exited) + '\n' + serial.replaceAll(token, '[redacted]').slice(-8000));
      const response = await status(port, token, bootBudgetMs - (performance.now() - started));
      const elapsed = performance.now() - started;
      if (!exited && ready(serial, response, elapsed)) {
        console.log(JSON.stringify({passed: true, seconds: Math.round(elapsed / 100) / 10, markers, response: response.json, qemu}, null, 2));
        passed = true;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(500, bootBudgetMs - elapsed)));
    }
    throw new Error('guest readiness timed out\n' + serial.replaceAll(token, '[redacted]').slice(-8000));
  } finally {
    if (!exited) child.kill();
    await new Promise(resolve => { if (exited) resolve(); else { child.once('exit', resolve); setTimeout(resolve, 3000); } });
    if (passed && !keep) {
      try { fs.unlinkSync(path.join(state, 'share')); } catch {}
      fs.rmSync(state, {recursive: true, force: true});
    } else {
      process.stderr.write('state kept at ' + state + '\n');
    }
  }
}

if (require.main === module) main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
module.exports = {argumentsFor, ready};
