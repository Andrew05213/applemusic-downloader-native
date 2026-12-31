'use strict';
const assert = require('node:assert/strict');
const repository = 'Andrew05213/applemusic-downloader-native';

function scenarios(arch, beta) {
  const suffix = arch === 'arm64' ? '-arm64' : '';
  const other = suffix ? '' : '-arm64';
  const installer = (v, s) => 'AppleMusicDownloader-' + v + '-Setup' + s + '.exe';
  function release(version, variants, missingChecksum = false) {
    return {tag_name:'v'+version, draft:false, prerelease:version.includes('-beta.'),
      html_url:'https://example.invalid/ignored',
      assets:variants.flatMap(s => {
        const file = installer(version,s);
        return (missingChecksum && s===suffix ? [file] : [file,file+'.sha256'])
          .map(name=>({name,state:'uploaded',size:100}));
      })};
  }
  const both = release('9.0.0',[other,suffix]);
  const foreign = release('9.0.1',[other]);
  const missing = release('9.0.2',[other,suffix],true);
  const preview = release('9.1.0-beta.1',[suffix,other]);
  return [
    {items:[both], expected:'9.0.0'},
    {items:[foreign], expected:null},
    {items:[missing], expected:null},
    {items:[missing,foreign,preview,both], expected:beta?'9.1.0-beta.1':'9.0.0'},
    {items:[{...both,draft:true},foreign], expected:null, latest:foreign},
  ].map(s=>({...s,file:s.expected && installer(s.expected,suffix)}));
}

// Replace only external I/O in the disposable installed Electron main process.
// Keep loopback service traffic, preload, IPC, updater and settings UI intact.
async function checkUpdates(app, owner, identity) {
  const beta = identity.version.includes('-beta.');
  const cases = scenarios(identity.arch,beta);
  await app.evaluate(({shell},repo)=>{
    const original = globalThis.fetch;
    const state = globalThis.woaUpdateFixture = {opened:[],requests:0};
    globalThis.fetch = async (url,options)=>{
      const target = new URL(url);
      if (target.hostname==='127.0.0.1' || target.hostname==='localhost') return original(url,options);
      const base='https://api.github.com/repos/'+repo+'/releases';
      if (![base+'/latest',base+'?per_page=30'].includes(String(url)) ||
          options?.credentials!=='omit' || options.redirect!=='error') throw Error('unexpected_update_request');
      state.requests++;
      return {ok:true,json:async()=>String(url).endsWith('/latest')?state.latest:state.items};
    };
    const open = async url=>{state.opened.push(url);};
    shell.openExternal=open;
    if(shell.openExternal!==open)throw Error('update_fixture_unavailable');
  },repository);
  let opened = 0;
  for (const scenario of cases) {
    const before = await app.evaluate((_,s)=>{
      const fixture=globalThis.woaUpdateFixture;
      fixture.items=s.items;
      fixture.latest=s.latest||s.items[0];
      return fixture.requests;
    },scenario);
    await owner.evaluate(()=>document.getElementById('check-update').click());
    await owner.waitForFunction(()=>!document.getElementById('check-update').disabled,null,{timeout:15000});
    const result = await owner.evaluate(()=>({
      text:document.getElementById('update-message').textContent,
      hidden:document.getElementById('open-update').hidden,
    }));
    assert.equal(result.hidden,!scenario.expected);
    if(scenario.expected){
      assert.ok(result.text.includes(scenario.file));
      await owner.evaluate(()=>document.getElementById('open-update').onclick());
      opened++;
    }else{
      assert.ok(result.text.includes('当前架构暂无可用更新'));
      assert.ok(await owner.evaluate(async()=>{
        try { await window.nativeDesktop.openUpdate();return false; } catch {return true;}
      }));
    }
    const state=await app.evaluate(()=>globalThis.woaUpdateFixture);
    assert.ok(state.requests>before);
    assert.equal(state.opened.length,opened);
    if(scenario.expected)assert.equal(state.opened.at(-1),'https://github.com/'+repository+'/releases/tag/v'+scenario.expected);
  }
  return {architecture:identity.arch,cases:cases.length,links:opened,passed:true};
}
module.exports={checkUpdates,scenarios};
