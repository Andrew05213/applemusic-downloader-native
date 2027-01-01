'use strict';
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..');
function assertStartupTrace(events,version){
 const stages=events.map(event=>event.stage);
 const prefix=['entry','ready','single_instance','cache','windows','load_pages'];
 assert.deepEqual(stages.slice(0,prefix.length),prefix);
 // Page loads race service startup. The shell needs the splash and the
 // control service, but the runtime may become ready before or after reveal.
 const tail=stages.slice(prefix.length);
 assert.ok(events.every((event,i)=>event.outcome===(i===0?'begin':'reached')));
 if(version==='1.0.5'){
  assert.deepEqual(tail,['splash_visible','main_visible']);
  return;
 }
 assert.deepEqual([...tail].sort(),['main_visible','runtime_ready','service_ready','splash_visible']);
 assert.ok(tail.indexOf('splash_visible')<tail.indexOf('main_visible'));
 assert.ok(tail.indexOf('service_ready')<tail.indexOf('main_visible'));
 assert.ok(tail.indexOf('service_ready')<tail.indexOf('runtime_ready'));
}
function offlineSession(state){
 assert.equal(state.native,true);
 assert.equal(state.runtime.phase,'ready');
 assert.equal(state.runtime.sessionVerified,false);
 assert.equal(state.session.state,'needs_login');
 assert.ok(['whpx','tcg'].includes(state.runtime.accelerator));
 return {accelerator:state.runtime.accelerator,runtimePhase:state.runtime.phase,sessionState:state.session.state};
}
function offlineStartupState(state,architecture){
 assert.equal(state.runtime.guestMachine,architecture==='arm64'?'aarch64':'x86_64');
 return {guestMachine:state.runtime.guestMachine,...offlineSession(state)};
}
// Only disposable migration jobs exercise the real default Windows profile.
// Save preferences through the installed app, then read them back on both reinstalls.
async function switchProfile(owner,seed,legacy=false){
 const result=await owner.evaluate(async ({seed,legacy})=>{
  const api=window.nativeDesktop.api;
  const key='native-v2-download-defaults';
  if(seed){
   const {settings}=await api('/api/v1/settings/download');
   await api('/api/v1/settings/download',{method:'PUT',body:{...settings,language:'fr-CA'}});
   await api('/api/v1/settings/download-concurrency',{method:'PUT',body:{downloadConcurrency:2}});
   localStorage.setItem(key,JSON.stringify({quality:'flac',existing:'fail'}));
  }
  const prefs=await api('/api/v1/settings/download');
  const parallel=await api('/api/v1/settings/download-concurrency');
  // Use the job list route shipped in each renderer.
  const jobs=await api(legacy?'/api/v1/jobs?limit=30':'/api/v1/jobs?limit=30&summary=true');
  const state=await api('/api/native/state');
  return {settings:prefs.overridden && prefs.settings.language==='fr-CA' &&
    parallel.overridden && parallel.downloadConcurrency===2,
   defaults:JSON.parse(localStorage.getItem(key)||'null'),directory:state.downloadDirectory,
   history:(jobs.jobs || []).some(job=>job.id==='woa-history' && job.status==='succeeded')};
 },{seed,legacy});
 assert.equal(result.settings,true);
 assert.deepEqual(result.defaults,{quality:'flac',existing:'fail'});
 if(!seed){
  assert.equal(result.history,true);
  assert.equal(result.directory,path.join(require('node:os').tmpdir(),'downloads'));
 }
 return seed?'seeded':'restored';
}
// Both pinned x64 releases predate guestMachine. Never infer it for the target.
function legacyStartupState(state,bundle){
 assert.equal(bundle.architecture,undefined);
 assert.equal(bundle.qemu,'qemu/qemu-system-x86_64.exe');
 assert.equal(state.runtime.guestMachine,undefined);
 return {guestMachine:'x86_64',...offlineSession(state)};
}

async function upgradeAppearance(owner,seed,sourceVersion){
 // A narrow window collapses the sidebar regardless of the saved preference.
 await owner.emulateMedia({reducedMotion:'reduce'});
 await owner.waitForFunction(()=>document.getElementById('nav-toggle')?.disabled===false);
 const from105=sourceVersion==='1.0.5';
 const values=await owner.evaluate(({seed,from105})=>{
  const light=document.querySelector('input[name="appearance"][value="light"]');
  const ice=document.querySelector('input[name="accent"][value="ice"]');
  // Exercise the released renderer's change handlers. The target is read-only.
  const sidebar=document.getElementById('nav-toggle');
  const motion=document.getElementById('auto-motion-cover');
  if(seed){
   sidebar.click();
   if(!from105){light.click();ice.click();motion.click();}
  }
  const {theme,accent}=document.documentElement.dataset;
  return {theme,accent,light:light?.checked,ice:ice?.checked,
   dark:document.querySelector('input[name="appearance"][value="dark"]')?.checked,
   red:document.querySelector('input[name="accent"][value="red"]')?.checked,
   savedTheme:localStorage.getItem('native-v2-theme'),savedAccent:localStorage.getItem('native-v2-accent'),
   sidebar:sidebar.getAttribute('aria-expanded'),savedSidebar:localStorage.getItem('native-v2-sidebar'),
   motion:motion?.checked,savedMotion:localStorage.getItem('native-motion-covers'),
   quality:document.getElementById('quality').value,existing:document.getElementById('existing').value};
 },{seed,from105});
 assert.equal(values.sidebar,'false');
 assert.equal(values.savedSidebar,'collapsed');
 if(from105){
  // 1.0.5 only offered a sidebar preference. The new controls must inherit defaults.
  assert.deepEqual([values.savedTheme,values.savedAccent,values.savedMotion],[null,null,null]);
  if(!seed)assert.deepEqual([values.theme,values.accent,values.dark,values.red,values.motion],
   ['dark','red',true,true,true]);
 }else{
  assert.deepEqual([values.theme,values.accent,values.light,values.ice,values.motion],
   ['light','ice',true,true,false]);
  assert.deepEqual([values.savedTheme,values.savedAccent,values.savedMotion],['light','ice','off']);
 }
 if(!seed){
  assert.equal(values.quality,'flac');
  assert.equal(values.existing,'fail');
 }
 return seed?'seeded':'restored';
}

async function main(){
 const { _electron:electron }=require('playwright');
 const {expect}=require('@playwright/test');
 const [executable,manifest,mode,option,device]=process.argv.slice(2);
 const upgrading=device==='--woa-x64-upgrade';
 const switching=upgrading || device==='--woa-switch';
 const onDevice=device==='--woa-device'||switching;
 const historical=switching && process.env.GITHUB_JOB==='woa-history';
 const x64Source=(upgrading || historical) && process.env.WOA_CHECK==='seeded'?require('./woa-history.cjs'):null;
 const legacy=!!x64Source;
 if(switching){
  if(upgrading){
   assert.equal(process.env.GITHUB_JOB,'woa-x64-upgrade');
   require('./woa-history.cjs').pin(process.env.WOA_HISTORY_VERSION);
  }else assert.ok(historical || process.env.GITHUB_JOB==='woa-switch');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ARCH,upgrading?'X64':'ARM64');
  assert.equal(process.env.RUNNER_OS,'Windows');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.ok(['seeded','restored'].includes(process.env.WOA_CHECK));
 }
 if(onDevice){
  assert.equal(option,'--startup-only');
  assert.equal(process.arch,upgrading?'x64':'arm64');
 }
 const bundle=JSON.parse(fs.readFileSync(manifest,'utf8'));
 assert.equal(bundle.isolated,true);
 const startupOnly=option==='--startup-only';
 if(startupOnly){
  assert.equal(mode,'--packaged');
  assert.ok(['x64','arm64'].includes(process.arch));
  assert.equal(bundle.controlProtocol,1);
  if(legacy)assert.equal(bundle.architecture,undefined);
  else if(switching && !historical && !upgrading)assert.ok(['amd64','arm64'].includes(bundle.architecture));
  else assert.equal(bundle.architecture,process.arch==='x64'?'amd64':process.arch);
 }
 const x64Switch=!upgrading && (legacy || (switching && bundle.architecture==='amd64'));
 const temp=require('node:os').tmpdir();
 const profile=switching ? path.join(process.env.APPDATA,'AppleMusicDownloader-v2-test') : onDevice ? path.join(temp,'profile') : startupOnly ? fs.mkdtempSync(path.join(temp,'profile-')) : path.join(root,'.tmp-v2-native','electron-'+crypto.randomUUID());
 if(onDevice){
  // Both installed versions must use the disposable profile created by the same run.
  assert.equal(fs.readFileSync(path.join(profile,'.native-fixture'),'utf8'),'synthetic-only\n');
 }else{
  fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'.native-fixture'),'synthetic-only\n');
 }
 // Synthetic prior failure only; no Apple provisioning/authentication attempt.
 const {DiagnosticJournal}=require('../../electron/native-diagnostics');
 const synthetic=[
  {traceId:'c'.repeat(32),seq:1,attempt:1,at:Date.now()-3000,stage:'adi_provision_finish',outcome:'failed',code:'native_adi_body_empty',httpStatus:200},
  {traceId:'c'.repeat(32),seq:2,attempt:2,at:Date.now()-2000,stage:'music_storefront',outcome:'failed',code:'native_music_developer_rejected',httpStatus:401,appleErrorCode:'40100'},
  {traceId:'c'.repeat(32),seq:3,attempt:3,at:Date.now()-1000,stage:'music_storefront',outcome:'failed',code:'native_music_user_rejected',httpStatus:403,appleErrorCode:'40300'},
  {traceId:'c'.repeat(32),seq:4,attempt:4,at:Date.now()-500,stage:'device_login',outcome:'failed',code:'native_login_store_response_failed',exitCode:1,storeResponseType:0,storeErrorCode:10,storeExternalErrorCode:-20101},
  {traceId:'c'.repeat(32),seq:5,attempt:5,at:Date.now()-300,stage:'device_login',outcome:'waiting',loginEvent:'dialog_other'},
  {traceId:'c'.repeat(32),seq:6,attempt:5,at:Date.now()-200,stage:'device_login',outcome:'waiting',loginEvent:'dialog_unhandled'},
  {traceId:'c'.repeat(32),seq:7,attempt:5,at:Date.now(),stage:'device_login',outcome:'failed',code:'native_login_failed'}
 ];
 if(!startupOnly)new DiagnosticJournal(path.join(profile,'auth-diagnostics.json')).observe({diagnostics:{events:synthetic}});
 const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:process.env.TEMP,TMP:process.env.TMP,PATH:'',LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA};
 if(startupOnly&&!switching)Object.assign(env,{APPDATA:profile,LOCALAPPDATA:profile});
 const startedAt=Date.now();
 const app=await electron.launch({executablePath:executable,args:[...(mode==='--packaged'?[]:[path.join(root,'src/main/native-main.js')]),'--native-manifest',path.resolve(manifest),...(switching?[]:['--native-fixture-profile',profile])],env,timeout:30000});
 let exited=false;app.on('close',()=>{exited=true;});
 const evidence={scope:'real-electron-native-entry-isolated',realAccountsUsed:0,mediaRequestsAttempted:0};
 if(switching)evidence.checkpoint='identity';
 try{
  if(startupOnly){
   // Playwright may attach after the short splash. Check it in the main process trace below.
   await expect.poll(()=>app.windows().some(win=>win.url().endsWith('/native-index.html')),{timeout:30000}).toBe(true);
  }
  if(mode==='--packaged'){
   const identity=await app.evaluate(({app})=>({packaged:app.isPackaged,version:app.getVersion(),name:app.getName(),
    profile:app.getPath('userData'),electron:process.versions.electron,path:app.getAppPath(),arch:process.arch}));
   assert.equal(identity.packaged,true);
   const expectedVersion=onDevice
    ? JSON.parse(fs.readFileSync(path.join(path.dirname(executable),'resources/native-package.json'),'utf8')).version
    : require('../../package.json').version;
   assert.equal(identity.version,expectedVersion);
   if(legacy){
    assert.equal(identity.version,process.env.WOA_HISTORY_VERSION);
    x64Source.pin(identity.version);
   }
   // Both packaging jobs launch the configured product EXE. The x64 smoke
   // runs in a minimal fixture without the builder's transitive dependencies.
   assert.equal(identity.name,path.basename(executable,'.exe'));
   if(switching)assert.equal(fs.realpathSync.native(identity.profile),fs.realpathSync.native(profile));
   else assert.equal(path.resolve(identity.profile),path.resolve(profile));
   assert.equal(identity.electron,'45.0.0');
   assert.ok(identity.path.endsWith('app.asar'));
   if(startupOnly){
    assert.equal(identity.arch,x64Switch?'x64':process.arch);
    assert.equal(path.relative(path.dirname(executable),identity.path),path.join('resources','app.asar'));
   }
   evidence.packagedIdentityVerified=true;
   evidence.localVersion=identity.version;
   evidence.productName=identity.name;
   evidence.isolatedProfileVerified=true;
   evidence.electronArchitecture=identity.arch;
  }
  if(!startupOnly){
   const startupDeadline=Date.now()+10000;let splash;
   while(Date.now()<startupDeadline){splash=app.windows().find(win=>win.url().endsWith('/native-startup.html'));if(splash)break;await new Promise(resolve=>setTimeout(resolve,100));}
   assert.ok(splash,'missing startup screen');
   const initial=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(win=>({url:win.webContents.getURL(),visible:win.isVisible(),fullscreen:win.isFullScreen(),maximized:win.isMaximized(),resizable:win.isResizable(),bounds:win.getBounds()})));
   assert.equal(initial.find(win=>win.url.endsWith('/native-index.html')).visible,false);
   const startupWindow=initial.find(win=>win.url.endsWith('/native-startup.html'));
   evidence.startupBounds=startupWindow.bounds;
   assert.equal(startupWindow.fullscreen,false);assert.equal(startupWindow.maximized,false);assert.equal(startupWindow.resizable,true);
   // Windows non-client/DPI rounding can add two DIP to the requested bounds.
   // Fullscreen/maximized checks above remain strict.
   assert.ok(startupWindow.bounds.width>=760&&startupWindow.bounds.width<=1102,JSON.stringify(startupWindow));
   assert.ok(startupWindow.bounds.height>=560&&startupWindow.bounds.height<=722,JSON.stringify(startupWindow));
   assert.equal(initial.some(win=>win.url.endsWith('/native-login.html')),false);
   await app.evaluate(({app})=>app.emit('second-instance'));
   assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(win=>win.webContents.getURL().endsWith('/native-index.html')).isVisible()),false);
   await splash.locator('#startup-logo').waitFor({state:'visible'});
   assert.equal(await splash.locator('button:visible,input').count(),0);
   await splash.screenshot({path:path.join(profile,'startup.png')});
   evidence.windowedLogoStartupVerified=true;evidence.startupBounds=startupWindow.bounds;evidence.mainHiddenUntilStartupReady=true;
   if(mode==='--close-startup'){
     const closed=app.waitForEvent('close',{timeout:20000});
     await splash.close();await closed;
     evidence.startupCloseExits=true;evidence.passed=true;return;
   }
  }
  if(switching)evidence.checkpoint='control';
  const preparingOwner=app.windows().find(win=>win.url().endsWith('/native-index.html'));
  await preparingOwner.waitForFunction(()=>typeof window.nativeDesktop?.api==='function');
  const preparingState=await preparingOwner.evaluate(()=>window.nativeDesktop.api('/api/native/state'));
  // Current x64 guest boot is verified separately on a native x64 host.
  if(switching){
   evidence.checkpoint='profile';
   evidence.profileCheck=await switchProfile(preparingOwner,process.env.WOA_CHECK==='seeded',legacy);
  }
  if(x64Switch){
   evidence.scope=x64Source?.scope || 'installed-x64-profile-on-woa';
   const until=Date.now()+90000;
   while(Date.now()<until){
    const current=await preparingOwner.evaluate(()=>window.nativeDesktop.api('/api/native/state'));
    if(['ready','failed'].includes(current.runtime.phase)){
     assert.equal(current.native,true);
     assert.equal(current.runtime.sessionVerified,false);
     if(legacy && current.runtime.phase==='ready')assert.equal(current.session.state,'needs_login');
     else if(current.runtime.phase==='ready')offlineStartupState(current,'amd64');
     else assert.equal(current.session.state,'unverified');
     evidence.switchRuntime=require('../../electron/native-diagnostics').safeRuntime(current.runtime);
     evidence.sessionState=current.session.state;
     // The pinned release predates the migration guide and guestMachine.
     if(legacy){evidence.passed=true;return;}
     evidence.checkpoint='migration';
     const hint=current.runtime.phase==='ready'?'recommended':'guest_failed';
     // The API may report the failure before the next desktop state poll.
     await preparingOwner.waitForFunction(expected=>{
      const guide=document.getElementById('arm64-migration');
      return guide && !guide.hidden && guide.dataset.hint===expected &&
       (expected!=='guest_failed'||guide.open) && guide.textContent.includes('-Setup-arm64.exe');
     },hint,{polling:100,timeout:15000});
     evidence.arm64Migration=hint;
     if(process.env.WOA_CHECK==='seeded'){
      evidence.checkpoint='updates';
      evidence.updates=await require('./woa-updates.cjs').checkUpdates(app,preparingOwner,
        {arch:evidence.electronArchitecture,version:evidence.localVersion});
     }
     evidence.passed=true;
     return;
    }
    await new Promise(resolve=>setTimeout(resolve,250));
   }
   throw Error('missing x64 runtime state');
  }
  assert.ok(['stopped','starting','ready'].includes(preparingState.runtime.phase),JSON.stringify(preparingState.runtime));
  evidence.controlAPIElapsedMs=Date.now()-startedAt;
  if(switching)evidence.checkpoint='login_window';
  const deadline=Date.now()+90000;let login;
  while(Date.now()<deadline){
   login=app.windows().find(win=>win.url().endsWith('/native-login.html'));
   if(login)break;
   await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.ok(login,'missing automatic login window');
  if(switching)evidence.checkpoint='startup_trace';
  const owner=app.windows().find(win=>win.url().endsWith('/native-index.html'));assert.ok(owner);
  evidence.automaticLoginElapsedMs=Date.now()-startedAt;
  assert.equal(app.windows().some(win=>win.url().endsWith('/native-startup.html')),false);
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(win=>win.webContents.getURL().endsWith('/native-index.html')).isVisible()),true);
  const milestones=fs.readFileSync(path.join(profile,'desktop-startup.log'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  // The Windows launcher tracked by Playwright need not be the Electron main process.
  const mainPid=await app.evaluate(()=>process.pid);
  assert.ok(Number.isSafeInteger(mainPid)&&mainPid>0);
  const own=milestones.filter(event=>event.pid===mainPid);
  assertStartupTrace(own,legacy ? evidence.localVersion : undefined);
  evidence.visibleMainAndStartupTraceVerified=true;
  if(startupOnly){
   // Observe the real preload, service and guest before any simulated UI interaction.
   const state=await owner.evaluate(()=>window.nativeDesktop.api('/api/native/state'));
   Object.assign(evidence,legacy ? legacyStartupState(state,bundle) : offlineStartupState(state,bundle.architecture));
   evidence.acceleratorFallback=state.runtime.acceleratorFallback||null;
   await login.locator('#login-email').waitFor({state:'visible'});
   if(upgrading){
    evidence.checkpoint='appearance';
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()
      .find(w=>w.webContents.getURL().endsWith('/native-index.html')).setContentSize(1100,760));
    evidence.appearanceCheck=await upgradeAppearance(owner,legacy,process.env.WOA_HISTORY_VERSION);
    if(!legacy && process.env.WOA_HISTORY_VERSION==='1.0.5')evidence.newAppearanceDefaults=true;
   }
   if(!legacy && (switching || process.env.GITHUB_JOB==='woa-x64-guest')){
    assert.equal(await owner.evaluate(async()=>{
     const state=await window.nativeDesktop.getState();
     return !state.arm64Migration && document.getElementById('arm64-migration')?.hidden===true;
    }),true);
   }
   if(switching)evidence.switchRuntime=require('../../electron/native-diagnostics').safeRuntime(state.runtime);
   const job=process.env.GITHUB_JOB;
   if(job==='woa-stable' || job==='woa-x64-guest' || (job==='woa-stability' && process.env.WOA_CYCLE==='1') ||
      (switching && job==='woa-switch' && process.env.WOA_CHECK==='seeded')){
    evidence.checkpoint='updates';
    evidence.updates=await require('./woa-updates.cjs').checkUpdates(app,owner,
      {arch:evidence.electronArchitecture,version:evidence.localVersion});
   }
   if(job==='woa-stability' && process.env.WOA_CYCLE==='10'){
    evidence.soak=await require('./woa-soak.cjs').soak(owner,executable,manifest,offlineStartupState);
   }
   evidence.startupOnly=true;
   evidence.automaticUnifiedLogin=true;
   evidence.passed=true;
   return;
  }
  await owner.getByRole('button',{name:'设置与状态',exact:true}).click();await owner.getByRole('button',{name:'登录',exact:true}).click();
  assert.equal(app.windows().filter(win=>win.url().endsWith('/native-login.html')).length,1);
  assert.equal(await owner.locator('iframe,webview').count(),0);assert.equal(await owner.locator('#concurrency').inputValue(),'3');
  assert.equal(await owner.locator('#quality').inputValue(),'alac');evidence.defaultALACVerified=true;
  // Resize the real packaged owner, not a replacement HTML fixture. The icon
  // rail and the content must share one width at either side of the breakpoint.
  const ownerSize=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/native-index.html')).getContentSize());
  await owner.emulateMedia({reducedMotion:'reduce'});
  const resizeOwner=async width=>{
    await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/native-index.html')).setContentSize(width,760),width);
    await expect(owner.locator('#nav-toggle')).toHaveAttribute('aria-expanded',String(width>900));
    const bounds=await owner.evaluate(()=>{
      const side=document.querySelector('#sidebar').getBoundingClientRect(),content=document.querySelector('.native-content').getBoundingClientRect();
      return {width:side.width,noOverlap:content.left>=side.right,iconBounds:[...document.querySelectorAll('[data-view="settings"] svg path')].map(p=>{const r=p.getBBox();return {x:r.x,y:r.y,right:r.x+r.width,bottom:r.y+r.height};})};
    });
    assert.equal(bounds.width,width>900?244:64);assert.equal(bounds.noOverlap,true);
    for(const b of bounds.iconBounds)assert.ok(b.x>=1&&b.y>=1&&b.right<=23&&b.bottom<=23);
  };
  await resizeOwner(888);
  await owner.screenshot({path:path.join(profile,'narrow-settings.png')});
  await resizeOwner(901);await resizeOwner(900);await resizeOwner(1100);
  await owner.screenshot({path:path.join(profile,'wide-settings.png')});
  await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/native-index.html')).setContentSize(...size),ownerSize);
  evidence.packagedResponsiveSidebarAndSettingsIconVerified=true;
  // Device-only entry: this smoke intentionally stops before any login.
  assert.equal(await login.locator('#verification-method,#sms-fields,#sms-send').count(),0);
  assert.equal(await login.locator('#login-email').count(),1);
  assert.equal(await login.locator('#login-password').count(),1);
  assert.equal(await login.locator('iframe,webview').count(),0);
  evidence.deviceOnlyEntryVerified=true;
  const phoneCountry=login.locator('#account-fields [aria-label="国家/地区区号"]');
  await expect(phoneCountry).toHaveValue('+86');
  await login.locator('#login-email').fill('10000000000');
  await expect(login.locator('#account-fields .account-phone-hint')).toContainText('+8610000000000');
  await login.locator('#login-email').fill('+8610000000000');
  await expect(phoneCountry).toBeDisabled();
  await expect(login.locator('#account-fields .account-phone-hint')).toHaveText('号码已带国际区号，不会重复添加。');
  await login.locator('#login-email').fill('fixture@example.invalid');
  await expect(login.locator('#account-fields .account-phone-options')).toBeHidden();
  await login.locator('#login-email').fill('');
  evidence.packagedPhoneCountryControlVerified=true;
  // Only the private UI transport is substituted. Packaged preload, owner
  // checks, validators and rendering remain production code.
  await app.evaluate(({app})=>{
    const Service=process.mainModule.require(app.getAppPath()+'/electron/native-service.js').NativeService;
    const original=Service.prototype.api;
    global.__authFixture={q:null,answers:[]};
    Service.prototype.api=async function(target,options={}){
      if(target==='/api/native/interaction'){
        if(options.method==='POST'){global.__authFixture.answers.push(structuredClone(options.body));global.__authFixture.q=null;return {accepted:true};}
        return {interaction:global.__authFixture.q};
      }
      return original.call(this,target,options);
    };
  });
  const baseInteraction={protocolVersion:1,scope:'d'.repeat(32),attemptId:'18446744073709551615',requestId:'9007199254740993',expiresAfterMs:120000,kind:1,unsupported:0,textTruncated:false,title:'PRIVATE_APPLE_TITLE',message:'<img src=x onerror=PRIVATE_SCRIPT()>',buttons:[{id:'18446744073709551614',label:'使用现有账户',role:1,enabled:true,unsupported:0}],fields:[]};
  const setPrompt=async q=>{await app.evaluate((_electron,q)=>{global.__authFixture.q=q;},q);await expect(login.locator('#interaction-title')).toHaveText(({1:'选择登录方式',2:'Apple 账户验证未通过',3:'Apple 账户验证',4:'确认账户信息',5:'输入设备验证码',6:'暂不支持此验证步骤'})[q.kind]);};
  await setPrompt(baseInteraction);
  await expect(login.locator('#interaction-message')).toContainText(baseInteraction.message);
  assert.equal(await login.locator('#interaction-message img').count(),0);
  await assert.rejects(()=>owner.evaluate(()=>window.nativeDesktop.getInteraction()),/native_sender_rejected/);
  await assert.rejects(()=>owner.evaluate(()=>window.nativeDesktop.api('/api/native/interaction')),/native_api_rejected/);
  await assert.rejects(()=>login.evaluate(()=>window.nativeDesktop.answerInteraction({protocolVersion:1})),/native_interaction_rejected/);
  await login.getByRole('button',{name:'使用现有账户',exact:true}).click();
  const credentialPrompt={...baseInteraction,requestId:'9007199254740994',kind:4,title:'输入账户信息',buttons:[{...baseInteraction.buttons[0],label:'继续验证',role:2}],fields:[{id:'1',label:'Apple 账户',type:7,required:true,minBytes:1,maxBytes:512,digitsOnly:false},{id:'2',label:'密码',type:2,required:true,minBytes:1,maxBytes:4096,digitsOnly:false}]};
  await setPrompt(credentialPrompt);
  await login.locator('#interaction-fields input[data-field-id="1"]').fill('fixture@example.invalid');
  await login.locator('#interaction-fields input[data-field-id="2"]').fill('PRIVATE_PASSWORD');
  assert.equal(await login.locator('#interaction-fields input[data-field-id="2"]').getAttribute('type'),'password');
  await login.screenshot({path:path.join(profile,'auth-interaction-credentials.png')});
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(await login.locator('#interaction-fields input[data-field-id="2"]').inputValue(),'PRIVATE_PASSWORD','polling replaced user input');
  await login.getByRole('button',{name:'继续',exact:true}).click();
  const codePrompt={...baseInteraction,requestId:'9007199254740995',kind:5,title:'输入设备验证码',buttons:[{...baseInteraction.buttons[0],label:'确认验证码',role:2}],fields:[{id:'3',label:'验证码',type:5,required:true,minBytes:6,maxBytes:6,digitsOnly:true}]};
  await setPrompt(codePrompt);await login.locator('#interaction-fields input').fill('12');
  await login.getByRole('button',{name:'验证',exact:true}).click();
  await expect(login.locator('#interaction-error')).toHaveText('请按字段要求完成输入。');
  await login.locator('#interaction-fields input').fill('123456');await login.getByRole('button',{name:'验证',exact:true}).click();
  await setPrompt({...baseInteraction,requestId:'9007199254740996',kind:2,title:'Check the account information you entered and try again.',buttons:[{...baseInteraction.buttons[0],label:'Retry',role:4},{id:'9007199254740999',label:'Cancel',role:3,enabled:true,unsupported:0}]});
  assert.equal(await login.getByRole('button',{name:'取消登录',exact:true}).count(),1);
  await expect(login.locator('.login-actions')).toBeHidden();
  await expect(login.locator('#interaction-message')).toContainText('请检查输入的 Apple 账户信息，然后重新输入。');
  await expect(login.locator('#interaction-message')).toContainText(baseInteraction.message);
  assert.equal(await login.locator('#interaction-message img').count(),0);
  await login.screenshot({path:path.join(profile,'auth-failure-chinese.png')});
  await login.getByRole('button',{name:'重新输入',exact:true}).click();
  await setPrompt({...baseInteraction,requestId:'9007199254740997',kind:6,unsupported:2,title:'暂不支持的步骤'});
  await expect(login.locator('#interaction-note')).toContainText('暂不支持');
  assert.equal(await login.getByRole('button',{name:'使用现有账户',exact:true}).count(),0);
  await login.getByRole('button',{name:'关闭提示',exact:true}).click();
  await setPrompt({...baseInteraction,requestId:'9007199254740998',title:'取消测试'});
  await login.getByRole('button',{name:'取消登录',exact:true}).click();
  await expect(login.locator('#auth-interaction')).toBeHidden();
  const responses=await app.evaluate(()=>global.__authFixture.answers);
  assert.equal(responses.length,6);assert.equal(responses[0].attemptId,baseInteraction.attemptId);assert.equal(responses[1].values[1].value,'PRIVATE_PASSWORD');assert.equal(responses[2].values[0].value,'123456');assert.equal(responses[4].disposition,3);assert.equal(responses[5].disposition,2);
  assert.equal(await login.locator('#interaction-fields input').count(),0);
  evidence.nativeInteractionCredentialsCodeRetryCancelUnsupportedVerified=true;
  assert.equal(await login.locator('#login-error').textContent(),'登录未完成，请导出诊断后重试。');
  await login.getByRole('button',{name:'暂不登录'}).click();await new Promise(resolve=>setTimeout(resolve,2500));assert.equal(app.windows().filter(win=>win.url().endsWith('/native-login.html')).length,0);
  // Exercise the packaged discovery route with network deliberately disabled.
  // An isolated backend must reject the request, not fall back to the charts.
  assert.equal(await owner.getByRole('button',{name:'排行榜',exact:true}).count(),0);
  const discoverResult=await owner.evaluate(async()=>{try{await window.nativeDesktop.api('/api/v1/catalog/discover?region=cn');return 'unexpected_success';}catch(error){return error.message;}});
  assert.match(discoverResult,/native_runtime_isolated/);
  await owner.getByRole('button',{name:'新发现',exact:true}).click();
  await expect(owner.locator('#page-title')).toHaveText('新发现');
  await expect(owner.getByRole('button',{name:'重新载入',exact:true})).toBeVisible();
  evidence.discoveryEntryAndIsolatedRouteVerified=true;
  await owner.getByRole('button',{name:'设置与状态',exact:true}).click();
  if(process.env.AMDL_STREAM_OUTPUT){
    // Exercise the adapter shipped inside the extracted ASAR with generated
    // sine-wave AAC only. This does not authenticate or request Apple media.
    const folder=path.resolve(process.env.AMDL_STREAM_OUTPUT),receipt=JSON.parse(fs.readFileSync(path.join(folder,'receipt.json')));
    const chunks=Object.fromEntries(['init',...receipt.stream.segments.map((_,i)=>'segment/'+i)].map(key=>[key,fs.readFileSync(path.join(folder,key==='init'?'init.mp4':`segment-${key.split('/')[1]}.m4s`)).toString('base64')]));
    const result=await owner.evaluate(async({receipt,chunks})=>{
      if(typeof window.nativeDesktop.playbackChunk!=='function'||typeof window.nativeDesktop.cancelPlaybackChunks!=='function')throw Error('packaged_stream_ipc_missing');
      const audio=document.createElement('audio');audio.muted=true;document.body.append(audio);const calls=[];let failed;
      const player=new NativeSegmentPlayer(audio,receipt,{playbackChunk:async path=>{const key=path.slice(receipt.streamPath.length+1);calls.push(key);return Uint8Array.from(atob(chunks[key]),c=>c.charCodeAt(0));},cancelPlaybackChunks:async()=>{}},error=>{failed=error;});
      const wait=async check=>{const started=Date.now();while(!check()){if(failed)throw failed;if(Date.now()-started>5000)throw Error('packaged_stream_fixture_timeout');await new Promise(resolve=>setTimeout(resolve,20));}};
      try{await player.start();await wait(()=>audio.currentTime>.1);audio.currentTime=32;await wait(()=>audio.currentTime>32.1);return {aac:true,directSeek:calls.includes('segment/16'),intermediateSkipped:!calls.includes('segment/13')};}
      finally{player.dispose();audio.pause();audio.removeAttribute('src');audio.load();audio.remove();}
    },{receipt,chunks});
    assert.deepEqual(result,{aac:true,directSeek:true,intermediateSkipped:true});evidence.packagedRendererAACFixture=result;
  }
  // Exercise actual packaged preload -> owner-checked IPC -> Windows service
  // persistence, substituting only the OS picker response in this fixture.
  const originalDirectory=await owner.evaluate(async()=>(await window.nativeDesktop.api('/api/native/state')).downloadDirectory);
  await app.evaluate(({dialog})=>{dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});});
  await owner.getByRole('button',{name:'选择文件夹',exact:true}).click();
  await expect(owner.locator('#choose-download-directory')).toBeEnabled();
  assert.equal(await owner.locator('#download-directory').textContent(),originalDirectory);
  const selectedDirectory=path.join(profile,'测试下载目录');fs.mkdirSync(selectedDirectory);
  await app.evaluate(({dialog},directory)=>{dialog.showOpenDialog=async(_owner,options)=>{
    if(options.title!=='选择下载目录'||!options.properties.includes('openDirectory'))throw Error('fixture_picker_invalid');
    return {canceled:false,filePaths:[directory]};
  };},selectedDirectory);
  await owner.getByRole('button',{name:'选择文件夹',exact:true}).click();
  await expect(owner.locator('#directory-feedback')).toContainText('新任务生效');
  assert.equal(await owner.locator('#download-directory').textContent(),selectedDirectory);
  assert.equal(await owner.evaluate(async()=>(await window.nativeDesktop.api('/api/native/state')).downloadDirectory),selectedDirectory);
  await owner.getByRole('button',{name:'下载任务',exact:true}).click();
  await owner.getByRole('button',{name:'设置与状态',exact:true}).click();
  await expect(owner.locator('#download-directory')).toHaveText(selectedDirectory);
  assert.deepEqual(fs.readdirSync(selectedDirectory),[],'writeability probe was not removed');
  evidence.downloadDirectoryCancelAndSaveVerified=true;evidence.directoryIPCAndServiceVerified=true;
  const exportedFile=path.join(profile,'exported-diagnostics.txt');
  await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},exportedFile);
  await owner.getByRole('button',{name:'导出诊断',exact:true}).click();
  const exportDeadline=Date.now()+10000;while(!fs.existsSync(exportedFile)&&Date.now()<exportDeadline)await new Promise(resolve=>setTimeout(resolve,100));
  const exported=JSON.parse(fs.readFileSync(exportedFile,'utf8'));assert.equal(exported.schemaVersion,2);assert.equal(exported.diagnostics.lastFailure.stage,'device_login');assert.equal(exported.diagnostics.lastFailure.code,'native_login_failed');assert.ok(exported.diagnostics.events.some(e=>e.stage==='adi_provision_finish'&&e.code==='native_adi_body_empty'&&e.httpStatus===200));
  for(const expected of synthetic.slice(1,3))assert.ok(exported.diagnostics.events.some(e=>e.stage==='music_storefront'&&e.code===expected.code&&e.httpStatus===expected.httpStatus&&e.appleErrorCode===expected.appleErrorCode));
  assert.deepEqual(exported.diagnostics.events.find(e=>e.code==='native_login_store_response_failed'),synthetic[3]);
  for(const expected of synthetic.slice(4,6))assert.deepEqual(exported.diagnostics.events.find(e=>e.loginEvent===expected.loginEvent),expected);
  assert.doesNotMatch(fs.readFileSync(exportedFile,'utf8'),/PRIVATE_|fixture@example|123456|onerror/);
  assert.doesNotMatch(fs.readFileSync(path.join(profile,'auth-diagnostics.json'),'utf8'),/PRIVATE_|fixture@example|123456|onerror/);
  evidence.musicHTTPDiagnosticsExportVerified=true;
  assert.equal(new DiagnosticJournal(path.join(profile,'auth-diagnostics.json')).snapshot().lastFailure.stage,'device_login');
  evidence.diagnosticsExportVerified=true;evidence.retainedFailureVerified=true;evidence.syntheticPriorFailure=true;
  evidence.passed=true;evidence.automaticUnifiedLogin=true;evidence.noEmbeddedWeb=true;evidence.dismissDoesNotReopen=true;
 }catch(error){
  evidence.failure=error.message;
  const page=app.windows().find(win=>win.url().endsWith('/native-index.html'));
  try{evidence.failureState=await page.evaluate(async()=>{try{const state=await window.nativeDesktop.api('/api/native/state');return {runtime:state.runtime?.phase,code:state.runtime?.code,session:state.session?.state};}catch(error){return {apiError:error.message};}});}catch{evidence.failureState={apiError:'fixture_state_unavailable'};}
  if(switching && page){
   try{
    const runtime=await page.evaluate(async()=>(await window.nativeDesktop.api('/api/native/state')).runtime);
    evidence.switchRuntime=require('../../electron/native-diagnostics').safeRuntime(runtime);
   }catch{ /* An unavailable service cannot provide a runtime snapshot. */ }
  }
  const visible=app.windows().find(win=>win.url().endsWith('/native-startup.html'))||page;
  if(visible)await visible.screenshot({path:path.join(profile,'failure.png')}).catch(()=>{});
  throw error;
 }finally{if(!exited)await app.close();fs.writeFileSync(path.join(profile,'evidence.json'),JSON.stringify(evidence,null,2)+'\n');process.stdout.write(JSON.stringify({...evidence,evidence:path.join(profile,'evidence.json')})+'\n');}
}
if(require.main===module)main().catch(error=>{process.stderr.write('native_electron_fixture_failed: '+error.message+'\n');process.exitCode=1;});
module.exports={assertStartupTrace,offlineStartupState,switchProfile,legacyStartupState,upgradeAppearance};
