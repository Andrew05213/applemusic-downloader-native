'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { makeManifest } = require('../../electron/build-native-runtime');

const work = path.resolve('.artifacts/mac-trial');
const input = path.join(work, 'arm-guest');
const tools = path.join(work, 'tools');
const resources = path.join(work, 'resources');
const runtime = path.join(resources, 'native-runtime');
// The preceding Linux job verifies the upstream source export. The Mac job
// verifies the same-run ARM64 archive SHA-256 before unpacking it here.
fs.accessSync(path.join(input, 'evidence/arm-guest.json'));
for (const part of ['guest', 'notices', 'evidence']) {
  fs.cpSync(path.join(input, part), path.join(runtime, part), { recursive: true });
}
fs.cpSync(path.join(tools, 'qemu'), path.join(runtime, 'qemu'), { recursive: true });
fs.cpSync(path.join(tools, 'audio-tools'), path.join(resources, 'bin/audio-tools'), { recursive: true });
fs.cpSync(path.join(tools, 'notices'), path.join(resources, 'third-party-licenses/mac-tools'), { recursive: true });
fs.copyFileSync(path.join(tools, 'runtime-tools.json'), path.join(runtime, 'evidence/runtime-tools.json'));
const manifest = makeManifest(runtime, { isolated: false, hostPlatform: 'darwin', guestArch: 'arm64' });
fs.writeFileSync(path.join(runtime, 'bundle.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
