'use strict';
const {test,expect}=require('@playwright/test'),path=require('node:path'),{pathToFileURL}=require('node:url');
const renderer=pathToFileURL(path.resolve(__dirname,'../src/renderer/native-index.html')).href;
const defaults={downloadRegion:'',metadataRegion:'',lyricsRegion:'',language:'',saveLyrics:false,embedLyrics:true,lyricsType:'lyrics',lyricsFormat:'lrc',embedCover:true,coverFormat:'jpg',coverSize:'500x500',saveArtistCover:false,saveAnimatedArtwork:false,useSongInfoForPlaylist:true,alacMax:192000,songFileFormat:'{title}',folderFormat:''};
async function install(page,overrides={}){
 await page.addInitScript(({defaults,overrides})=>{
  const f=window.settingsFixture={preferences:{...defaults,...overrides},concurrency:3,calls:[],changes:[],homeTitle:'原账号推荐'};
  document.addEventListener('change',e=>{if(e.target.matches('#settings-view select'))f.changes.push({id:e.target.id,key:e.target.dataset.preference,value:e.target.value});});
  window.nativeDesktop={getState:async()=>({state:'authenticated',region:'us',runtimeReady:true}),onSession(listener){f.setSession=listener;},openLogin:async()=>{},
   getVersion:async()=>'1.1.0-beta.1',setAppearance:async mode=>{f.caption=mode;},
   checkUpdate:async()=>new Promise(resolve=>{f.finishCheck=resolve;}),
   openUpdate:async()=>{f.opened=true;},
   signOut:async()=>{f.signOutCalls=(f.signOutCalls||0)+1; if(f.signOutError)throw new Error(f.signOutError); await new Promise(resolve=>{f.finishSignOut=resolve;}); f.homeTitle='未登录推荐'; return{state:'needs_login',runtimeReady:true};},
   cacheInfo:async()=>({available:true,usedBytes:0,limitMB:500,entries:0}),
   api:async(target,options={})=>{f.calls.push({target,...options});const u=new URL(target,'http://fixture');
    if(target==='/api/v1/capabilities')return {queue:{state:'ready'},jobExecutorConfigured:true,qualities:{alac:{available:true},'aac-lc':{available:true},atmos:{available:true},flac:{available:true},mp3:{available:true}}};
    if(u.pathname==='/api/v1/catalog/home')return {groups:[{type:'albums',title:f.homeTitle,items:[]}]};
    if(u.pathname.startsWith('/api/v1/catalog/'))return {groups:[]};
    if(u.pathname==='/api/v1/jobs')return {jobs:[]};
    if(target==='/api/native/state')return {runtime:{phase:'ready'},downloadDirectory:'D:\\Music'};
    if(target==='/api/v1/settings/download'){if(options.method==='PUT')f.preferences=structuredClone(options.body);if(options.method==='DELETE')f.preferences=structuredClone(defaults);return {settings:structuredClone(f.preferences)};}
    if(target==='/api/v1/settings/download-concurrency'){if(options.method==='PUT')f.concurrency=options.body.downloadConcurrency;if(options.method==='DELETE')f.concurrency=3;return {downloadConcurrency:f.concurrency};}
    return {};
   }
  };
 },{defaults,overrides});
 await page.goto(renderer);await page.getByRole('button',{name:'设置与状态',exact:true}).click();
 await expect(page.getByLabel('ALAC 采样率上限')).toHaveValue(String(overrides.alacMax||defaults.alacMax));
 await expect.poll(()=>page.evaluate(()=>document.getAnimations().filter(a=>a.playState==='running').length)).toBe(0);
}

test('installed x64 upgrade check reads the restored controls without repairing lost preferences',async({page})=>{
 const {upgradeAppearance}=require('../test/native/native-electron-live.cjs');
 await install(page);
 expect(await upgradeAppearance(page,true)).toBe('seeded');
 await page.evaluate(()=>localStorage.setItem('native-v2-download-defaults',JSON.stringify({quality:'flac',existing:'fail'})));
 await page.reload();
 expect(await upgradeAppearance(page,false)).toBe('restored');
 await page.evaluate(()=>localStorage.removeItem('native-v2-accent'));
 await expect(upgradeAppearance(page,false)).rejects.toThrow();
 expect(await page.evaluate(()=>localStorage.getItem('native-v2-accent'))).toBeNull();
});

test('beta.3 x64 preferences survive startup and a WoA migration hint without rewriting download defaults',async({page})=>{
 const saved={
   'native-v2-theme':'light',
   'native-v2-accent':'ice',
   'native-v2-download-defaults':JSON.stringify({quality:'aac-lc',existing:'overwrite'})
 };
 await page.addInitScript(values=>{
   for(const [key,value] of Object.entries(values))localStorage.setItem(key,value);
 },saved);
 await install(page);
 const guide=page.locator('#arm64-migration');
 await expect(guide).toBeHidden();
 await expect(page.locator('html')).toHaveAttribute('data-theme','light');
 await expect(page.locator('html')).toHaveAttribute('data-accent','ice');
 await expect(page.locator('#accent-picker input[value="ice"]')).toBeChecked();
 await expect(page.locator('#quality')).toHaveValue('aac-lc');
 await expect(page.locator('#existing')).toHaveValue('overwrite');
 await page.setViewportSize({width:760,height:780});
 await page.evaluate(()=>settingsFixture.setSession({state:'authenticated',region:'us',runtimeReady:true,arm64Migration:'recommended'}));
 await guide.locator('summary').click();
 await expect(guide.locator('ol')).toBeVisible();
 expect(await guide.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 await page.evaluate(()=>settingsFixture.setSession({state:'authenticated',region:'us',runtimeReady:true}));
 await expect(guide).toBeHidden();
 expect(await page.evaluate(keys=>Object.fromEntries(keys.map(k=>[k,localStorage.getItem(k)])),Object.keys(saved))).toEqual(saved);
 expect(await page.evaluate(()=>settingsFixture.calls.some(c=>c.method==='PUT'))).toBe(false);
});

test('appearance persists without saving download preferences and updates are opt-in',async({page},info)=>{
 await install(page);
 await expect(page.locator('#app-version')).toHaveText('1.1.0-beta.1');
 await expect(page.locator('#notice')).toBeEmpty();
 expect(await page.evaluate(()=>!!settingsFixture.finishCheck)).toBe(false);
 await expect(page.getByRole('radio',{name:'苹果红'})).toBeChecked();
 await page.getByRole('radio',{name:'冰蓝'}).check();
 await page.getByRole('radio',{name:'浅色'}).check();
 await expect(page.locator('body')).toHaveCSS('background-color','rgb(255, 255, 255)');
 expect(await page.evaluate(()=>settingsFixture.calls.some(c=>c.method==='PUT'))).toBe(false);
 await page.reload();
 await page.getByRole('button',{name:'设置与状态',exact:true}).click();
 await expect(page.getByRole('radio',{name:'浅色'})).toBeChecked();
 await expect(page.getByRole('radio',{name:'冰蓝'})).toBeChecked();
 await page.getByRole('radio',{name:'苹果红'}).check();
 expect(await page.evaluate(()=>settingsFixture.caption)).toBe('light');
 await page.mouse.move(0,0);
 await page.screenshot({path:info.outputPath('settings.png'),animations:'disabled'});
 const check=page.getByRole('button',{name:'检查更新'});
 const open=page.getByRole('button',{name:/查看发布页/});
 const version='1.1.0-beta.2';
 const x64='AppleMusicDownloader-'+version+'-Setup.exe';
 const arm64='AppleMusicDownloader-'+version+'-Setup-arm64.exe';
 for(const [result,copy] of [
   [{error:'limited'},'稍后再试'],
   [{version,installer:x64},'新版本 '+version+'，请下载 '+x64],
   [{version:null,installer:null},'当前架构暂无可用更新'],
   [{version,installer:arm64},'新版本 '+version+'，请下载 '+arm64]
 ]){
   await check.click();
   await expect(check).toBeDisabled();
   await expect(open).toBeHidden();
   await page.evaluate(v=>settingsFixture.finishCheck(v),result);
   await expect(page.locator('#update-message')).toContainText(copy);
   await expect(open).toBeVisible({visible:!!result.version});
 }
 await open.click();
 expect(await page.evaluate(()=>settingsFixture.opened)).toBe(true);
 await page.mouse.move(0,0);
 for(const width of [1280,760]){
   await page.setViewportSize({width,height:780});
   await expect(check).toBeInViewport();
   await page.screenshot({path:info.outputPath('light-'+width+'.png'),animations:'disabled'});
 }
 await page.getByRole('radio',{name:'深色'}).check();
 await expect(page.locator('body')).toHaveCSS('background-color','rgb(32, 32, 32)');
});

test('one click signs out, disables duplicate requests, and shows the signed-out state',async({page})=>{
 await install(page);
 const signOut=page.getByRole('button',{name:'退出登录',exact:true});
 await signOut.click();
 await expect(page.getByRole('button',{name:'正在退出…',exact:true})).toBeDisabled();
 await page.locator('#sign-out').evaluate(button=>button.onclick());
 expect(await page.evaluate(()=>window.settingsFixture.signOutCalls)).toBe(1);
 await page.evaluate(()=>window.settingsFixture.finishSignOut());
 await expect(page.locator('#account-state')).toHaveText('未登录');
 await expect(signOut).toBeHidden();
 await expect(page.locator('#sign-out-feedback')).toHaveText('已退出登录，下载记录和文件已保留。');
});

test('active downloads block sign out without changing the account state',async({page})=>{
 await install(page);
 await page.evaluate(()=>{window.settingsFixture.signOutError='job_active';});
 const signOut=page.getByRole('button',{name:'退出登录',exact:true});
 await signOut.click();
 await expect(page.locator('#sign-out-feedback')).toContainText('请先完成或取消队列中的下载任务');
 await expect(page.locator('#account-state')).toHaveText('已验证登录');
 await expect(signOut).toBeEnabled();
});

test('returning from settings after logout reloads home, then another login refreshes it again',async({page})=>{
 await install(page);
 await expect(page.getByRole('heading',{name:'原账号推荐',includeHidden:true})).toHaveCount(1);
 await page.getByRole('button',{name:'退出登录',exact:true}).click();
 await page.evaluate(()=>window.settingsFixture.finishSignOut());
 await expect(page.locator('#sign-out-feedback')).toContainText('已退出登录');
 await expect(page.getByRole('heading',{name:'原账号推荐',includeHidden:true})).toHaveCount(0);
 expect(await page.evaluate(()=>window.settingsFixture.calls.filter(call=>call.target.startsWith('/api/v1/catalog/home?')).length)).toBe(1);
 await page.getByRole('button',{name:'返回上一页',exact:true}).click();
 await expect(page.getByRole('heading',{name:'未登录推荐'})).toBeVisible();
 await page.evaluate(()=>{
  const f=window.settingsFixture;
  f.homeTitle='新账号推荐';
  f.setSession({state:'authenticated',region:'jp',runtimeReady:true});
 });
 await expect(page.getByRole('heading',{name:'新账号推荐'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'未登录推荐'})).toHaveCount(0);
 expect(await page.evaluate(()=>window.settingsFixture.calls
  .filter(call=>call.target.startsWith('/api/v1/catalog/home?'))
  .map(call=>new URL(call.target,'http://fixture').searchParams.get('region')))).toEqual(['us','us','jp']);
});

test('all settings dropdowns share native custom styling, including the open picker',async({page},info)=>{
 await page.setViewportSize({width:1280,height:900});await install(page);
 const appearances=await page.locator('#settings-view select').evaluateAll(controls=>controls.map(control=>({appearance:getComputedStyle(control).appearance,height:control.getBoundingClientRect().height,radius:getComputedStyle(control).borderRadius})));
 expect(appearances).toHaveLength(11);for(const style of appearances){expect(style).toEqual({appearance:'base-select',height:40,radius:'8px'});}
 await expect(page.locator('#region')).toHaveCSS('appearance','base-select');
 await expect(page.locator('#region')).toHaveCSS('height','34px');
 const quality=page.getByLabel('默认音质');await quality.click();await expect(page.locator('#quality:open')).toBeVisible();
 const picker=await quality.evaluate(control=>{const style=getComputedStyle(control,'::picker(select)');return {appearance:style.appearance,radius:style.borderRadius,padding:style.padding,background:style.backgroundColor};});
 expect(picker.appearance).toBe('base-select');expect(picker.radius).toBe('10px');expect(picker.padding).toBe('5px');expect(picker.background).toMatch(/41, 41, 45/);
 await page.screenshot({path:info.outputPath('settings-quality-open.png')});
 await quality.getByRole('option',{name:'AAC-LC',exact:true}).click();await expect(quality).toHaveValue('aac-lc');await expect(page.locator('#quality:open')).toHaveCount(0);
 expect(await page.evaluate(()=>window.settingsFixture.changes.filter(c=>c.id==='quality'))).toEqual([{id:'quality',value:'aac-lc'}]);
 expect(await page.evaluate(()=>window.settingsFixture.calls.filter(c=>c.method==='PUT'))).toEqual([]);
});

for(const target of ['aac-lc','flac','mp3']) test(`keyboard selection of ${target} supports Escape, focus and explicit save`,async({page})=>{
 await install(page);const quality=page.getByLabel('默认音质');await quality.focus();await page.keyboard.press('Space');await expect(page.locator('#quality:open')).toBeVisible();
 await page.keyboard.press('ArrowDown');await page.keyboard.press('Escape');await expect(quality).toBeFocused();await expect(quality).toHaveValue('alac');
 expect(await page.evaluate(()=>window.settingsFixture.changes)).toEqual([]);
 const steps=await quality.evaluate((select,value)=>[...select.options].findIndex(o=>o.value===value)-select.selectedIndex,target);
 expect(steps).toBeGreaterThan(0);
 await page.keyboard.press('Space');
 for(let i=0;i<steps;i++)await page.keyboard.press('ArrowDown');
 await page.keyboard.press('Enter');await expect(quality).toHaveValue(target);await expect(quality).toBeFocused();
 expect(await page.evaluate(()=>localStorage.getItem('native-v2-download-defaults'))).toBeNull();
 await page.getByRole('button',{name:'保存设置',exact:true}).click();await expect(page.locator('#notice')).toHaveText('设置已保存，下一个任务生效。');
 expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('native-v2-download-defaults')))).toEqual({quality:target,existing:'skip'});
 await page.reload();await expect(page.getByLabel('默认音质')).toHaveValue(target);
});

test('playlist tag choice explains overrides and restores the album default',async({page})=>{
 await install(page,{useSongInfoForPlaylist:false});
 const option=page.getByRole('checkbox',{name:'歌单保留原专辑标签和曲序'});
 await expect(option).not.toBeChecked();
 await expect(page.locator('#playlist-tag-hint')).toBeVisible();
 await option.check();
 await expect(page.locator('#playlist-tag-hint')).toBeHidden();
 await page.getByRole('button',{name:'保存设置',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.settingsFixture.preferences.useSongInfoForPlaylist)).toBe(true);
 await option.uncheck();
 await page.getByRole('button',{name:'恢复默认',exact:true}).click();
 await expect(option).toBeChecked();
});

test('friendly labels preserve the original API values and numeric sampling rate',async({page})=>{
 await install(page);
 await expect(page.getByLabel('元数据匹配地区').locator('option:checked')).toHaveText('自动 · 跟随账号地区');
 await expect(page.getByLabel('元数据语言').locator('option:checked')).toHaveText('自动 · 跟随歌曲语言');
 const choices=[['下载地区','us','美国'],['元数据语言','en-US','英语'],['歌词类型','syllable-lyrics','逐字歌词'],['歌词格式','ttml','TTML'],['封面格式','png','PNG'],['封面尺寸','3000x3000','3000 × 3000 px'],['ALAC 采样率上限','96000','96 kHz']];
 for(const [label,value,text]of choices){const control=page.getByLabel(label);await control.selectOption(value);await expect(control.locator('option:checked')).toHaveText(text);}
 await page.getByRole('button',{name:'保存设置',exact:true}).click();await expect(page.locator('#notice')).toContainText('设置已保存');
 expect(await page.evaluate(()=>window.settingsFixture.calls.find(c=>c.target==='/api/v1/settings/download'&&c.method==='PUT').body)).toEqual({...defaults,downloadRegion:'us',language:'en-US',lyricsType:'syllable-lyrics',lyricsFormat:'ttml',coverFormat:'png',coverSize:'3000x3000',alacMax:96000});
 await page.getByRole('button',{name:'恢复默认',exact:true}).click();await expect(page.getByLabel('ALAC 采样率上限').locator('option:checked')).toHaveText('192 kHz');await expect(page.getByLabel('下载地区').locator('option:checked')).toHaveText('自动');
});

test('Taiwan and Korea are selectable in the catalog and all region preferences',async({page})=>{
 await install(page);
 const catalog=page.getByLabel('目录地区');
 const settings=['下载地区','元数据匹配地区','歌词地区'].map(label=>page.getByLabel(label));
 const catalogValues=await catalog.locator('option').evaluateAll(options=>options.map(option=>option.value));
 for(const control of settings){
  expect(await control.locator('option').evaluateAll(options=>options.map(option=>option.value))).toEqual(['',...catalogValues]);
 }
 await expect(settings[0].locator('option:checked')).toHaveText('自动');
 await expect(settings[1].locator('option:checked')).toHaveText('自动 · 跟随账号地区');
 await expect(settings[2].locator('option:checked')).toHaveText('自动');
 for(const [value,text] of [['tw','台湾'],['kr','韩国']]){
  for(const control of [catalog,...settings]){
   await control.selectOption(value);
   await expect(control.locator('option:checked')).toHaveText(text);
  }
  await page.evaluate(()=>{window.settingsFixture.calls.length=0;});
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.settingsFixture.calls.find(c=>c.target==='/api/v1/settings/download'&&c.method==='PUT')?.body)).toEqual({
   ...defaults,downloadRegion:value,metadataRegion:value,lyricsRegion:value,
  });
 }
});

test('folder template can be composed, saved, reloaded and reset independently of the song filename',async({page})=>{
 await install(page,{songFileFormat:'{artist} - {title}'});
 const folder=page.getByRole('textbox',{name:'下载文件夹名称模板',exact:true});
 const builder=page.getByRole('group',{name:'下载文件夹名称模板'});
 await expect(folder).toHaveValue('');
 await folder.fill('年 - ');
 await folder.evaluate(input=>input.setSelectionRange(0,1));
 await builder.getByRole('button',{name:'年份',exact:true}).click();
 await folder.press('End');
 await builder.getByRole('button',{name:'专辑或歌单名',exact:true}).click();
 await expect(folder).toHaveValue('{year} - {album}');
 expect(await page.evaluate(()=>window.settingsFixture.calls.filter(c=>c.method==='PUT'))).toHaveLength(0);
 await page.getByRole('button',{name:'保存设置',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.settingsFixture.preferences.folderFormat)).toBe('{year} - {album}');
 await folder.fill('未保存的修改');
 await page.getByRole('button',{name:'刷新当前目录',exact:true}).click();
 await expect(folder).toHaveValue('{year} - {album}');
 await expect(page.getByLabel('单曲文件名模板')).toHaveValue('{artist} - {title}');
 await page.getByRole('button',{name:'恢复默认',exact:true}).click();
 await expect(folder).toHaveValue('');
});

test('folder template explains invalid fields and paths without saving partial settings',async({page})=>{
 await install(page);
 const folder=page.getByRole('textbox',{name:'下载文件夹名称模板',exact:true});
 for (const [value,message] of [['{track}','未知字段'],['../{album}','单个文件夹'],['...','单个文件夹'],['音'.repeat(86),'256 字节']]){
  await folder.fill(value);
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await expect(page.locator('#notice')).toContainText(message);
  expect(await folder.evaluate(input=>input.validationMessage)).toContain(message);
 }
 expect(await page.evaluate(()=>window.settingsFixture.calls.filter(c=>c.method==='PUT'))).toHaveLength(0);
 await folder.fill('{album}');
 await page.getByRole('button',{name:'保存设置',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.settingsFixture.preferences.folderFormat)).toBe('{album}');
});

test('existing custom values survive rendering, refresh and save',async({page})=>{
 await install(page,{language:'fr-CA',alacMax:88200,coverSize:'2000x2000'});
 await expect(page.getByLabel('元数据语言').locator('option:checked')).toHaveText('fr-CA');
 await page.getByRole('button',{name:'刷新当前目录',exact:true}).click();await expect(page.getByLabel('ALAC 采样率上限')).toHaveValue('88200');
 await page.getByRole('button',{name:'保存设置',exact:true}).click();await expect(page.locator('#notice')).toContainText('设置已保存');
 expect(await page.evaluate(()=>window.settingsFixture.preferences)).toEqual({...defaults,language:'fr-CA',alacMax:88200,coverSize:'2000x2000'});
});

for(const width of [390,760,1280])test(`native picker stays within the viewport at ${width}px`,async({page},info)=>{
 await page.setViewportSize({width,height:760});await install(page);
 const control=page.getByLabel('ALAC 采样率上限');await control.scrollIntoViewIfNeeded();await control.click();
 await expect(control.getByRole('option',{name:'44.1 kHz',exact:true})).toBeVisible();
 const layout=await control.evaluate(select=>({scrollWidth:document.documentElement.scrollWidth,width:innerWidth,height:innerHeight,rects:[...select.options].map(option=>{const r=option.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width};})}));
 expect(layout.scrollWidth).toBeLessThanOrEqual(width);for(const r of layout.rects){expect(r.width).toBeGreaterThan(100);expect(r.left).toBeGreaterThanOrEqual(0);expect(r.right).toBeLessThanOrEqual(width);expect(r.top).toBeGreaterThanOrEqual(0);expect(r.bottom).toBeLessThanOrEqual(layout.height);}
 await page.screenshot({path:info.outputPath(`settings-sampling-open-${width}.png`)});await page.keyboard.press('Escape');
});

test('forced-colors and reduced-motion modes retain visible keyboard focus',async({page})=>{
 await page.emulateMedia({forcedColors:'active',reducedMotion:'reduce'});await install(page);
 const control=page.getByLabel('默认音质');await page.keyboard.press('Tab');await control.focus();
 expect(await control.evaluate(select=>({width:getComputedStyle(select).outlineWidth,style:getComputedStyle(select).outlineStyle,adjust:getComputedStyle(select).forcedColorAdjust}))).toEqual({width:'2px',style:'solid',adjust:'auto'});
 await page.keyboard.press('Space');await expect(page.locator('#quality:open')).toBeVisible();await page.keyboard.press('Escape');await expect(control).toBeFocused();
});
