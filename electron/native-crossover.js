'use strict';

// Development-only adapter. NativeService continues to own the pipes, handshake
// and shutdown. Only the child process and filesystem vocabulary change.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path').posix;
const { spawn } = require('node:child_process');

const wine = '/Applications/CrossOver.app/Contents/SharedSupport/CrossOver/bin/wine';
const music = 'users/crossover/Music';
const profile = 'users/crossover/AppData/Roaming/AppleMusicDownloader-v2-test/native-v2';

function pathsForBottle(drive, home, musicRoot) {
  const roots = { C: drive, Y: home, Z: '/' };
  function toMac(value) {
    if (!value) return undefined;
    const match = typeof value === 'string' && /^([cyz]):[\\/](.*)$/i.exec(value);
    if (!match) throw Error('native_location_invalid');
    const letter = match[1].toUpperCase();
    const tail = match[2].replaceAll('\\', '/');
    if (!roots[letter] || /(^|\/)\.\.?(\/|$)|[:\x00-\x1f]/.test(tail)) throw Error('native_location_invalid');
    if (letter === 'C' && musicRoot && (tail === music || tail.startsWith(music + '/'))) {
      return path.join(musicRoot, tail.slice(music.length));
    }
    return path.join(roots[letter], tail);
  }
  function toWindows(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\\:*?"<>|\x00-\x1f]|[. ](\/|$)/.test(value)) {
      throw Error('native_location_invalid');
    }
    const inDrive = value === drive || value.startsWith(drive + '/');
    return (inDrive ? 'C:' : 'Z:') + (inDrive ? value.slice(drive.length) || '/' : value).replaceAll('/', '\\');
  }
  return { toMac, toWindows };
}

function createCrossOver(manifest, version, { home = os.homedir(), run = spawn } = {}) {
  const bottles = path.join(home, 'Library/Application Support/CrossOver/Bottles');
  const [bottle, volume] = path.relative(bottles, manifest).split('/');
  if (!bottle || /^[-.]|[\\:\x00-\x1f]/.test(bottle) || volume !== 'drive_c' ||
      !manifest.endsWith('/resources/native-runtime/bundle.json')) throw Error('native_arguments_invalid');
  const root = path.join(bottles, bottle);
  const drive = path.join(root, 'drive_c');
  const resources = path.dirname(path.dirname(manifest));
  const bin = path.join(resources, 'bin');
  const executable = path.join(bin, 'amdl-service.exe');
  const metadata = path.join(resources, 'native-package.json');
  const mapped = letter => {
    try { return fs.realpathSync(path.join(root, 'dosdevices', letter + ':')); }
    catch { return undefined; }
  };
  if (mapped('c') !== drive || mapped('z') !== '/' ||
      ![manifest, executable, metadata].every(file => fs.existsSync(file) && fs.realpathSync(file).startsWith(drive + '/'))) {
    throw Error('native_bundle_missing');
  }
  if (JSON.parse(fs.readFileSync(metadata, 'utf8')).version !== version) throw Error('native_service_version_mismatch');
  const musicPath = path.join(drive, music);
  const paths = pathsForBottle(drive, mapped('y'), fs.existsSync(musicPath) ? fs.realpathSync(musicPath) : undefined);
  return {
    ...paths,
    serviceOptions(guestPort) {
      return {
        guestPort, executable: paths.toWindows(executable), manifest: paths.toWindows(manifest),
        dataDirectory: paths.toWindows(path.join(drive, profile)),
        outputDirectory: paths.toWindows(path.join(musicPath, 'Apple Music Downloads 2.0 Test')),
        spawnChild(exe, args, options) {
          const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
          for (const key of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', '__CF_USER_TEXT_ENCODING']) {
            if (process.env[key]) env[key] = process.env[key];
          }
          return run(wine, ['--bottle', bottle, exe, ...args], { ...options, shell: false, cwd: bin, env });
        },
      };
    },
  };
}
module.exports = { createCrossOver, pathsForBottle };
