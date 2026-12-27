'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createUpdates} = require('../../electron/native-updates');

const release = (version, extra = {}) => ({
  tag_name:'v'+version, draft:false, prerelease:version.includes('-beta.'), ...extra
});
const ok = data => ({ok:true,json:async()=>data});
const repo = 'Andrew05213/applemusic-downloader-native';

test('updater and appearance assets are included in the installed app and audit',()=>{
  const {UI_FILES}=require('../../electron/native-package');
  const {files}=require('../../electron-builder.native.cjs');
  const html = require('node:fs').readFileSync(require.resolve('../../src/renderer/native-index.html'),'utf8');
  const assets = Array.from(html.matchAll(/(?:src|href)="(native-[\w-]+\.(?:js|css))"/g), m => 'src/renderer/'+m[1]);
  assert.ok(assets.includes('src/renderer/native-glass-visual.js'));
  assert.ok(assets.includes('src/renderer/native-glass-refine.css'));
  for (const name of ['electron/native-updates.js', ...assets]) {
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
