'use strict';
const { test, expect } = require('@playwright/test');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const channel = process.env.AMDL_STREAM_BROWSER;
if (channel) test.use({channel});

async function install(page, clip = '') {
  await page.route('https://is1-ssl.mzstatic.com/fixture/**', route => route.fulfill({
    contentType:'image/svg+xml',
    body:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 500">
      <defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#43366d"/><stop offset=".6" stop-color="#fd8f77"/><stop offset="1" stop-color="#ffce8b"/></linearGradient></defs>
      <rect width="500" height="500" fill="url(#g)"/><circle cx="250" cy="305" r="116" fill="#ffe4ae"/>
      <path fill="#9c536a" d="M0 282L80 266 210 337 405 233 500 288V500H0Z"/>
      <path fill="#45345d" d="M0 309L60 294 252 390 377 350 500 282V500H0Z"/>
      <path fill="#211e3e" d="M0 366L151 420 374 374 500 410V500H0Z"/>
      <text x="250" y="96" font-family="serif" font-size="42" letter-spacing="9" fill="#fff" text-anchor="middle">SOLSTICE</text></svg>`
  }));
  await page.addInitScript(video => {
    const artwork = 'https://is1-ssl.mzstatic.com/fixture/sunset';
    const album = {id:'42',type:'albums',title:'夏至 · Solstice',artist:'林间回声',artistId:'99',artwork,
      artists:[{id:'99',name:'林间回声'}],genres:['独立音乐'],releaseDate:'2026-06-21',trackCount:6,downloadable:true,url:'https://music.apple.com/us/album/42'};
    const tracks = ['第一束光','在海风里','夏至 · Solstice','逆光航线','橙色地平线','余晖'].map((title,i) =>
      ({...album,id:String(100+i),title,type:'songs',trackNumber:i+1,duration:192000+i*7900,url:'https://music.apple.com/us/song/'+(100+i)}));
    window.coverCalls = [];
    window.nativeDesktop = {
      setAppearance: async mode => { window.captionMode = mode; },
      getState: async () => ({state:'authenticated',region:'us',runtimeReady:true}), onSession(){},
      motionCover: async key => {
        window.coverCalls.push(key);
        if (!video) return false;
        return Uint8Array.from(atob(video), c => c.charCodeAt(0));
      },
      api: async target => {
        if (target.startsWith('/api/native/lyrics/')) return {lines:['云从山的那边来','把清晨铺成一片海','光落在你的窗台','风穿过长长的街','带着夏日的回声','一路向南','在天黑之前'].map((text,i)=>({text,start:i*4000}))};
        if (target === '/api/native/playback') return {ok:true,mode:'full',mediaURL:'http://127.0.0.1:45321/api/native/playback/'+'a'.repeat(32)};
        switch (new URL(target,'http://fixture').pathname) {
          case '/api/v1/capabilities': return {queue:{state:'ready'},jobExecutorConfigured:true,qualities:{alac:{available:true}}};
          case '/api/v1/catalog/home': return {groups:[{type:'albums',title:'最近播放',items:[album]}]};
          case '/api/v1/catalog/detail': return {resource:album,tracks};
          case '/api/v1/jobs': return {jobs:[]};
          default: return {groups:[]};
        }
      }
    };
  }, clip);
  await page.goto(pathToFileURL(path.resolve(__dirname,'../src/renderer/native-index.html')).href);
  await expect(page.locator('.catalog-title-action').first()).toBeVisible();
}

test('a single muted cover previews on hover, supports pause, and respects reduced motion', async ({page}) => {
  // CI uses Chrome for AVC. Unbranded Chromium can exercise MP4 via VP9.
  const clip = spawnSync('ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','testsrc2=size=64x64:rate=10:duration=1',
    '-c:v',channel ? 'libx264' : 'libvpx-vp9','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  test.skip(clip.error?.code === 'ENOENT' && !process.env.CI, 'Local playback fixture requires FFmpeg');
  expect(clip.status, clip.stderr?.toString()).toBe(0);
  await install(page, clip.stdout.toString('base64'));
  expect(await page.evaluate(() => window.coverCalls)).toEqual([]);
  await page.locator('.catalog-artwork-action').first().hover();
  await expect(page.locator('.catalog-artwork-action video.playing')).toHaveCount(1);
  expect(await page.evaluate(() => window.coverCalls)).toEqual(['us/albums/42']);
  await page.locator('.catalog-title-action').first().click();
  const video = page.locator('.release-cover video.playing');
  await expect(video).toHaveCount(1);
  expect(await video.evaluate(v => v.muted && v.loop && !v.paused && v.videoWidth > 0)).toBe(true);
  expect(await page.evaluate(() => window.coverCalls)).toEqual(['us/albums/42','us/albums/42']);
  await expect(page.locator('#player')).toBeHidden();
  await page.getByRole('button',{name:'暂停动态封面'}).click();
  expect(await video.evaluate(v => v.paused)).toBe(true);
  await page.locator('[data-view="settings"]').first().click();
  await expect(page.locator('video')).toHaveCount(0);
  const toggle = page.locator('#auto-motion-cover');
  await toggle.uncheck();
  await expect(page.locator('#player')).toBeHidden();
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await page.locator('[data-view="settings"]').first().click();
  await toggle.check();
  await page.reload();
  await expect(toggle).toBeChecked();
  await page.locator('.catalog-title-action').first().click();
  await page.getByRole('button',{name:'暂停动态封面'}).click();
  await page.getByRole('button',{name:'播放动态封面'}).click();
  await expect(page.getByRole('button',{name:'暂停动态封面'})).toBeVisible();
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.locator('.release-hero .release-cover img')).toBeVisible();
  expect(await page.evaluate(() => window.coverCalls)).toEqual(['us/albums/42']);
});

test('only the hovered or keyboard-focused track reveals actions in place',async ({page},info)=>{
  await install(page);
  await page.locator('.catalog-title-action').first().click();
  const tracks=page.locator('.track-row'), row=tracks.nth(1);
  const play=row.locator('button').first(), dl=row.locator('[data-download]');
  await tracks.first().hover();
  await expect(dl).toHaveCSS('opacity','0');
  const title=row.locator('span').nth(1);
  const x=(await title.boundingBox()).x;
  await row.hover();
  await expect(play).toHaveCSS('opacity','1');
  await expect(row.locator('span').first()).toHaveCSS('opacity','0');
  await expect(dl).toHaveCSS('opacity','1');
  expect((await title.boundingBox()).x).toBe(x);
  await page.screenshot({path:info.outputPath('tracks.png')});
  await tracks.first().hover();
  await page.keyboard.press('Tab');
  await play.focus();
  await expect(dl).toHaveCSS('opacity','1');
});

test('editing the live queue preserves audio and Escape closes only the list',async ({page},info)=>{
  await openPlayerFixture(page);
  await page.locator('#show-queue').click();
  const list=page.locator('#queue-rows');
  await expect(list.locator('[aria-current]')).toContainText('夏至');
  await list.getByRole('button',{name:'下一首播放 余晖'}).click();
  await list.getByRole('button',{name:'移除 第一束光'}).click();
  await expect(list.locator('div').nth(2)).toContainText('余晖');
  expect(await page.locator('#audio').evaluate(a=>a.currentTime)).toBe(9);
  await page.screenshot({path:info.outputPath('queue.png')});
  await page.keyboard.press('Escape');
  await page.locator('#next-track').click();
  await expect(page.locator('#player-title')).toContainText('余晖');
  await page.locator('#open-player').click();
  await page.locator('#show-queue').click();
  await page.locator('#clear-upcoming').click();
  await expect(page.locator('#next-track')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('#play-queue')).toBeHidden();
  await expect(page.locator('#player')).toHaveClass(/expanded/);
});

test('queue edits slide the remaining rows without restarting playback',async ({page})=>{
  await openPlayerFixture(page);
  await page.locator('#show-queue').click();
  const rows=page.locator('#queue-rows');
  await expect(rows.locator('div')).toHaveCount(6);
  const removeFirst = () => rows.evaluate(list=>{
    list.children[0].lastChild.click();
    return list.children[0].getAnimations().some(a=>a.effect.getKeyframes()[0].translate);
  });
  expect(await removeFirst()).toBe(true);
  await page.emulateMedia({reducedMotion:'reduce'});
  expect(await removeFirst()).toBe(false);
  await expect(page.locator('#audio')).toHaveJSProperty('currentTime',9);
});

test('appending a repeat keeps its own queue position and advances on full playback',async ({page})=>{
  await openPlayerFixture(page);
  await page.locator('#show-queue').click();
  await page.locator('#clear-upcoming').click();
  await page.keyboard.press('Escape');
  await page.locator('.track-row').nth(2).hover();
  await page.locator('.track-row').nth(2).locator('.add-upcoming').click();
  await expect(page.locator('#next-track')).toBeEnabled();
  await page.locator('#audio').evaluate(a=>{
    Object.defineProperty(a,'ended',{value:true});
    a.dispatchEvent(new Event('ended'));
  });
  await expect(page.locator('#next-track')).toBeDisabled();
  await page.locator('#show-queue').click();
  await expect(page.locator('#queue-rows > div').nth(3)).toHaveAttribute('aria-current','true');
});

async function openPlayerFixture(page) {
  await page.addInitScript(()=>{
    let position=0,paused=true;
    Object.defineProperties(HTMLMediaElement.prototype,{
      currentTime:{get(){return position;},set(v){position=v;this.dispatchEvent(new Event('timeupdate'));}},
      paused:{get(){return paused;}},
      duration:{get(){return 192;}}
    });
    HTMLMediaElement.prototype.play=async function(){paused=false;this.dispatchEvent(new Event('playing'));};
    HTMLMediaElement.prototype.pause=function(){paused=true;this.dispatchEvent(new Event('pause'));};
    HTMLMediaElement.prototype.load=function(){position=0;};
  });
  await page.route('http://127.0.0.1:45321/**', route => route.fulfill({status:204}));
  await install(page);
  await page.locator('.catalog-title-action').first().click();
  await page.locator('.track-row').nth(2).hover();
  await page.locator('.track-row').nth(2).locator('button').first().click();
  await page.locator('#audio').evaluate(a=>{window.sameAudio=a;a.currentTime=9;});
}

async function expectCentered(page) {
  await expect.poll(()=>page.evaluate(()=>{
    const rect=document.querySelector('#lyric-lines').getBoundingClientRect();
    const line=document.querySelector('#lyric-lines [aria-current]').getBoundingClientRect();
    return Math.abs(line.top+line.height/2-rect.top-rect.height*.45);
  })).toBeLessThan(5);
}

test('floating player clears the rail and distant lyrics sharpen for manual reading', async ({page},info) => {
  await openPlayerFixture(page);
  await expect(page.locator('#ambient-art')).toBeHidden();
  await expect(page.locator('#ambient-art')).toHaveAttribute('src',await page.locator('#player-cover').getAttribute('src'));
  for (const width of [1440, 1024, 760, 390]) {
    await page.setViewportSize({width,height:810});
    await expect.poll(()=>page.evaluate(()=>{
      const dock=document.querySelector('#player').getBoundingClientRect();
      const rail=document.querySelector('#sidebar').getBoundingClientRect();
      const controls=['#open-player','#toggle-track','#seek','#stop-playback','#show-lyrics'];
      return dock.left>rail.right && dock.bottom<innerHeight && controls.every(selector=>{
        const rect=document.querySelector(selector).getBoundingClientRect();
        return rect.width>0 && rect.left>=dock.left && rect.right<=dock.right;
      });
    })).toBe(true);
    if(width===1440 || width===390) await page.screenshot({path:info.outputPath('dock-'+width+'.png'),animations:'disabled'});
  }
  await page.setViewportSize({width:1280,height:800});
  await page.locator('#show-lyrics').click();
  const far=page.locator('#lyric-lines [data-near="4"]').first();
  await expect(far).toHaveCSS('filter','blur(2px)');
  await page.locator('#lyric-lines').dispatchEvent('wheel');
  await expect(far).toHaveCSS('filter','none');
});

test('glass rim follows the pointer without moving seek or button hit targets', async ({page},info) => {
  await page.setViewportSize({width:1100,height:720});
  await openPlayerFixture(page);
  const dock=page.locator('#player');
  const button=page.locator('#toggle-track');
  const seek=page.locator('#seek');
  await expect(dock).toHaveClass(/refracting/);
  await button.hover();
  const pos=await button.boundingBox();
  const before=await seek.boundingBox();
  await page.mouse.move(pos.x+15,pos.y+15);
  await expect(dock).toHaveClass(/tracking/);
  const rim=()=>dock.evaluate(e=>getComputedStyle(e,'::before').scale);
  await page.mouse.down();
  await expect.poll(rim).toContain('0.93');
  expect(await seek.boundingBox()).toEqual(before);
  await page.mouse.up();
  await expect.poll(rim).toBe('none');
  await page.evaluate(()=>{
    const bg=document.createElement('div');
    bg.id='glass-fixture';
    Object.assign(bg.style,{position:'fixed',inset:'0',zIndex:1,pointerEvents:'none',
      background:'repeating-linear-gradient(115deg,#fd534a 0 70px,#512c8e 70px 140px,#148abd 140px 210px)'});
    document.body.append(bg);
  });
  const rect=await dock.boundingBox();
  const clip={x:rect.x-6,y:rect.y-12,width:rect.width+12,height:rect.height+24};
  const refracted=await page.screenshot({clip,path:info.outputPath('refraction.png'),animations:'disabled'});
  await dock.evaluate(e=>e.classList.remove('refracting'));
  const flat=await page.screenshot({clip,path:info.outputPath('flat.png'),animations:'disabled'});
  expect(refracted.equals(flat)).toBe(false);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(dock).not.toHaveClass(/tracking/);
  await page.mouse.move(pos.x+8,pos.y+8);
  await expect(dock).not.toHaveClass(/tracking/);
});

test('seek and volume keep their hit areas and follow dragging in both layouts',async({page},info)=>{
  await page.setViewportSize({width:1280,height:800});
  await openPlayerFixture(page);
  const audio=page.locator('#audio');
  for(const layout of ['dock','expanded']){
    if(layout==='expanded') await page.locator('#open-player').click();
    // Both the dock entrance and the expanded seek row scale their hit areas.
    const entering=page.locator(layout==='dock'?'#player':'#player.expanded .position');
    await expect(entering).toHaveCSS('transform','none');
    for(const [id,property,max] of [['seek','currentTime',192],['track-volume','volume',1]]){
      const range=page.locator('#'+id);
      await range.hover();
      const box=await range.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(28);
      await page.mouse.down();
      await page.mouse.move(box.x+box.width*.7,box.y+box.height/2,{steps:5});
      expect(await range.boundingBox()).toEqual(box);
      await page.mouse.up();
      await expect.poll(()=>audio.evaluate((a,[key,limit])=>a[key]/limit,[property,max])).toBeCloseTo(.7,1);
      const fill=()=>range.evaluate(el=>parseFloat(el.style.getPropertyValue('--fill'))/100);
      await expect.poll(fill).toBeCloseTo(.7,1);
      await range.press('Home');
      await expect.poll(fill).toBe(0);
      await range.press('End');
      await expect.poll(fill).toBe(1);
      await range.blur();
      await range.click({position:{x:box.width*.6,y:box.height/2}});
      await expect.poll(fill).toBeCloseTo(.6,1);
    }
    await page.mouse.move(0,0);
    if(layout==='dock'){
      await page.locator('#player').screenshot({path:info.outputPath('rails-dock.png'),animations:'disabled'});
      await page.evaluate(()=>document.documentElement.dataset.theme='light');
      await page.locator('#player').screenshot({path:info.outputPath('rails-light.png'),animations:'disabled'});
    }else{
      for(const name of ['position','sound']){
        await page.locator('#player .'+name).screenshot({path:info.outputPath('rails-'+name+'.png'),animations:'disabled'});
      }
    }
  }
});

test('late lyrics cannot replace the next track or make plain text seekable', async ({page}) => {
  await openPlayerFixture(page);
  await page.evaluate(()=>{
    const api=window.nativeDesktop.api;
    window.nativeDesktop.api=(target,...args)=>{
      if (!target.startsWith('/api/native/lyrics/')) return api(target,...args);
      if (target.endsWith('/102')) return new Promise(resolve=>{window.finishOld=resolve;});
      return {lines:[{start:-1,text:'无时间轴'}]};
    };
  });
  await page.locator('#open-player').click();
  await expect(page.locator('#lyric-lines')).toHaveText('正在载入歌词…');
  await page.locator('#next-track').click();
  await expect(page.locator('#lyric-lines p')).toHaveText('无时间轴');
  await page.evaluate(()=>window.finishOld({lines:[{start:0,text:'上一曲'}]}));
  await expect(page.locator('#lyric-lines')).toHaveText('无时间轴');
  await expect(page.locator('#lyric-lines button')).toHaveCount(0);
});

test('syllables follow audio time through holds, reverse seeks, interludes and reduced motion', async ({page},info) => {
  await openPlayerFixture(page);
  await page.evaluate(()=>{
    const api=window.nativeDesktop.api;
    window.nativeDesktop.api=(target,...args)=>{
      if (!target.startsWith('/api/native/lyrics/')) return api(target,...args);
      const text='风穿过长长的街';
      return {lines:[
        {text:'云从山的那边来',start:5000,end:8000},
        {text:'把清晨铺成一片海',start:8000,end:12000},
        {text,start:12000,end:16000,words:Array.from(text,(ch,i)=>({
          text:ch,start:12000+i*500,end:i===6?16000:12500+i*500
        }))},
        {text:'带着夏日的回声',start:16000,end:19000},
        {text:'一路向南',start:19000,end:21000},
        {text:'在天黑之前',start:21000,end:24000},
        {text:'再出发',start:32000}
      ]};
    };
  });
  const seek=seconds=>page.locator('#audio').evaluate((a,t)=>{a.currentTime=t;},seconds);
  const active=page.locator('#lyric-lines [aria-current]');
  const progress=()=>active.locator('.syllable').evaluateAll(spans=>spans.map(s=>s.style.getPropertyValue('--lit')));
  await page.locator('#open-player').click();
  await seek(13.75);
  await expect.poll(progress).toEqual(['111%','111%','111%','50%','-11%','-11%','-11%']);
  await page.mouse.move(10,10);
  await page.screenshot({path:info.outputPath('word-progress.png'),animations:'disabled'});
  await seek(15.5);
  await expect(active.locator('.syllable').last()).not.toHaveCSS('transform','none');
  await page.locator('#toggle-track').click();
  await expect(page.locator('#ambient-art')).toHaveCSS('animation-play-state','paused');
  await seek(25);
  await expect(active).toHaveAttribute('aria-label','间奏');
  await seek(2);
  await expect(active).toHaveAttribute('aria-label','前奏');
  await expectCentered(page);
  await seek(32);
  await expect(active).toHaveText('再出发');
  await expectCentered(page);
  await seek(12.25);
  await expect.poll(progress).toEqual(['50%',...Array(6).fill('-11%')]);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect.poll(progress).toEqual(['111%',...Array(6).fill('-11%')]);
  await expect(page.locator('#ambient-art')).toHaveCSS('animation-name','none');
  await page.locator('#lyric-lines').dispatchEvent('wheel');
  await page.locator('#follow-line').click();
  await expect(page.locator('#follow-line')).toBeHidden();
});

test('clicks seek immediately but the lyric viewport glides and can reverse mid-flight', async ({page})=>{
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  await expectCentered(page);
  // Use both synchronous timeupdate and a later seeked, as the audio backend
  // may report a seek before or after the handler returns.
  const result=await page.evaluate(async()=>{
    const audio=document.querySelector('#audio'), lines=document.querySelector('#lyric-lines');
    const buttons=lines.querySelectorAll('button');
    Object.defineProperty(audio,'seeking',{configurable:true,value:true});
    const before=lines.scrollTop;
    buttons[6].click();
    const initial=lines.scrollTop, time=audio.currentTime;
    Object.defineProperty(audio,'seeking',{value:false});
    audio.dispatchEvent(new Event('seeked'));
    for(let i=0;i<5 && lines.scrollTop===initial;i++) await new Promise(requestAnimationFrame);
    const during=lines.scrollTop;
    const end=buttons[6].offsetTop+buttons[6].offsetHeight/2-lines.clientHeight*.45;
    buttons[1].click();
    return {before,initial,time,during,end,reversed:lines.scrollTop};
  });
  expect(result.time).toBe(24);
  expect(result.initial).toBe(result.before);
  expect(result.during).toBeGreaterThan(result.before);
  expect(result.during).toBeLessThan(result.end);
  expect(result.reversed).toBe(result.during);
  await expect(page.locator('#audio')).toHaveJSProperty('currentTime',4);
  await expectCentered(page);
});

test('scrubbing, manual takeover and returning to a paused lyric keep the visible position',async ({page})=>{
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  await page.locator('#toggle-track').click();
  await expectCentered(page);
  const lines=page.locator('#lyric-lines');
  const result=await lines.evaluate(async el=>{
    const seek=document.querySelector('#seek');
    const before=el.scrollTop;
    for (const value of [16,20,24]) {
      seek.value=value;
      seek.dispatchEvent(new Event('input'));
    }
    const start=el.scrollTop;
    await new Promise(requestAnimationFrame);
    el.dispatchEvent(new WheelEvent('wheel'));
    el.scrollTop=50;
    for(let i=0;i<3;i++) await new Promise(requestAnimationFrame);
    const stopped=el.scrollTop;
    document.querySelector('#follow-line').click();
    return {before,start,stopped,resume:el.scrollTop};
  });
  expect(result.start).toBe(result.before);
  expect(result.stopped).toBe(50);
  expect(result.resume).toBe(50);
  await expect(page.locator('#audio')).toHaveJSProperty('paused',true);
  await expect(page.locator('#audio')).toHaveJSProperty('currentTime',24);
  await expectCentered(page);
  await lines.locator('button').first().evaluate(button=>button.click());
  await page.emulateMedia({reducedMotion:'reduce'});
  await expectCentered(page);
  expect(await lines.evaluate(el=>{
    const before=el.scrollTop;
    el.querySelector('button:last-child').click();
    return el.scrollTop-before;
  })).toBeGreaterThan(100);
});

test('a fast phrase carries the previous lyric glide forward instead of snapping', async ({page}) => {
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  await expect(page.locator('#lyric-lines [aria-current]')).toHaveText('光落在你的窗台');
  await expectCentered(page);
  const result = await page.evaluate(() => {
    const audio = document.querySelector('#audio');
    const target = document.querySelector('#lyric-lines button:nth-of-type(4)');
    audio.currentTime = 12;
    const slide = target.getAnimations().find(a=>a.effect.getKeyframes()[0].translate);
    slide.pause();
    slide.currentTime = 80;
    const before = target.getBoundingClientRect().top;
    audio.currentTime = 16;
    const after = target.getBoundingClientRect().top;
    return {before,after,changed:!target.hasAttribute('aria-current')};
  });
  expect(result.changed).toBe(true);
  expect(Math.abs(result.after-result.before)).toBeLessThan(3);
  await expectCentered(page);
});

test('expanded player reuses the audio, syncs lyrics, seeks and collapses', async ({page},info) => {
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('native-v2-theme','light'));
  await openPlayerFixture(page);
  expect(await page.evaluate(()=>window.captionMode)).toBe('light');
  await expect(page.locator('#player select')).toHaveCount(0);
  await expect(page.locator('#player-status')).toBeEmpty();
  await page.locator('#open-player').click();
  await expect(page.locator('#now-status')).toBeEmpty();
  await page.locator('#toggle-track').click();
  await expect(page.locator('#now-status')).toHaveText('已暂停');
  const controls=page.locator('#player .controls');
  await page.mouse.move(0,0);
  await expect(controls.locator('[data-icon=start] svg')).toBeVisible();
  await controls.screenshot({path:info.outputPath('play.png'),animations:'disabled'});
  await page.locator('#toggle-track').click();
  await expect(page.locator('#now-status')).toBeEmpty();
  await page.mouse.move(0,0);
  await expect(controls.locator('[data-icon=pause] svg')).toBeVisible();
  await controls.screenshot({path:info.outputPath('pause.png'),animations:'disabled'});
  const active=page.locator('#lyric-lines [aria-current]');
  await expect(active).toHaveText('光落在你的窗台');
  expect(await page.evaluate(()=>window.captionMode)).toBe('player');
  await expect(page.locator('#lyric-lines button').first()).toHaveCSS('filter','none');
  await page.locator('#lyric-lines button').nth(3).click();
  await expect(page.locator('#audio')).toHaveJSProperty('currentTime',12);
  await expect(page.locator('#collapse-player')).toBeVisible();
  await expect(page.locator('#ambient-art')).toBeVisible();
  await expect(page.locator('#now-title')).toBeVisible();
  await expect(active).toHaveText('风穿过长长的街');
  for(const [width,height] of [[1440,900],[980,760],[760,560],[390,810]]){
    await page.setViewportSize({width,height});
    await expect(page.locator('#toggle-track')).toBeInViewport();
    await expect(page.locator('#show-lyrics')).toBeInViewport();
    await expect(active).toBeInViewport();
    await expectCentered(page);
    await page.screenshot({path:info.outputPath('playing-'+width+'.png'),animations:'disabled'});
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('#open-player')).toBeVisible();
  expect(await page.evaluate(()=>window.captionMode)).toBe('light');
  expect(await page.evaluate(()=>document.getElementById('audio')===window.sameAudio)).toBe(true);
  await page.setViewportSize({width:1440,height:900});
  await expect(page.locator('.release-hero .detail-artist')).toHaveCSS('color','rgb(29, 29, 32)');
  await page.screenshot({path:info.outputPath('bottom.png'),animations:'disabled'});
  await page.locator('#show-lyrics').click();
  await page.locator('#next-track').click();
  await expect(page.locator('#now-title')).toHaveText('逆光航线');
  await page.locator('#collapse-player').click();
  await page.locator('#stop-playback').click();
  await expect(page.locator('#player')).toBeHidden();
  await expect(page.locator('#now-title')).toBeEmpty();
  await expect(page.locator('#lyric-lines')).toBeEmpty();
  await expect(page.locator('#ambient-art')).not.toHaveAttribute('src');
  await expect(page.locator('main')).not.toHaveAttribute('inert');
  expect(errors).toEqual([]);
});

test('expanded sound controls stay bottom right without covering lyrics or transport',async({page})=>{
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  await page.locator('#now-cover').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
  const toggle=page.locator('#show-lyrics');
  for(const [width,height] of [[1440,900],[981,760],[980,760],[851,720],[760,560],[691,560]]){
    await page.setViewportSize({width,height});
    const lyrics=await page.locator('#lyrics-panel').boundingBox();
    const seek=await page.locator('#seek').boundingBox();
    const cover=await page.locator('#now-cover').boundingBox();
    const play=await page.locator('#toggle-track').boundingBox();
    expect(Math.abs(play.x+play.width/2-cover.x-cover.width/2)).toBeLessThan(2);
    expect(play.y).toBeGreaterThan(seek.y+seek.height);
    expect(lyrics.x).toBeGreaterThan(cover.x+cover.width);
    for(const id of ['mute-track','track-volume','show-lyrics','show-queue']){
      const target=page.locator('#'+id);
      await target.click({trial:true});
      const rect=await target.boundingBox();
      expect(rect.y).toBeGreaterThan(height-72);
      expect(rect.y).toBeGreaterThanOrEqual(lyrics.y+lyrics.height);
      expect(rect.x).toBeGreaterThan(width/2);
      expect(rect.x).toBeGreaterThan(seek.x+seek.width);
      expect(rect.x+rect.width).toBeLessThanOrEqual(width-20);
    }
    await toggle.click();
    await expect(page.locator('#lyrics-panel')).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-pressed','false');
    await expect.poll(async()=>{
      const cover=await page.locator('#now-cover').boundingBox();
      return Math.abs(cover.x+cover.width/2-width/2);
    }).toBeLessThan(2);
    await page.locator('#audio').evaluate(a=>a.currentTime=16);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed','true');
    await expectCentered(page);
  }
  await page.locator('#show-queue').click();
  await expect(page.locator('#play-queue')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#collapse-player')).toBeVisible();
});

test('portrait keeps cover and transport above the lyrics even when idle',async({page},info)=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  const box=id=>page.locator('#'+id).boundingBox();
  for(const [width,height] of [[390,810],[760,810],[760,1000]]){
    await page.setViewportSize({width,height});
    await expectCentered(page);
    const cover=await box('now-cover');
    const title=await box('now-title');
    const seek=await box('seek');
    const play=await box('toggle-track');
    const lyrics=await box('lyrics-panel');
    expect(cover.width).toBeGreaterThan(height*.35);
    for(const rect of [cover,seek,play,lyrics]){
      expect(Math.abs(rect.x+rect.width/2-width/2)).toBeLessThan(2);
    }
    expect(title.y).toBeGreaterThan(cover.y+cover.height);
    expect(seek.y).toBeGreaterThan(title.y+title.height);
    expect(play.y).toBeGreaterThan(seek.y+seek.height);
    expect(lyrics.y).toBeGreaterThan(play.y+play.height);
    expect(lyrics.height).toBeGreaterThan(160);
    expect((await box('mute-track')).y).toBeGreaterThan(lyrics.y+lyrics.height);
    await page.screenshot({path:info.outputPath(`portrait-${width}x${height}.png`)});
    await page.locator('#show-lyrics').click();
    await expect(page.locator('#lyrics-panel')).toBeHidden();
    const hiddenPlay=await box('toggle-track');
    expect(hiddenPlay.y+hiddenPlay.height).toBeLessThan((await box('mute-track')).y);
    await page.locator('#show-lyrics').click();
  }
  await expect(page.locator('#player')).toHaveAttribute('data-glass-idle','',{timeout:6000});
  const idle=await box('now-cover');
  expect(idle.y+idle.height).toBeLessThan((await box('lyrics-panel')).y);
  await page.mouse.move(40,120);
  await page.locator('#lyric-lines button').nth(3).click();
  await expect(page.locator('#audio')).toHaveJSProperty('currentTime',12);
});

test('idle allows pointer focus, but waits for keyboard navigation and a held seek',async({page})=>{
  await openPlayerFixture(page);
  await page.locator('#open-player').click();
  const root=page.locator('#player');
  await expect(page.locator('#collapse-player')).toBeFocused();
  await expect(root).toHaveAttribute('data-glass-idle','',{timeout:6000});
  await expect(page.locator('#toggle-track')).toBeHidden();
  await page.mouse.move(30,200);
  await expect(page.locator('#toggle-track')).toBeVisible();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(3200);
  await expect(root).not.toHaveAttribute('data-glass-idle','');
  await page.locator('#seek').hover();
  await page.mouse.down();
  await page.waitForTimeout(3200);
  await expect(root).not.toHaveAttribute('data-glass-idle','');
  await page.mouse.up();
  await expect(root).toHaveAttribute('data-glass-idle','',{timeout:6000});
  await page.keyboard.press('Escape');
  await expect(page.locator('#open-player')).toBeVisible();
});

test('only an associated public playlist ID can request library motion artwork',async({page})=>{
  await install(page);
  expect(await page.evaluate(()=>{
    const node=document.createElement('div');
    return ['pl.public','p.private',undefined].map(coverPlaylistId=>{
      window.nativeCovers.detail(node,{type:'library-playlists',id:'p.private',coverPlaylistId},'us');
      return node.dataset.motionKey || '';
    });
  })).toEqual(['us/playlists/pl.public','','']);
});

test('a corrupt video never replaces the poster or breaks track actions', async ({page}) => {
  await install(page, Buffer.from('invalid mp4').toString('base64'));
  await page.locator('.catalog-title-action').first().click();
  await expect.poll(() => page.evaluate(() => window.coverCalls)).toEqual(['us/albums/42']);
  await expect(page.locator('video,.cover-toggle')).toHaveCount(0);
  await expect(page.locator('.release-hero .release-cover img')).toBeVisible();
  await expect(page.locator('.release-hero [data-download]')).toBeEnabled();
});

test('missing motion keeps a static cover and detail actions in view at all widths', async ({page}, info) => {
  await install(page);
  await page.locator('.catalog-title-action').first().click();
  await expect.poll(() => page.evaluate(() => window.coverCalls)).toEqual(['us/albums/42']);
  await expect(page.locator('.release-hero .release-cover img')).toBeVisible();
  await expect(page.locator('video,.cover-toggle')).toHaveCount(0);
  await expect(page.locator('.track-list .track-row')).toHaveCount(6);
  await expect(page.locator('#release-background')).toBeVisible();
  await expect(page.locator('.track-list .artist').first()).toBeHidden();
  for (const width of [1280,800,390]) {
    await page.setViewportSize({width,height:850});
    await expect(page.locator('.release-hero [data-download]')).toBeInViewport();
    expect(await page.locator('.release-hero').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({path:info.outputPath('detail-'+width+'.png'), animations:'disabled'});
  }
  await page.locator('[data-view="tasks"]').click();
  await expect(page.locator('#release-background')).toBeHidden();
});
