'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createUpdates} = require('../../electron/native-updates');

const assets = (version, suffix = '') => {
  const file = 'AppleMusicDownloader-' + version + '-Setup' + suffix + '.exe';
  return [file, file + '.sha256'].map(name => ({name, state:'uploaded', size:1024}));
};
const release = (version, extra = {}) => ({
  tag_name:'v'+version, draft:false, prerelease:version.includes('-beta.'),
  assets:[...assets(version), ...assets(version, '-arm64')], ...extra
});
const ok = data => ({ok:true,json:async()=>data});
const repo = 'Andrew05213/applemusic-downloader-native';

test('updater and appearance assets are included in the installed app and audit',()=>{
  const {UI_FILES}=require('../../electron/native-package');
  const {files}=require('../../electron-builder.native.cjs');
  const html = require('node:fs').readFileSync(require.resolve('../../src/renderer/native-index.html'),'utf8');
  const rendererAssets = Array.from(html.matchAll(/(?:src|href)="(native[\w-]*\.(?:js|css))"/g), m => 'src/renderer/'+m[1]);
  for (const file of ['native-glass-visual.js','native-glass-refine.css','native-migration.js','native-appearance.js','native-appearance.css']) {
    assert.ok(rendererAssets.includes('src/renderer/'+file),file);
  }
  for (const name of ['electron/native-arch.js','electron/native-updates.js', ...rendererAssets]) {
    assert.ok(UI_FILES.includes(name) && files.includes(name),name);
  }
});

test('beta channel checks only on demand, deduplicates clicks and ranks numeric versions',async()=>{
  let calls = 0;
  const updates = createUpdates('1.1.0-beta.2',async (url,options)=>{
    calls++;
    assert.equal(url,'https://api.github.com/repos/'+repo+'/releases?per_page=30');
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
    assert.ok(options.signal instanceof AbortSignal);
    return ok([release('1.1.0-beta.10',{html_url:'https://example.invalid'}),
      release('1.1.0-beta.9'),release('1.0.5'),release('2.0.0',{draft:true}),
      release('3.0.0/../../bad'),release('3.0.0',{prerelease:true})]);
  });
  assert.equal(calls,0);
  assert.throws(()=>updates.releasePage(),/update_unavailable/);
  assert.deepEqual(await Promise.all([updates.check(),updates.check()]),['1.1.0-beta.10','1.1.0-beta.10']);
  assert.equal(calls,1);
  assert.equal(updates.releasePage(),'https://github.com/'+repo+'/releases/tag/v1.1.0-beta.10');
});

test('final releases outrank their betas; stable installs never offer betas or downgrades',async()=>{
  const preview=createUpdates('1.1.0-beta.2',async()=>ok([release('1.1.0'),release('1.1.0-beta.99')]));
  assert.equal(await preview.check(),'1.1.0');
  let item=release('1.0.5');
  const stable=createUpdates('1.1.0',async url=>{
    assert.ok(url.endsWith('/releases/latest'));
    return ok(item);
  });
  assert.equal(await stable.check(),null);
  assert.throws(()=>stable.releasePage());
  item=release('1.2.0-beta.1');
  await assert.rejects(stable.check(),/update_unavailable/);
  item=release('1.1.1');
  assert.equal(await stable.check(),'1.1.1');
});

test('rate limits, connection errors and invalid replies cannot keep stale update links',async()=>{
  const results=[ok([release('1.1.0')]),{status:429},null,ok({}),ok([release('1.1.0-beta.1')])];
  const updates=createUpdates('1.1.0-beta.1',async()=>{
    const item=results.shift();
    if(!item)throw Error('offline');
    return item;
  });
  assert.equal(await updates.check(),'1.1.0');
  await assert.rejects(updates.check(),/update_rate_limited/);
  assert.throws(()=>updates.releasePage());
  await assert.rejects(updates.check(),/offline/);
  await assert.rejects(updates.check(),/update_unavailable/);
  assert.equal(await updates.check(),null);
});

for (const [arch, suffix, other] of [['x64', '', '-arm64'], ['arm64', '-arm64', '']]) {
  test(arch + ' filters before ranking and clears incompatible update links', async () => {
    const version = '1.1.0-beta.4';
    const right = assets(version, suffix);
    const wrong = assets(version, other);
    let list = [
      release('1.1.0-beta.5', {assets:assets('1.1.0-beta.5', other)}),
      release(version, {assets:right}),
      release('1.1.0-beta.3')
    ];
    const updates = createUpdates('1.1.0-beta.2', async () => ok(list), arch);
    assert.equal(await updates.check(), version);
    assert.equal(updates.installerName(), right[0].name);
    for (const invalid of [
      wrong, undefined, [], [right[0]], [right[1]], [right[0], wrong[1]],
      assets('1.1.0-beta.3', suffix), assets(version, suffix + '-offline'),
      [{...right[0], state:'starter'}, right[1]], [right[0], {...right[1], size:0}]
    ]) {
      list = [release(version, {assets:invalid})];
      assert.equal(await updates.check(), null);
      assert.equal(updates.installerName(), null);
      assert.throws(() => updates.releasePage(), /update_unavailable/);
    }
  });

  test(arch + ' stable fallback finds a complete same-arch pair and ignores betas', async () => {
    const latest = release('1.1.3', {assets:assets('1.1.3', other)});
    let list = [latest, release('1.2.0-beta.1'), release('1.1.2'), release('1.1.1')];
    const updates = createUpdates('1.1.0', async url => ok(url.endsWith('/latest') ? latest : list), arch);
    assert.equal(await updates.check(), '1.1.2');
    assert.equal(updates.installerName(), assets('1.1.2', suffix)[0].name);
    list = [latest, release('1.1.0')];
    assert.equal(await updates.check(), null);
    assert.throws(() => updates.releasePage(), /update_unavailable/);
  });
}

test('defaults to Electron process architecture and rejects unknown architectures', async () => {
  const updates = createUpdates('1.1.0', async () => ok(release('1.1.1')));
  assert.equal(await updates.check(), '1.1.1');
  assert.equal(updates.installerName(), assets('1.1.1', process.arch === 'arm64' ? '-arm64' : '')[0].name);
  assert.throws(() => createUpdates('1.1.0', null, 'ia32'), /native_arch_unsupported/);
});
