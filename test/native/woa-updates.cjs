'use strict';
const assert = require('node:assert/strict');
const repository = 'Andrew05213/applemusic-downloader-native';

function scenarios(arch, version) {
  const beta = version.includes('-beta.');
  const stable = version.split('-')[0];
  const next = require('semver').inc(stable,'patch');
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
  const both = release(next,[other,suffix]);
  const foreign = release('9.0.1',[other]);
  const missing = release('9.0.2',[other,suffix],true);
  const preview = release('9.1.0-beta.1',[suffix,other]);
  const current = release(stable,[other,suffix]);
  const cases = [
    {items:[both], expected:next},
    {items:[both], expected:null, error:'limited'},
    {items:[current], expected:beta?stable:null},
    {items:[foreign], expected:null, fallback:true},
    {items:[missing], expected:null, fallback:true},
    {items:[missing,foreign,preview,both], expected:beta?'9.1.0-beta.1':next, fallback:true},
    {items:[both], expected:null, error:'offline'},
    {items:[{...both,draft:true},foreign], expected:null, latest:foreign, fallback:true},
    {items:[release('1.0.0',[suffix])], expected:null},
    {items:[preview,current], latest:current, expected:beta?'9.1.0-beta.1':null},
  ];
  return cases.map(s=>({...s,file:s.expected && installer(s.expected,suffix),
    routes:beta?['list']:s.fallback?['latest','list']:['latest']}));
}

function expectedUpdates(arch, version) {
  const cases=scenarios(arch,version);
  return {architecture:arch,version,channel:version.includes('-beta.')?'beta':'stable',
    cases:cases.length,links:cases.filter(c=>c.expected).length,passed:true};
}

// Replace only external I/O in the disposable installed Electron main process.
// Keep loopback service traffic, preload, IPC, updater and settings UI intact.
async function checkUpdates(app, owner, identity) {
  const cases = scenarios(identity.arch,identity.version);
  await app.evaluate(({shell},repo)=>{
    const original = globalThis.fetch;
    const state = globalThis.woaUpdateFixture = {opened:[],routes:[]};
    globalThis.fetch = async (url,options)=>{
      const target = new URL(url);
      if (target.hostname==='127.0.0.1' || target.hostname==='localhost') return original(url,options);
      const base='https://api.github.com/repos/'+repo+'/releases';
      if (![base+'/latest',base+'?per_page=30'].includes(String(url)) ||
          options?.credentials!=='omit' || options.redirect!=='error') throw Error('unexpected_update_request');
      state.routes.push(String(url).endsWith('/latest')?'latest':'list');
      if(state.error==='limited')return {ok:false,status:403};
      if(state.error==='offline')throw Error('offline_fixture');
      return {ok:true,json:async()=>String(url).endsWith('/latest')?state.latest:state.items};
    };
    const open = async url=>{state.opened.push(url);};
    shell.openExternal=open;
    if(shell.openExternal!==open)throw Error('update_fixture_unavailable');
  },repository);
  let opened = 0;
  for (const scenario of cases) {
    await app.evaluate((_,s)=>{
      const fixture=globalThis.woaUpdateFixture;
      fixture.items=s.items;
      fixture.latest=s.latest||s.items[0];
      fixture.error=s.error;
      fixture.routes=[];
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
      const message=scenario.error==='limited'?'GitHub 暂时限制了请求':
        scenario.error==='offline'?'无法连接 GitHub':'当前架构暂无可用更新';
      assert.ok(result.text.includes(message));
      assert.ok(await owner.evaluate(async()=>{
        try { await window.nativeDesktop.openUpdate();return false; } catch {return true;}
      }));
    }
    const state=await app.evaluate(()=>globalThis.woaUpdateFixture);
    assert.deepEqual(state.routes,scenario.routes);
    assert.equal(state.opened.length,opened);
    if(scenario.expected)assert.equal(state.opened.at(-1),'https://github.com/'+repository+'/releases/tag/v'+scenario.expected);
  }
  const summary=expectedUpdates(identity.arch,identity.version);
  assert.equal(opened,summary.links);
  return summary;
}
module.exports={checkUpdates,scenarios,expectedUpdates};
