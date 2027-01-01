'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {cachedInput} = require('../../electron/build-native-runtime');
const lock = require('../../native-runtime/inputs.lock.json');

function fixture(t, input, algorithm) {
  const cache = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'locked-input-'));
  t.after(() => fs.rmSync(cache, {recursive: true, force: true}));
  const file = path.join(cache, input.cacheName);
  const expected = crypto.createHash(algorithm).update('pinned').digest('hex');
  const urls = [], delays = [];
  function download(...responses) {
    return cachedInput(cache, {...input, [algorithm]: expected}, algorithm, {
      sleep(ms) { delays.push(ms); assert.deepEqual(fs.readdirSync(cache), []); },
      fetch(url, temporary) {
        urls.push(url);
        assert.equal(path.dirname(temporary), cache);
        assert.match(temporary, /\.partial$/);
        const [status, http, bytes = 'partial'] = responses.shift();
        fs.writeFileSync(temporary, bytes);
        return {status, stdout: String(http)};
      },
    });
  }
  return {cache, file, download, urls, delays};
}

test('rootfs rate limit switches transport while preserving the locked digest', t => {
  const f = fixture(t, lock.arm64.rootfs, 'sha256');
  assert.equal(f.download([22, 403], [0, 200, 'pinned']), f.file);
  assert.deepEqual(f.urls, [lock.arm64.rootfs.url,
    'https://github.com/SyngUp/wrapper/releases/download/wrapper.arm64.latest/Wrapper.arm64.latest.zip']);
  assert.equal(f.download(), f.file);
  assert.equal(f.urls.length, 2);
  fs.unlinkSync(f.file);
  assert.throws(() => f.download([22, 403], [0, 200, 'moved tag']), /identity_mismatch/);
  assert.deepEqual(fs.readdirSync(f.cache), []);
});

for (const input of [lock.qemu, lock.arm64.qemu]) {
  test(input.cacheName + ' repairs cache and retries timeouts and temporary HTTP errors', t => {
    const f = fixture(t, input, 'sha512');
    fs.writeFileSync(f.file, 'corrupt');
    f.download([28, 0], [28, 200], [22, 429], [22, 503], [0, 200, 'pinned']);
    assert.deepEqual(f.delays, [3000, 6000, 12000, 24000]);
    assert.deepEqual(f.urls, Array(5).fill(input.url));
    assert.equal(fs.readFileSync(f.download(), 'utf8'), 'pinned');
    assert.deepEqual(fs.readdirSync(f.cache), [input.cacheName]);
  });
}

test('locked input fails closed on permanent errors, bad hashes, exhaustion and unexpected cache entries', t => {
  const f = fixture(t, lock.qemu, 'sha512');
  assert.throws(() => f.download([22, 404]), /http_404/);
  assert.throws(() => f.download([0, 200, 'wrong']), /identity_mismatch/);
  assert.throws(() => f.download(...Array(5).fill([28, 0])), /curl_28/);
  assert.equal(f.delays.length, 4);
  assert.deepEqual(fs.readdirSync(f.cache), []);
  fs.mkdirSync(f.file);
  assert.throws(() => f.download(), /cache_invalid/);
  assert.ok(fs.statSync(f.file).isDirectory());
});

test('preview caches only locked inputs and combines same-run materials separately from release files', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/preview-arm64.yml'), 'utf8');
  const {jobs} = require('js-yaml').load(source);
  for (const [id, inputs] of Object.entries({guest: [lock.arm64.rootfs], 'installer-x64': [lock.qemu],
    installer: [lock.qemu, lock.arm64.qemu], 'woa-stable': [lock.qemu, lock.arm64.qemu]})) {
    const caches = jobs[id].steps.filter(step => step.uses?.startsWith('actions/cache@'));
    assert.deepEqual(caches.map(step => step.with.path), inputs.map(input => '.tmp-v2-native/cache/' + input.cacheName));
    for (const step of caches) {
      assert.match(step.with.key, /hashFiles\('native-runtime\/inputs.lock.json'\)/);
      assert.equal(step.with['restore-keys'], undefined);
    }
    if (id === 'woa-stable') assert.equal(caches[1].if, "matrix.arch == 'arm64'");
  }
  const steps = jobs['dual-verify'].steps;
  for (const [arch, job] of [['amd64', 'installer-x64'], ['arm64', 'installer']]) {
    const upload = jobs[job].steps.find(step => step.id === 'materials');
    assert.equal(upload.with.path, '.artifacts/materials-' + arch + '/');
    assert.equal(upload.with['if-no-files-found'], 'error');
    assert.equal(jobs[job].outputs.materials_id, '$' + '{{ steps.materials.outputs.artifact-id }}');
    const download = steps.find(step => step.with?.path === '.artifacts/dual-materials/' + arch);
    assert.equal(download.with['artifact-ids'], '$' + '{{ needs.' + job + '.outputs.materials_id }}');
  }
  const combine = steps.findIndex(step => step.run === 'node native-runtime/windows-materials.js');
  assert.ok(combine > steps.findIndex(step => step.id === 'verify'));
  assert.equal(steps[combine + 1].with.path, '.artifacts/dual-materials/');
  assert.equal(steps.find(step => step.id === 'pair').with.path, '.artifacts/dual-windows/');
});
