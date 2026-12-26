'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Deliberately keep this test independent of the application and all external
// services. The journal's storage is an in-memory fixture, never a real file.
const source = fs.readFileSync(path.join(__dirname, '../../electron/native-diagnostics.js'), 'utf8');
const json = value => JSON.parse(JSON.stringify(value));
function fixture(initial = new Map()) {
  const files = new Map(initial);
  const descriptors = new Map();
  let syncError = null, fd = 10;
  const err = code => Object.assign(new Error('PRIVATE-SENTINEL'), {code});
  const storage = {
    statSync(p) {
      if (!files.has(p)) throw err('ENOENT');
      return {size: Buffer.byteLength(files.get(p))};
    },
    readFileSync(p) {
      if (!files.has(p)) throw err('ENOENT');
      return files.get(p);
    },
    mkdirSync() {},
    openSync(p, mode) {
      assert.equal(mode, 'wx');
      if (files.has(p)) throw err('EEXIST');
      files.set(p, '');
      descriptors.set(++fd, p);
      return fd;
    },
    writeFileSync(n, value) { assert.ok(descriptors.has(n)); files.set(descriptors.get(n), value); },
    fsyncSync() { if (syncError) throw err(syncError); },
    closeSync(n) { assert.ok(descriptors.delete(n)); },
    renameSync(a, b) { assert.ok(files.has(a)); files.set(b, files.get(a)); files.delete(a); },
    unlinkSync(p) { if (!files.delete(p)) throw err('ENOENT'); },
  };
  const module = {exports: {}};
  const allowed = {'node:fs': storage, 'node:path': path, 'node:crypto': crypto};
  vm.runInNewContext(source, {module, require(name) {
    if (!Object.hasOwn(allowed, name)) throw Error('Unexpected dependency');
    return allowed[name];
  }});
  return {api: module.exports, files, descriptors, failSync(code) {syncError = code;}};
}
const FILE = path.join('fixture', 'PRIVATE-PATH', 'journal.json');

test('both guest machine metadata values survive, untrusted input does not', () => {
  const {api} = fixture();
  for (const guestMachine of ['x86_64', 'aarch64']) {
    assert.equal(api.safeRuntime({phase:'ready', guestMachine}).guestMachine, guestMachine);
  }
  const actual = api.safeRuntime({phase:'ready', guestMachine:'PRIVATE-SENTINEL'});
  assert.equal(actual.guestMachine, undefined);
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE/);
  const mismatch = api.safeRuntime({phase:'failed', stage:'runtime_boot', guestBootEvent:'machine_mismatch'});
  assert.equal(mismatch.guestBootEvent, 'machine_mismatch');
});

test('journal read stages are typed and never leak file content or path', () => {
  const f = fixture();
  assert.equal(new f.api.DiagnosticJournal(FILE).snapshot().storageCode, undefined);
  f.files.set(FILE, 'X'.repeat(192*1024+1));
  assert.deepEqual(json(new f.api.DiagnosticJournal(FILE).snapshot().storageDetail), {stage:'stat', reason:'too_large'});
  f.files.set(FILE, 'PRIVATE-INVALID');
  const broken = new f.api.DiagnosticJournal(FILE).snapshot();
  assert.deepEqual(json(broken.storageDetail), {stage:'parse', reason:'invalid_json'});
  assert.doesNotMatch(JSON.stringify(broken), /PRIVATE/);
});

test('sync failure preserves previous journal and cleanup, recovery clears storage state', () => {
  const f = fixture();
  const j = new f.api.DiagnosticJournal(FILE);
  j.record('diagnostics','ok');
  assert.ok(f.files.has(FILE));
  const previous = f.files.get(FILE);
  f.failSync('ENOSPC');
  j.record('diagnostics','failed','PRIVATE-SENTINEL');
  const snap = j.snapshot();
  assert.equal(snap.storageCode,'native_diagnostics_write_failed');
  assert.deepEqual(json(snap.storageDetail), {stage:'sync', reason:'storage_full'});
  assert.equal(snap.lastFailure.code,'native_operation_failed');
  assert.doesNotMatch(JSON.stringify(snap), /PRIVATE/);
  assert.equal(f.files.get(FILE), previous);
  assert.deepEqual([...f.files.keys()], [FILE]);
  assert.equal(f.descriptors.size,0);
  f.failSync(null);
  j.record('diagnostics','ok');
  assert.equal(j.snapshot().storageDetail,undefined);
});
test('diagnostic collection returns fixed statuses, never raw rejection text',async () => {
  const {api} = fixture();
  assert.deepEqual(json(await api.collectDiagnosticSection(async()=>({ready:true}))),{value:{ready:true},status:'ok'});
  for (const [message, status] of [
    ['native_api_timeout','timeout'], ['native_api_response_invalid','invalid_response'],
    ['native_service_closed','unavailable'], ['PRIVATE-SENTINEL','request_failed']]) {
    const result = await api.collectDiagnosticSection(()=>Promise.reject(new Error(message)));
    assert.deepEqual(json(result),{status});
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  }
});
