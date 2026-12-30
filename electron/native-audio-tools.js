'use strict';
// Build-time only. Installed clients never fetch codecs or search PATH.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {normalizeNativeArch} = require('./native-arch');
const {verifyPeMachine} = require('./native-pe');
const root = path.resolve(__dirname, '..');

const VARIANTS = Object.freeze({
  amd64: {
    build: 'ffmpeg-9.0.2-essentials_build',
    archiveName: 'ffmpeg-9.0.2-essentials_build.7z',
    archiveHash: '4705843ccaaf54257c16ad90f3e952ece33c17df964ecf7bfdbb0f49c7171077',
    url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.7z',
    members: {
      'ffmpeg.exe': {path: 'bin/ffmpeg.exe', sha256: '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec'},
      'ffprobe.exe': {path: 'bin/ffprobe.exe', sha256: 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52'},
      'LICENSE': {path: 'LICENSE', sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'},
      'README.txt': {path: 'README.txt', sha256: '0342de6bb39dd421cbec2c00d89ad274b640d75ad3f2cab09ffd647ce2d8f949'},
    },
  },
  arm64: {
    build: 'ffmpeg-n9.1-7-gb19b76de55-winarm64-gpl-9.1',
    archiveName: 'ffmpeg-n9.1-7-gb19b76de55-winarm64-gpl-9.1.zip',
    archiveHash: 'aacf1a4bb73a3da118361d0a7e02dc9a3ebbd805b9218994b1a1cfad2579b73f',
    url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n9.1-7-gb19b76de55-winarm64-gpl-9.1.zip',
    members: {
      'ffmpeg.exe': {path: 'bin/ffmpeg.exe', sha256: 'f526f25627c5c38b0296d107b497d88adf35d03f0a0bc1d52c2468edd1b988b1'},
      'ffprobe.exe': {path: 'bin/ffprobe.exe', sha256: 'f8c4fd55d2a5b58a7e0e1b86d6ba3d7e02ca5dce7d564ad19e5b5f1acf534083'},
      'LICENSE.txt': {path: 'LICENSE.txt', sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'},
    },
  },
});

const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verifyVariant(directory, arch) {
  const variant = VARIANTS[arch];
  for (const [name, expected] of Object.entries(variant.members)) {
    const file = path.join(directory, name);
    let valid = false;
    try {
      valid = fs.lstatSync(file).isFile() && hash(file) === expected.sha256;
      if (valid && name.endsWith('.exe')) verifyPeMachine(file, arch);
    } catch { valid = false; }
    if (!valid) throw Error('bundled_audio_tool_invalid: ' + name);
  }
}

function detectArchitecture(directory) {
  for (const arch of Object.keys(VARIANTS)) {
    try { verifyVariant(directory, arch); return arch; } catch { /* Try the other pinned set. */ }
  }
  throw Error('bundled_audio_tool_invalid: ffmpeg.exe');
}

function verify(directory, arch) {
  if (arch !== undefined) { const selected = normalizeNativeArch(arch); verifyVariant(directory, selected); return selected; }
  return detectArchitecture(directory);
}

async function prepare(options = {}) {
  const selected = typeof options === 'string' ? options : (options.arch || process.env.AMDL_NATIVE_ARCH || process.arch);
  const arch = normalizeNativeArch(selected);
  const variant = VARIANTS[arch];
  const directory = path.join(root, 'electron/bin/audio-tools');
  try { verifyVariant(directory, arch); return; } catch {}
  const cache = path.join(root, '.tmp-v2-native', 'cache');
  fs.mkdirSync(cache, {recursive: true});
  const archive = path.join(cache, variant.archiveName);
  if (!fs.existsSync(archive) || hash(archive) !== variant.archiveHash) {
    const tmp = archive + '.' + crypto.randomUUID() + '.partial';
    try {
      const response = await fetch(variant.url, {signal: AbortSignal.timeout(180000)});
      if (!response.ok) throw Error('audio_tools_download_failed: ' + response.status);
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(tmp, {flags: 'wx'}));
      if (hash(tmp) !== variant.archiveHash) throw Error('audio_tools_archive_hash_mismatch');
      fs.renameSync(tmp, archive);
    } finally { fs.rmSync(tmp, {force: true}); }
  }
  const temp = fs.mkdtempSync(path.join(root, '.tmp-v2-native', 'audio-tools-'));
  try {
    const names = Object.keys(variant.members);
    const args = names.map(name => variant.build + '/' + variant.members[name].path);
    const res = spawnSync(require('7zip-bin').path7za, ['e', '-y', '-o' + temp, archive, ...args], {windowsHide: true});
    if (res.status !== 0) throw Error('audio_tools_extraction_failed');
    for (const [name, expected] of Object.entries(variant.members)) {
      const file = path.join(temp, name);
      if (!fs.existsSync(file) || hash(file) !== expected.sha256) throw Error('bundled_audio_tool_invalid: ' + name);
    }
    fs.rmSync(directory, {recursive: true, force: true});
    fs.mkdirSync(directory, {recursive: true});
    for (const name of names) fs.copyFileSync(path.join(temp, name), path.join(directory, name));
    verifyVariant(directory, arch);
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
}

function stage(source, destination, arch) {
  const selected = arch === undefined ? detectArchitecture(source) : normalizeNativeArch(arch);
  verifyVariant(source, selected);
  fs.mkdirSync(destination, {recursive: true});
  for (const name of Object.keys(VARIANTS[selected].members)) {
    fs.copyFileSync(path.join(source, name), path.join(destination, name), fs.constants.COPYFILE_EXCL);
  }
}

if (require.main === module) prepare().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {prepare, verify, stage, VARIANTS};
