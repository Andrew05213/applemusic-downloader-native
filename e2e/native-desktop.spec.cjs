'use strict';
const {test,expect}=require('@playwright/test');
const path=require('node:path');
const fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..');
const preferences={downloadRegion:'',metadataRegion:'',lyricsRegion:'',language:'',saveLyrics:false,embedLyrics:true,lyricsType:'lyrics',lyricsFormat:'lrc',embedCover:true,coverFormat:'jpg',coverSize:'500x500',saveArtistCover:false,saveAnimatedArtwork:false,useSongInfoForPlaylist:false,alacMax:192000,mvMax:2160,songFileFormat:'{SongNumer}. {SongName}'};
async function install(page,{session='authenticated',full=false}={}){
  await page.addInitScript(({preferences,session,full})=>{
    window.calls=[];window.loginOpens=0;window.pendingSearch=[];window.pageStartupFailures=0;
    const item=(id,title)=>({id,title,artist:'Fixture Artist',type:'songs',url:'https://music.apple.com/us/song/'+id,downloadable:true,duration:60000,previewUrl:'https://audio-ssl.itunes.apple.com/fixture.wav'});
    window.nativeDesktop={
      getState:async()=>({state:session,region:session==='authenticated'?'us':undefined,runtimeReady:true}),onSession(fn){window.sessionUpdate=fn;},openLogin:async()=>{window.loginOpens++;},exportDiagnostics:async()=>true,recheck:async()=>({state:session}),
      api:async(target,options={})=>{
        window.calls.push({target,...options});
        if(target==='/api/v1/capabilities')return {queue:{state:'ready'},jobExecutorConfigured:true,qualities:{'aac-lc':{available:true},alac:{available:true},atmos:{available:true}}};
        if(target.startsWith('/api/v1/catalog/search')){
          const query=new URL(target,'http://fixture').searchParams;
          const term=query.get('term');
          if(term==='slow')return new Promise(resolve=>window.pendingSearch.push(()=>resolve({groups:[{type:'songs',items:[item('101','Old result')]}]})));
          if(term==='pages'){
            const second=query.get('offset')==='1';
            if(second&&window.pageStartupFailures>0){window.pageStartupFailures--;throw Error('native_runtime_unavailable');}
            return {groups:[{type:'songs',nextOffset:second?null:1,items:[second?item('104','Second page'):item('103','First page')]}]};
          }
          return {groups:[{type:'songs',items:[item('102',term)]}]};
        }
        if(target.startsWith('/api/v1/catalog/'))return {groups:[{type:'songs',items:[item('100','Fixture Song')]}]};
        if(target==='/api/native/playback'){if(options.method==='DELETE')return {ok:true};if(full)return {ok:true,mode:'full',mediaURL:'http://127.0.0.1:45678/api/native/playback/'+'a'.repeat(32)};throw new Error('native_playback_unavailable');}
        if(target==='/api/v1/settings/download')return {settings:preferences};
        if(target==='/api/v1/settings/download-concurrency')return {downloadConcurrency:3};
        if(target==='/api/native/state')return {runtime:{phase:'ready'},session:{state:session,region:'us'},downloadDirectory:'D:\\Music'};
        if(target==='/api/v1/browser-download/resolve')return {url:options.body.url};
        if(target==='/api/v1/jobs'&&options.method==='POST')return {jobs:[{id:'123',url:options.body.urls[0]}]};
        if(target.startsWith('/api/v1/jobs'))return {jobs:[]};
        throw new Error('unexpected fixture route');
      }
    };
  },{preferences,session,full});
  await page.goto(pathToFileURL(path.join(root,'src/renderer/native-index.html')).href);
}
test('a late WoA guest failure expands the guide once and recovery keeps the manual migration option',async({page})=>{
  await install(page,{session:'checking'});
  const guide=page.locator('#arm64-migration');
  await expect(guide).toBeHidden();
  await page.evaluate(()=>window.sessionUpdate({state:'checking',arm64Migration:'recommended'}));
  await expect(guide.locator('summary')).toBeVisible();
  await expect(guide.locator('ol')).toBeHidden();
  const fail=()=>page.evaluate(()=>window.sessionUpdate({state:'runtime_unavailable',stage:'runtime_boot',
    runtimeReady:false,code:'native_guest_exited',arm64Migration:'guest_failed'}));
  await fail();
  await expect(guide.locator('ol')).toBeVisible();
  await guide.locator('summary').focus();
  await page.keyboard.press('Enter');
  await fail();
  await expect(guide.locator('ol')).toBeHidden();
  await page.evaluate(()=>window.sessionUpdate({state:'needs_login',runtimeReady:true,arm64Migration:'recommended'}));
  await expect(guide.locator('summary')).toContainText('迁移步骤');
  await expect(guide).not.toContainText('启动失败');
  await guide.locator('summary').click();
  await expect(guide.locator('ol')).toBeVisible();
  await page.evaluate(()=>window.sessionUpdate({state:'runtime_unavailable',code:'native_guest_exited'}));
  await expect(guide).toBeHidden();
});

test('login keeps the specific guest error and points translated users to the main guide',async({page})=>{
  await page.addInitScript(()=>{
    window.nativeDesktop={getState:async()=>({state:'runtime_unavailable',code:'native_guest_exited',
      stage:'runtime_boot',arm64Migration:'guest_failed'}),onSession(fn){window.update=fn;}};
  });
  await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
  await expect(page.locator('#login-error')).toContainText('运行组件意外退出');
  await expect(page.locator('#login-error')).toContainText('ARM64 迁移步骤');
  await expect(page.locator('#login-recheck')).toBeEnabled();
  await page.evaluate(()=>window.update({state:'runtime_unavailable',code:'native_guest_exited'}));
  await expect(page.locator('#login-error')).toHaveText('运行组件意外退出。请导出诊断。');
});

test('native browse, Enter search supersession, settings and queue receipt',async({page})=>{
  const errors=[];page.on('pageerror',e=>errors.push(e.message));await install(page);
  await expect(page.getByText('Fixture Song',{exact:true})).toBeVisible();
  await expect(page.locator('#nav-toggle')).toHaveAttribute('aria-expanded','true');
  const search=page.getByRole('searchbox');await search.fill('slow');await search.press('Enter');await search.fill('new query');await search.press('Enter');
  await expect(page.getByText('new query',{exact:true})).toBeVisible();await page.evaluate(()=>window.pendingSearch.forEach(resolve=>resolve()));await expect(page.getByText('Old result',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'下载 new query',exact:true}).click();await expect(page.locator('#notice')).toHaveText('已加入下载队列。');
  await page.getByRole('button',{name:'设置与状态',exact:true}).click();await expect(page.locator('#concurrency')).toHaveValue('3');
  await page.getByRole('button',{name:'{title}',exact:true}).click();await expect(page.locator('#filename')).toHaveValue(/\{title\}/);
  await page.getByRole('button',{name:'保存设置',exact:true}).click();await expect(page.locator('#notice')).toHaveText('设置已保存，下一个任务生效。');
  expect(errors).toEqual([]);expect(await page.locator('iframe,webview').count()).toBe(0);
});

test('manual share links keep the selected song and strip only known metadata before resolution',async({page})=>{
  await install(page);
  await expect(page.getByText('Fixture Song',{exact:true})).toBeVisible();
  await page.locator('[data-view="tasks"]').click();
  const album='https://music.apple.com/us/album/echoes/1065973614';
  const selected=album+'?i=1065973623';
  const cases=[
    [selected+'&l=zh-Hans-CN&ls',selected],
    [album+'?ls=1&itsct=music_box&itscg=30200&uo=4&i=1065973623',selected],
    [album+'?l=en-US&ls',album],
    ['https://music.apple.com/jp/song/123?app=music&at=abc&ct=test&mt=1','https://music.apple.com/jp/song/123'],
    ['https://music.apple.com/cn/playlist/%E9%BB%91/pl.u-abc?ls&l=zh-Hans','https://music.apple.com/cn/playlist/%E9%BB%91/pl.u-abc'],
    ['https://music.apple.com/us/library/playlist/p.123?ls','https://music.apple.com/us/library/playlist/p.123'],
  ];
  for (const [raw] of cases) {
    await page.locator('#manual-url').fill(raw);
    await page.locator('#manual-form button').click();
  }
  const posts=await page.evaluate(()=>calls.filter(c=>c.method==='POST'));
  expect(posts.filter(c=>c.target==='/api/v1/browser-download/resolve').map(c=>c.body.url)).toEqual(cases.slice(0,-1).map(c=>c[1]));
  expect(posts.filter(c=>c.target==='/api/v1/jobs').map(c=>c.body.urls)).toEqual(cases.map(c=>[c[1]]));
  await expect(page.locator('#notice')).toHaveText('已加入下载队列。');
  const rejected=['?i=&ls','?i=1&i=2','?i=bad&ls','?i=1&%69=2','?i=1&token=SENTINEL','?opaque=SENTINEL','?ls#SENTINEL','?ls&l=%ZZ'].map(suffix=>album+suffix);
  rejected.push('https://music.apple.com.example.org/us/song/123?ls','https://user@music.apple.com/us/song/123?ls');
  for (const raw of rejected) {
    await page.locator('#manual-url').fill(raw);
    await page.locator('#manual-form button').click();
    await expect(page.locator('#notice')).toContainText('链接无效');
  }
  expect(await page.evaluate(()=>calls.filter(c=>c.method==='POST').length)).toBe(posts.length);
});

test('queue failures identify the failed step, suppress private errors and allow a later retry',async({page})=>{
  await install(page);
  const download=page.getByRole('button',{name:'下载 Fixture Song',exact:true});
  await expect(download).toBeEnabled();
  await page.evaluate(()=>{
    const api=window.nativeDesktop.api;
    window.nativeDesktop.api=async(target,options)=>{
      if(options.method==='POST' && target===window.failRoute) {
        if(window.failCode==='receipt')return {jobs:[{id:'123',url:'SENTINEL'}]};
        throw Error("Error invoking remote method 'native:api': Error: "+window.failCode);
      }
      return api(target,options);
    };
  });
  const resolve='/api/v1/browser-download/resolve', submit='/api/v1/jobs';
  for (const [route,code,message] of [
    [resolve,'invalid_request','链接无效'],[resolve,'browser_region_unavailable','下载地区'],
    [resolve,'native_api_timeout','解析链接超时'],[resolve,'SENTINEL','链接解析失败'],
    [resolve,'native_api_connection_failed','无法连接本机服务'],[submit,'native_api_connection_failed','避免重复提交'],
    [submit,'invalid_request','任务参数无效'],[submit,'native_auth_required','重新验证'],
    [submit,'service_maintenance','本机下载服务'],[submit,'native_api_timeout','避免重复提交'],
    [submit,'receipt','未收到完整的任务确认'],[submit,'SENTINEL','无法确认任务'],
  ]) {
    await page.evaluate(([route,code])=>{window.failRoute=route;window.failCode=code;},[route,code]);
    await download.click();
    await expect(page.locator('#notice')).toContainText(message);
    await expect(page.locator('#notice')).not.toContainText('SENTINEL');
  }
  await page.evaluate(()=>{window.failRoute='';});
  await download.click();
  await expect(page.locator('#notice')).toHaveText('已加入下载队列。');
});

test('new download default is ALAC, saved choices survive and reset restores ALAC',async({page})=>{
 await install(page);await expect(page.locator('#quality')).toHaveValue('alac');
 await page.getByRole('button',{name:'下载 Fixture Song',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.calls.find(c=>c.target==='/api/v1/jobs'&&c.method==='POST')?.body.quality)).toBe('alac');
 await page.getByRole('button',{name:'设置与状态',exact:true}).click();await expect(page.locator('#filename')).toHaveValue(preferences.songFileFormat);
 await page.locator('#quality').selectOption('aac-lc');await page.getByRole('button',{name:'保存设置',exact:true}).click();await expect(page.locator('#notice')).toHaveText('设置已保存，下一个任务生效。');
 await page.reload();await expect(page.locator('#quality')).toHaveValue('aac-lc');
 await page.getByRole('button',{name:'设置与状态',exact:true}).click();await expect(page.locator('#filename')).toHaveValue(preferences.songFileFormat);await page.getByRole('button',{name:'恢复默认',exact:true}).click();await expect(page.locator('#quality')).toHaveValue('alac');
 await page.reload();await expect(page.locator('#quality')).toHaveValue('alac');
});

// Real decodable PCM, generated in memory; never actual Apple media.
function wav(){const rate=8000;const b=Buffer.alloc(44+rate*2);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(rate*2,40);return b;}
for(const full of [true,false])test(`one play action uses ${full?'native full receipt':'labeled preview fallback'}`,async({page})=>{
  await page.route('**/api/native/playback/*',route=>route.fulfill({contentType:'audio/wav',body:wav()}));
  await page.route('https://audio-ssl.itunes.apple.com/fixture.wav',route=>route.fulfill({contentType:'audio/wav',body:wav()}));
  await install(page,{full});await page.getByRole('button',{name:'播放 Fixture Song',exact:true}).click();
  await expect.poll(()=>page.locator('#audio').evaluate(audio=>audio.readyState)).toBeGreaterThan(0);
  await expect(page.locator('#audio')).toHaveAttribute('data-mode',full?'完整播放':'试听');
  if(full) await expect(page.locator('#player-status')).not.toContainText('完整播放');
  else await expect(page.locator('#player-status')).toContainText('试听');
  await page.getByRole('button',{name:'停止播放',exact:true}).click();await expect(page.locator('#player')).toBeHidden();
});

test('one login form transitions to 2FA and never stores password',async({page})=>{
  await page.addInitScript(()=>{window.requests=[];window.nativeDesktop={getState:async()=>({state:'needs_login'}),onSession(fn){window.update=fn},login:async input=>{window.requests.push(Object.keys(input));return {state:'needs_2fa'}},submitCode:async code=>({state:code==='123456'?'authenticated':'needs_2fa'}),recheck:async()=>({state:'unverified'}),cancelLogin:async()=>{}}});
  await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);await page.getByLabel('Apple 账户').fill('fixture@example.invalid');await page.getByLabel('密码',{exact:true}).fill('SENTINEL_PASSWORD');await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.getByLabel('验证码')).toBeVisible();await expect(page.locator('#login-password')).toHaveValue('');await page.getByLabel('验证码').fill('123456');await page.getByRole('button',{name:'验证',exact:true}).click();await expect(page.locator('#login-status')).toHaveText('登录成功');expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain('SENTINEL');
});

test('login is device-only and the retired SMS UI cannot reappear',async({page})=>{
 await page.addInitScript(()=>{window.requests=[];window.nativeDesktop={getState:async()=>({state:'needs_login'}),onSession(fn){window.update=fn},login:async input=>{window.requests.push(input);return {state:'needs_2fa'}},submitCode:async code=>{window.requests.push({code});return {state:'authenticated',region:'us'}},cancelLogin:async()=>{},recheck:async()=>({state:'needs_login'})};});
 await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
 await expect(page.locator('#verification-method,#sms-fields,#sms-send')).toHaveCount(0);
 await page.evaluate(()=>window.update({state:'needs_2fa',factor:{challengeId:'a'.repeat(32),stage:'phone',phones:[{id:'7',label:'•••• 42'}],retryAfterSeconds:0}}));
 await expect(page.locator('#account-fields')).toBeVisible();await expect(page.locator('#code-field')).toBeHidden();
 await page.getByLabel('Apple 账户').fill('fixture@example.invalid');await page.getByLabel('密码',{exact:true}).fill('SENTINEL_PASSWORD');await page.getByRole('button',{name:'登录',exact:true}).click();
 await page.getByLabel('验证码',{exact:true}).fill('123456');await page.getByRole('button',{name:'验证',exact:true}).click();await expect(page.locator('#login-status')).toHaveText('登录成功');
 expect(await page.evaluate(()=>window.requests)).toEqual([{appleEmail:'fixture@example.invalid',applePassword:'SENTINEL_PASSWORD'},{code:'123456'}]);
});

test('device login stage and retained failure survive a fresh needs-login snapshot',async({page})=>{
 await page.addInitScript(()=>{window.nativeDesktop={getState:async()=>({state:'authenticating',stage:'device_login'}),onSession(fn){window.update=fn},cancelLogin:async()=>{},recheck:async()=>({state:'needs_login'})};});
 await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
 await expect(page.locator('#login-status')).toHaveText('正在验证 Apple 账户…');
 await page.evaluate(()=>window.update({state:'needs_login',diagnostics:{events:[],lastFailure:{stage:'device_login',outcome:'failed',code:'native_login_failed'}}}));
 await expect(page.locator('#login-error')).toHaveText('登录未完成，请导出诊断后重试。');
 await page.evaluate(()=>window.update({state:'needs_login',code:'native_auth_cancelled'}));
 await expect(page.locator('#login-error')).toHaveText('本次登录已取消。');
});

test('retired verification failures stay in history without appearing as current network errors',async({page})=>{
 await page.addInitScript(()=>{window.nativeDesktop={getState:async()=>({state:'needs_login',code:'native_gsa_unavailable',stage:'adi_otp',diagnostics:{events:[],lastFailure:{stage:'adi_otp',outcome:'failed',code:'native_gsa_unavailable'}}}),onSession(fn){window.update=fn},cancelLogin:async()=>{},recheck:async()=>({state:'needs_login'})};});
 await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
 await expect(page.locator('#login-error')).toHaveText('');await expect(page.locator('#account-fields')).toBeVisible();
 await page.evaluate(()=>window.update({state:'needs_login',code:'native_login_failed',stage:'device_login',diagnostics:{events:[],lastFailure:{stage:'adi_provision_finish',outcome:'failed',code:'native_adi_body_read_failed',httpStatus:200}}}));
 await expect(page.locator('#login-error')).toHaveText('登录未完成，请导出诊断后重试。');
});

test('Music developer rejection is not presented as a device-code or password failure',async({page})=>{
 await page.addInitScript(()=>{window.nativeDesktop={getState:async()=>({state:'unverified',code:'native_music_developer_rejected',stage:'music_storefront'}),onSession(fn){window.update=fn},recheck:async()=>({state:'authenticated',region:'us'}),cancelLogin:async()=>{}}});
 await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
 await expect(page.locator('#login-error')).toHaveText('目录授权被拒绝（401），不是设备验证码错误；请重新验证会话或导出诊断。');
 await expect(page.locator('#account-fields')).toBeHidden();await expect(page.locator('#code-field')).toBeHidden();
 await page.evaluate(()=>window.update({state:'needs_login',code:'native_music_user_rejected',stage:'music_storefront'}));
 await expect(page.locator('#login-error')).toHaveText('Music 用户会话被拒绝（403）；请重新登录或导出诊断，不代表设备验证码错误。');
 await page.getByRole('button',{name:'重新验证会话',exact:true}).click();await expect(page.locator('#login-status')).toHaveText('登录成功');
});

test('verification guidance is conditional, collapsed and preserves focus on repeated session updates',async({page})=>{
  await page.addInitScript(()=>{window.submittedCodes=[];window.nativeDesktop={getState:async()=>({state:'needs_login'}),onSession(fn){window.update=fn},submitCode:async code=>{window.submittedCodes.push(code);return {state:'authenticated'}},cancelLogin:async()=>{},recheck:async()=>({state:'unverified'})}});
  await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);
  const help=page.locator('#two-factor-help');const summary=help.locator('summary');
  await expect(help).toBeHidden();await page.evaluate(()=>window.update({state:'needs_2fa'}));
  await expect(help).toBeVisible();await expect(help).not.toHaveAttribute('open','');await expect(page.getByLabel('验证码',{exact:true})).toBeFocused();
  await page.getByLabel('验证码',{exact:true}).fill('123');await summary.focus();await page.keyboard.press('Enter');await expect(help).toHaveAttribute('open','');
  await page.evaluate(()=>window.update({state:'needs_2fa'}));await expect(summary).toBeFocused();await expect(page.getByLabel('验证码',{exact:true})).toHaveValue('123');
  await expect(help).toContainText('受信任设备');await expect(help).not.toContainText('短信');await expect(help).toContainText('其他登录会话');
  await expect(page.locator('#sms-send')).toHaveCount(0);await expect(page.locator('input[type="tel"],iframe,webview')).toHaveCount(0);await expect(page.locator('#login-code')).toHaveAttribute('autocomplete','one-time-code');
  await page.getByLabel('验证码',{exact:true}).fill('123456');await page.getByRole('button',{name:'验证',exact:true}).click();
  await expect(page.locator('#login-status')).toHaveText('登录成功');await expect(help).toBeHidden();await expect(help).not.toHaveAttribute('open','');expect(await page.evaluate(()=>window.submittedCodes)).toEqual(['123456']);
  await page.evaluate(()=>window.update({state:'needs_2fa'}));await expect(help).toBeVisible();await expect(help).not.toHaveAttribute('open','');
  await summary.click();await page.evaluate(()=>window.update({state:'unverified'}));await expect(help).toBeHidden();await expect(help).not.toHaveAttribute('open','');
});

for(const width of [460,390])test(`verification guidance fits ${width}px without horizontal overflow`,async({page})=>{
  await page.setViewportSize({width,height:560});await page.addInitScript(()=>{window.nativeDesktop={getState:async()=>({state:'needs_2fa'}),onSession(){},cancelLogin:async()=>{},recheck:async()=>({state:'unverified'})}});
  await page.goto(pathToFileURL(path.join(root,'src/renderer/native-login.html')).href);await page.locator('#two-factor-help summary').click();await expect(page.locator('#two-factor-help')).toHaveAttribute('open','');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await expect(page.getByRole('button',{name:'验证',exact:true})).toBeEnabled();await page.screenshot({path:`test-results/native-verification-guidance-${width}.png`,fullPage:true});
});

test('late full-audio failure falls back exactly once with the same play action',async({page})=>{
  let previews=0;await page.route('**/api/native/playback/*',route=>route.fulfill({contentType:'audio/wav',body:wav()}));await page.route('https://audio-ssl.itunes.apple.com/fixture.wav',route=>{previews++;return route.fulfill({contentType:'audio/wav',body:wav()});});
  await install(page,{full:true});await page.getByRole('button',{name:'播放 Fixture Song',exact:true}).click();await expect(page.locator('#audio')).toHaveAttribute('data-mode','完整播放');
  await page.locator('#audio').evaluate(audio=>audio.dispatchEvent(new Event('error')));await expect(page.locator('#audio')).toHaveAttribute('data-mode','试听');await expect.poll(()=>page.locator('#audio').evaluate(audio=>audio.readyState)).toBeGreaterThan(0);expect(previews).toBe(1);
});

test('native group pagination consumes the old control and offline session cannot queue',async({page})=>{
  await install(page,{session:'needs_login'});await expect(page.getByRole('button',{name:'下载 Fixture Song',exact:true})).toBeDisabled();
  await page.getByRole('searchbox').fill('pages');await page.getByRole('searchbox').press('Enter');await page.getByRole('button',{name:'加载更多 songs',exact:true}).click();await expect(page.getByText('First page',{exact:true})).toBeVisible();await expect(page.getByText('Second page',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'加载更多 songs',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>window.calls.some(call=>call.target==='/api/v1/jobs'&&call.method==='POST'))).toBe(false);
});

test('automatic catalog retry consumes the original group cursor exactly once',async({page})=>{
  await install(page);
  const search=page.getByRole('searchbox');
  await search.fill('pages');await search.press('Enter');
  await page.evaluate(()=>window.pageStartupFailures=1);
  const more=page.getByRole('button',{name:'加载更多 songs',exact:true});
  await more.click();
  await expect(page.locator('#notice')).toHaveText('正在连接音乐目录…');
  await expect(more).toBeDisabled();
  await expect(page.getByText('First page',{exact:true})).toBeVisible();
  await page.evaluate(()=>{
    const ready={state:'authenticated',region:'us',runtimeReady:true};
    window.sessionUpdate(ready);window.sessionUpdate(ready);
  });
  await expect(page.getByText('Second page',{exact:true})).toHaveCount(1);
  await expect(more).toHaveCount(0);
  expect(await page.evaluate(()=>window.calls.filter(call=>call.target.includes('term=pages')).map(call=>new URL(call.target,'http://fixture').searchParams.get('offset')))).toEqual(['0','1','1']);
});

test('failed automatic pagination retry releases the original control for manual retry',async({page})=>{
  await install(page);
  const search=page.getByRole('searchbox');
  await search.fill('pages');await search.press('Enter');
  await page.evaluate(()=>window.pageStartupFailures=2);
  const more=page.getByRole('button',{name:'加载更多 songs',exact:true});
  await more.click();
  await expect(more).toBeDisabled();
  await expect(page.locator('#notice')).toHaveText('正在连接音乐目录…');
  await page.evaluate(()=>window.sessionUpdate({state:'authenticated',region:'us',runtimeReady:true}));
  await expect(page.locator('#notice')).toContainText('目录暂不可用');
  await expect(more).toBeEnabled();
  await more.click();
  await expect(page.getByText('Second page',{exact:true})).toHaveCount(1);
  await expect(more).toHaveCount(0);
});
