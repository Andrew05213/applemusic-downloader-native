'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hash, verifyGuestSources } = require('../../electron/native-package');
const { verifyGuestExport } = require('../../electron/native-cloud-guest');
const { makeManifest } = require('../../electron/build-native-runtime');

const work = path.resolve('.artifacts/mac-trial');
const input = path.join(work, 'guest-export');
const tools = path.join(work, 'tools');
const resources = path.join(work, 'resources');
const runtime = path.join(resources, 'native-runtime');
const source = '62b53de797fed594f23a47695f9db5eba5be6941';

// The workflow verifies the entire original Actions ZIP against its pinned digest.
verifyGuestExport(input, source, hash(path.join(input, 'guest-export.json')));
for (const part of ['guest', 'notices', 'evidence']) {
  fs.cpSync(path.join(input, part), path.join(runtime, part), { recursive: true });
}
verifyGuestSources(runtime);
fs.cpSync(path.join(tools, 'qemu'), path.join(runtime, 'qemu'), { recursive: true });
fs.cpSync(path.join(tools, 'audio-tools'), path.join(resources, 'bin/audio-tools'), { recursive: true });
fs.cpSync(path.join(tools, 'notices'), path.join(resources, 'third-party-licenses/mac-tools'), { recursive: true });
fs.copyFileSync(path.join(tools, 'runtime-tools.json'), path.join(runtime, 'evidence/runtime-tools.json'));
const manifest = makeManifest(runtime, { isolated: false, hostPlatform: 'darwin' });
fs.writeFileSync(path.join(runtime, 'bundle.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
