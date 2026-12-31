'use strict';
// v1.0.5 predates architecture fields and uses initramfs.cpio.gz. Keep the
// exception confined to this exact release, never the current package verifier.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {hash, walk, copyTree, verifyArchitectureBinaries} = require('../../electron/native-package');
const {verifyPeMachine} = require('../../electron/native-pe');
const version = '1.0.5';
const name = 'AppleMusicDownloader-' + version + '-Setup.exe';
const sha256 = '25c5d9b2812bf5103328042246dc233eb00a58dc5304b67b1ab19f5891b921dd';
const scope = 'installed-legacy-x64-profile-on-woa';

function pinned(file, digest, size) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (size !== undefined && stat.size !== size) || hash(file) !== digest) {
    throw Error('woa_history_file_mismatch');
  }
}

function installer(dir) {
  const absolute = path.join(dir, name);
  pinned(absolute + '.sha256', '2276e53194d1f6b96deda8e7b1f3cb49f1e21fb361c2585673eccc0964aca2f6', 103);
  if (fs.readFileSync(absolute + '.sha256', 'utf8').trim() !== sha256 + '  ' + name) {
    throw Error('woa_history_checksum_invalid');
  }
  pinned(absolute, sha256, 311790919);
  return {arch:'amd64', version, absolute, sha256};
}

function installedRuntime(directory, scratch) {
  const exe = path.join(directory, 'Apple Music Downloader Native.exe');
  const resources = path.join(directory, 'resources');
  const receiptFile = path.join(resources, 'native-package.json');
  pinned(exe, '8a6e9f6a86733acdb94fe1af55df78891b77f9cf199e94f71fedcb3905f06ec0');
  pinned(path.join(resources, 'app.asar'), 'de7888718c8520db95ae95c93f66edf2159a7d7017deaee3bc89d5b76ba5c819');
  pinned(receiptFile, 'dbe28a1a0f435c9e2e982aa881abf8f13a07aa1ecd8576067d59371e7a6d328b');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  const files = {...walk(resources, 'bin'), ...walk(resources, 'native-runtime')};
  if (receipt.version !== version || !isDeepStrictEqual(files, receipt.files)) throw Error('woa_history_receipt_invalid');
  verifyPeMachine(exe, 'amd64');
  verifyArchitectureBinaries(resources, 'amd64');

  const source = path.join(resources, 'native-runtime');
  const manifest = path.join(source, 'bundle.json');
  pinned(manifest, receipt.runtimeManifestSHA256);
  const bundle = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const destination = path.join(scratch, 'runtime-' + version);
  fs.mkdirSync(destination);
  for (const dir of ['guest', 'qemu', 'notices']) copyTree(path.join(source, dir), path.join(destination, dir));
  if (bundle.isolated !== false || bundle.architecture !== undefined || bundle.controlProtocol !== 1 ||
      !isDeepStrictEqual(walk(destination), bundle.files)) throw Error('woa_history_bundle_invalid');
  const target = path.join(destination, 'bundle.json');
  fs.writeFileSync(target, JSON.stringify({...bundle, isolated:true}, null, 2) + '\n', {flag:'wx'});
  return target;
}

module.exports = {version, name, scope, installer, installedRuntime};
