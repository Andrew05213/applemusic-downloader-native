'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCrossOver, pathsForBottle } = require('../../electron/native-crossover');
const { NativeService } = require('../../electron/native-service');
const { VERSION } = require('../../electron/native-version');

test('CrossOver translates native folder choices and Windows job locations', () => {
  const paths = pathsForBottle('/b/drive_c', '/home/test', '/home/test/Music');
  for (const folder of ['/b/drive_c', '/b/drive_c/音乐 1', '/b/drive_c2', '/Volumes/Music', '/']) {
    assert.equal(paths.toMac(paths.toWindows(folder)), folder);
  }
  assert.equal(paths.toWindows('/b/drive_c2'), 'Z:\\b\\drive_c2');
  assert.equal(paths.toMac('c:\\users\\crossover\\Music\\目录'), '/home/test/Music/目录');
  assert.equal(paths.toMac('Y:\\Music\\曲目.m4a'), '/home/test/Music/曲目.m4a');
  assert.equal(paths.toMac(''), undefined);
});

test('CrossOver rejects ambiguous paths, UNC shares, unconfigured drives and traversal', () => {
  const paths = pathsForBottle('/b/drive_c');
  for (const value of ['C:foo', 'Y:\\missing', 'Q:/files', 'Z:/../x', 'C:\\..\\x', '\\\\host\\share', 'Z:/x:y']) {
    assert.throws(() => paths.toMac(value), /native_location_invalid/);
  }
  for (const value of ['relative', '/dir/../file', '/bad:name', '/x\\y', '/x.', '/bad\0name']) {
    assert.throws(() => paths.toWindows(value), /native_location_invalid/);
  }
});

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-cx-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bottle = 'Music 测试';
  const root = path.join(home, 'Library/Application Support/CrossOver/Bottles', bottle);
  const drive = path.join(root, 'drive_c');
  const resources = path.join(drive, 'Program Files/Player/resources');
  const manifest = path.join(resources, 'native-runtime/bundle.json');
  const executable = path.join(resources, 'bin/amdl-service.exe');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.mkdirSync(path.join(root, 'dosdevices'));
  fs.symlinkSync(drive, path.join(root, 'dosdevices/c:'));
  fs.symlinkSync('/', path.join(root, 'dosdevices/z:'));
  fs.writeFileSync(manifest, '{}');
  fs.writeFileSync(executable, '');
  fs.writeFileSync(path.join(resources, 'native-package.json'), JSON.stringify({version: VERSION}));
  return { home, bottle, manifest, executable };
}

// Wine drive symlinks have colons in their names and require a POSIX filesystem.
const posix = { skip: process.platform === 'win32' };
test('CrossOver refuses mismatched installations and files outside the selected bottle', posix, t => {
  const {home, manifest, executable} = fixture(t);
  assert.throws(() => createCrossOver(manifest, 'other', { home }), /native_service_version_mismatch/);
  assert.throws(() => createCrossOver('/tmp/resources/native-runtime/bundle.json', VERSION, { home }), /native_arguments_invalid/);
  fs.unlinkSync(executable);
  fs.symlinkSync(home, executable);
  assert.throws(() => createCrossOver(manifest, VERSION, { home }), /native_bundle_missing/);
});

test('CrossOver passes an argv array, preserves the private handshake and closes on EOF', posix, async t => {
  const {home, bottle, manifest, executable} = fixture(t);
  const child = new EventEmitter();
  for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough();
  child.stdin.once('finish', () => child.emit('close', 0));
  let launch;
  const run = (command, args, options) => { launch = {command, args, options}; return child; };
  const adapter = createCrossOver(manifest, VERSION, {home, run});
  const service = new NativeService(adapter.serviceOptions(12340));
  child.stdout.write(JSON.stringify({ nativeServer: true, version: VERSION, port: 12345 }) + '\n');
  await service.ready;
  await service.close();
  assert.equal(service.closed, true);
  assert.equal(launch.options.shell, false);
  assert.deepEqual(launch.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(launch.options.cwd, path.dirname(executable));
  assert.match(launch.command, /CrossOver\/bin\/wine$/);
  assert.deepEqual(launch.args.slice(0, 6), ['--bottle', bottle, 'C:\\Program Files\\Player\\resources\\bin\\amdl-service.exe',
    '__native-desktop', '--manifest', adapter.toWindows(manifest)]);
  assert.match(launch.args[launch.args.indexOf('--data-dir') + 1], /\\AppleMusicDownloader-v2-test\\native-v2$/);
  assert.equal(JSON.parse(child.stdin.read()).apiAccessToken, service.token);
  assert.equal(JSON.stringify(launch).includes(service.token), false);
});

test('only an explicit unpackaged macOS launch may use the CrossOver profile', () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/native-main.js'), 'utf8');
  function load({ platform = 'darwin', packaged = false, enabled = '1', argv = ['--native-manifest', '/fixture'] } = {}) {
    const paths = [];
    const app = {isPackaged: packaged, getPath: () => '/profile', setPath: name => paths.push(name),
      whenReady: () => new Promise(() => {}), on() {}};
    const context = vm.createContext({
      __dirname: path.resolve(__dirname, '../../src/main'),
      process: {platform, argv, env: { AMDL_CROSSOVER: enabled }},
      require(name) {
        if (name === 'electron') return { app };
        if (name === '../../electron/native-startup') return { startupTrace: () => ({}) };
        return require(name);
      },
    });
    vm.runInContext(source, context);
    return paths;
  }
  assert.deepEqual(load(), ['userData', 'sessionData']);
  for (const options of [{platform: 'win32'}, {packaged: true}, {enabled: '0'}, {argv: []},
    {argv: ['--native-manifest', '/fixture', '--native-fixture-profile', '/isolated']}]) {
    assert.deepEqual(load(options), []);
  }
});
