'use strict';
// Both released x64 packages predate architecture fields. Verify each exact
// payload before using its original bundle layout in an isolated copy.
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {hash, walk, copyTree, verifyArchitectureBinaries} = require('../../electron/native-package');
const {verifyPeMachine} = require('../../electron/native-pe');
const releases = {
  '1.0.5': {
    bytes: 311790919, checksumBytes: 103,
    sha256: '25c5d9b2812bf5103328042246dc233eb00a58dc5304b67b1ab19f5891b921dd',
    checksum: '2276e53194d1f6b96deda8e7b1f3cb49f1e21fb361c2585673eccc0964aca2f6',
    exe: '8a6e9f6a86733acdb94fe1af55df78891b77f9cf199e94f71fedcb3905f06ec0',
    asar: 'de7888718c8520db95ae95c93f66edf2159a7d7017deaee3bc89d5b76ba5c819',
    receipt: 'dbe28a1a0f435c9e2e982aa881abf8f13a07aa1ecd8576067d59371e7a6d328b',
  },
  '1.1.0-beta.3': {
    bytes: 302222129, checksumBytes: 110,
    sha256: '2a3fcc902b5e2cb37bb4a9cb70a7810ce319ec3fcc087e244c774702618654c0',
    checksum: '1561152b3ce4bc01527b49a21d16c3954a37b5f24da168b93c12ba66850bf084',
    exe: '79708f0798a1c5f8b3d7ed7b9b3a78cd36968ec6defd80e5b91b4883e3e38e52',
    asar: 'd3d3e0335bc416d03c6c13d5f8e513518f874a03dfa2b76356cb41fb59acea12',
    receipt: '7137972fda3d82b1cae7f8f19d825783c531f105ba7421544236d63b7faf3abc',
  },
};
const version = '1.0.5';
const filename = value => 'AppleMusicDownloader-' + value + '-Setup.exe';
function pin(value) {
  if (!Object.hasOwn(releases, value)) throw Error('woa_history_version_invalid');
  return releases[value];
}
const scope = 'installed-legacy-x64-profile-on-woa';

function pinned(file, digest, size) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (size !== undefined && stat.size !== size) || hash(file) !== digest) {
    throw Error('woa_history_file_mismatch');
  }
}

function installer(dir, version = '1.0.5') {
  const {sha256, checksum, bytes, checksumBytes} = pin(version);
  const name = filename(version);
  const absolute = path.join(dir, name);
  pinned(absolute + '.sha256', checksum, checksumBytes);
  if (fs.readFileSync(absolute + '.sha256', 'utf8').trim() !== sha256 + '  ' + name) {
    throw Error('woa_history_checksum_invalid');
  }
  pinned(absolute, sha256, bytes);
  return {arch:'amd64', version, absolute, sha256};
}

function installedRuntime(directory, scratch, version = '1.0.5') {
  const expected = pin(version);
  const exe = path.join(directory, 'Apple Music Downloader Native.exe');
  const resources = path.join(directory, 'resources');
  const receiptFile = path.join(resources, 'native-package.json');
  pinned(exe, expected.exe);
  pinned(path.join(resources, 'app.asar'), expected.asar);
  pinned(receiptFile, expected.receipt);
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

module.exports = {version, name:filename(version), scope, pin, installer, installedRuntime};
